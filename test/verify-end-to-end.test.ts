import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { EVALUATION_VERSION, startEvaluation } from '../src/evaluation/runtime.js';
import { MCP_CONTRACT_HEADER, MCP_CONTRACT_VERSIONS, mcpContractMetrics } from '../src/http.js';
import type { GateMandateInput } from '../src/gate.js';
import { MAX_REFUSAL_AUDITS_PER_MINUTE } from '../src/gate.js';
import { SimClock } from '../src/sim.js';
import type { LimitBuyRequest } from '../src/types.js';

const START = Date.parse('2026-12-07T15:00:00Z');

function setup() {
  const clock = new SimClock(START);
  const app = createApp({
    env: {}, now: clock.now, notifier: {},
    params: { ...DEFAULT_PARAMS, triggerJitterMaxPct: 0, hardFloorMaxStartDelayMs: 0, slicePauseMinMs: 0, slicePauseMaxMs: 0 },
  });
  const account = app.store.createAccount({ name: 'e2e', now: clock.now() });
  const broker = new PaperBroker(clock.now);
  app.overrides.set(account.id, broker);
  for (const symbol of ['AAPL', 'MSFT']) {
    broker.setAsset(symbol);
    broker.setQuote(symbol, 99.98, 100);
    broker.setClose(symbol, 100);
  }
  const card: GateMandateInput = {
    agents: ['agent-A', 'agent-B'], symbols: ['AAPL', 'MSFT'], maxQty: 10, maxOrderUsd: 5000, maxExposureUsd: 5000,
    maxRiskUsd: 500, maxDailyLossUsd: 500, maxEntriesPerDay: 10, maxEntriesPerSymbol: 10,
    maxPriceDeviationPct: 1, expiresAt: START + 86400_000, resizeDown: false, minRetainedPct: 25,
    syntheticProtectionAccepted: true, protectionSessions: ['regular'], costAllowanceUsd: 0, duplicateWindowSeconds: 0,
  };
  const draft = app.gate.draft(account.id, card);
  app.gate.sign(account.id, draft.mandateId, draft.cardHash, 'human', 'member');
  const intent = {
    mandateId: draft.mandateId, eventId: 'e2e-1', symbol: 'AAPL', qty: 1, limitPrice: 100,
    softLine: 99, stopPrice: 98, floorMin: 97, validUntil: clock.now() + 60_000,
  };
  return { app, account, broker, draft, intent };
}

function buys(broker: PaperBroker) {
  return broker.calls.filter(call => call.method === 'submitLimitBuy');
}

function holdOpen(broker: PaperBroker) {
  const real = broker.submitLimitBuy.bind(broker);
  let release!: () => void;
  let mark!: () => void;
  const open = new Promise<void>((resolve) => { mark = resolve; });
  broker.submitLimitBuy = (req: LimitBuyRequest) => new Promise((resolve, reject) => {
    mark();
    release = () => { void real(req).then(resolve, reject); };
  });
  return { open, finish: () => release() };
}

it('a retry of the same event while the brokerage call is open does not send a second order', async () => {
  const t = setup();
  const held = holdOpen(t.broker);
  const first = t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  await held.open;
  const retry = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  expect(retry.outcome).toBe('HOLD');
  expect(retry.reason).toBe('EVENT_ALREADY_ALLOCATED');
  held.finish();
  const done = await first;
  expect(done.outcome).toBe('PASS');
  expect(buys(t.broker)).toHaveLength(1);
  t.app.store.close();
});

it('a second agent is held while the first brokerage call is open', async () => {
  const t = setup();
  const held = holdOpen(t.broker);
  const first = t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  await held.open;
  const second = await t.app.gate.submit(t.account.id, 'agent-B', { ...t.intent, eventId: 'e2e-2', symbol: 'MSFT' });
  expect(second.outcome).toBe('HOLD');
  expect(second.reason).toBe('ENTRY_PREFLIGHT_BUSY');
  held.finish();
  expect((await first).outcome).toBe('PASS');
  expect(buys(t.broker)).toHaveLength(1);
  t.app.store.close();
});

it('a trade that starts after revoke is acknowledged is not forwarded', async () => {
  const t = setup();
  const first = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  expect(first.outcome).toBe('PASS');
  t.app.gate.revokeMandate(t.account.id, t.draft.mandateId, 'human', 'member');
  const next = await t.app.gate.submit(t.account.id, 'agent-A', { ...t.intent, eventId: 'e2e-2', symbol: 'MSFT' });
  expect(next.outcome).toBe('BLOCK');
  expect(next.reason).toBe('NO_SIGNED_MANDATE');
  expect(buys(t.broker)).toHaveLength(1);
  t.app.store.close();
});

it('a revoke during the brokerage call is acknowledged only after that send, and the next trade is not forwarded', async () => {
  const t = setup();
  const held = holdOpen(t.broker);
  const first = t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  await held.open;
  const revoking = t.app.gate.revokeMandate(t.account.id, t.draft.mandateId, 'human', 'member');
  const during = t.app.store.db.prepare('SELECT status FROM gate_mandates WHERE id=?').get(t.draft.mandateId) as { status: string };
  expect(during.status).toBe('active');
  held.finish();
  const revoked = await revoking;
  expect(revoked.status).toBe('revoked');
  expect((await first).outcome).toBe('PASS');
  expect(buys(t.broker)).toHaveLength(1);
  const next = await t.app.gate.submit(t.account.id, 'agent-A', { ...t.intent, eventId: 'e2e-2', symbol: 'MSFT' });
  expect(next.outcome).toBe('BLOCK');
  expect(next.reason).toBe('NO_SIGNED_MANDATE');
  expect(buys(t.broker)).toHaveLength(1);
  t.app.store.close();
});

it('a broker change during the brokerage call is acknowledged only after that send, and the next trade is not forwarded', async () => {
  const t = setup();
  const held = holdOpen(t.broker);
  const first = t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  await held.open;
  const changing = t.app.store.setBroker(t.account.id, 'paper', 'other-connection', t.app.now());
  const during = t.app.store.getAccount(t.account.id);
  expect(during?.brokerAuth).not.toBe('other-connection');
  held.finish();
  await changing;
  expect((await first).outcome).toBe('PASS');
  expect(buys(t.broker)).toHaveLength(1);
  const next = await t.app.gate.submit(t.account.id, 'agent-A', { ...t.intent, eventId: 'e2e-2', symbol: 'MSFT' });
  expect(next.outcome).toBe('BLOCK');
  expect(next.reason).toBe('BROKER_BINDING_CHANGED');
  expect(buys(t.broker)).toHaveLength(1);
  t.app.store.close();
});

it('a post-send evidence failure does not report a pass, and the approval was stored first', async () => {
  const t = setup();
  const orig = t.app.store.appendAudit.bind(t.app.store);
  t.app.store.appendAudit = (entry) => {
    if (entry.kind === 'gate_order_decision' || entry.kind === 'gate_entry_result') throw new Error('audit down');
    return orig(entry);
  };
  const done = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  expect(done.outcome).toBe('HOLD');
  expect(done.reason).toBe('EVIDENCE_NOT_RECORDED');
  expect(buys(t.broker)).toHaveLength(1);
  const kinds = t.app.store.audit({ accountId: t.account.id }).map(row => row.kind);
  expect(kinds).toContain('gate_order_approved');
  expect(kinds).not.toContain('gate_entry_result');
  t.app.store.close();
});

it('a missing approval record stops the send', async () => {
  const t = setup();
  const orig = t.app.store.appendAudit.bind(t.app.store);
  t.app.store.appendAudit = (entry) => {
    if (entry.kind === 'gate_order_approved') throw new Error('audit down');
    return orig(entry);
  };
  const done = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  expect(done.outcome).toBe('HOLD');
  expect(done.reason).toBe('EVIDENCE_NOT_RECORDED');
  expect(buys(t.broker)).toHaveLength(0);
  t.app.store.close();
});

it('repro: a refusal past the per-minute evidence budget has no evidence row', async () => {
  const t = setup();
  for (let n = 0; n < MAX_REFUSAL_AUDITS_PER_MINUTE; n++) {
    const result = await t.app.gate.submit(t.account.id, 'agent-A', {});
    expect(result.outcome).toBe('BLOCK');
  }
  const dropped = await t.app.gate.submit(t.account.id, 'agent-A', {});
  expect(dropped.outcome).toBe('BLOCK');
  expect(dropped.reason).toBe('INVALID_OR_UNSUPPORTED_ORDER');
  const recorded = t.app.store.audit({ accountId: t.account.id }).filter(row => row.kind === 'gate_order_decision');
  expect(recorded).toHaveLength(MAX_REFUSAL_AUDITS_PER_MINUTE);
  const minute = Math.floor(START / 60_000);
  const rollup = t.app.store.db.prepare('SELECT count FROM gate_refusal_rollups WHERE account_id=? AND minute=?').get(t.account.id, minute) as { count: number };
  expect(rollup.count).toBe(1);
  expect(recorded.length + rollup.count).toBe(MAX_REFUSAL_AUDITS_PER_MINUTE + 1);
  t.app.store.close();
});

async function mcp(baseUrl: string, key: string, extra: Record<string, string> = {}, body: unknown = { jsonrpc: '2.0', id: 1, method: 'tools/list' }) {
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...extra,
    },
    body: JSON.stringify(body),
  });
}

it('an MCP tool call checks the contract version and still accepts a missing one during the transition', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'galore-e2e-version-'));
  const started = await startEvaluation({ directory, port: 0 });
  const missingBefore = mcpContractMetrics.missing;
  const open = await mcp(started.config.baseUrl, started.config.agentKey);
  expect(open.status).toBe(200);
  expect(mcpContractMetrics.missing).toBe(missingBefore + 1);
  expect(started.config.version).toBe(EVALUATION_VERSION);
  const sdk = await mcp(started.config.baseUrl, started.config.agentKey, { [MCP_CONTRACT_HEADER]: '1' });
  expect(sdk.status).toBe(200);
  const same = await mcp(started.config.baseUrl, started.config.agentKey, { [MCP_CONTRACT_HEADER]: MCP_CONTRACT_VERSIONS[1] });
  expect(same.status).toBe(200);
  const wrong = await mcp(started.config.baseUrl, started.config.agentKey, { [MCP_CONTRACT_HEADER]: '9' });
  expect(wrong.status).toBe(400);
  const wrongBody = await wrong.json() as { error?: { message?: string } };
  expect(wrongBody.error?.message).toContain('Unsupported contract version 9');
  const bodyVersion = await mcp(started.config.baseUrl, started.config.agentKey, {}, { jsonrpc: '2.0', id: 2, method: 'tools/list', contractVersion: 1 });
  expect(bodyVersion.status).toBe(200);
  const bodyWrong = await mcp(started.config.baseUrl, started.config.agentKey, {}, { jsonrpc: '2.0', id: 3, method: 'tools/list', contractVersion: 2 });
  expect(bodyWrong.status).toBe(400);
  await started.close();
  rmSync(directory, { recursive: true, force: true });
});
