import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { EVALUATION_VERSION, startEvaluation } from '../src/evaluation/runtime.js';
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

it('repro: the brokerage send finishes after revoke is acknowledged', async () => {
  const t = setup();
  const held = holdOpen(t.broker);
  const first = t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  await held.open;
  const revoked = t.app.gate.revokeMandate(t.account.id, t.draft.mandateId, 'human', 'member');
  expect(revoked.status).toBe('revoked');
  held.finish();
  const done = await first;
  expect(done.outcome).toBe('PASS');
  expect(buys(t.broker)).toHaveLength(1);
  t.app.store.close();
});

it('repro: the brokerage send finishes after a different broker is connected', async () => {
  const t = setup();
  const held = holdOpen(t.broker);
  const first = t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  await held.open;
  t.app.store.setBroker(t.account.id, 'paper', 'other-connection', t.app.now());
  held.finish();
  const done = await first;
  expect(done.outcome).toBe('PASS');
  expect(buys(t.broker)).toHaveLength(1);
  t.app.store.close();
});

it('repro: a forwarded order is told to the agent when the evidence write throws', async () => {
  const t = setup();
  const orig = t.app.store.appendAudit.bind(t.app.store);
  t.app.store.appendAudit = (entry) => {
    if (entry.kind === 'gate_order_decision' || entry.kind === 'gate_entry_result') throw new Error('audit down');
    return orig(entry);
  };
  const done = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  expect(done.outcome).toBe('PASS');
  expect(buys(t.broker)).toHaveLength(1);
  const kinds = t.app.store.audit({ accountId: t.account.id }).map(row => row.kind);
  expect(kinds).not.toContain('gate_order_decision');
  expect(kinds).not.toContain('gate_entry_result');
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
  t.app.store.close();
});

it('repro: an MCP tool call is accepted with no contract version', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'galore-e2e-version-'));
  const started = await startEvaluation({ directory, port: 0 });
  const response = await fetch(`${started.config.baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${started.config.agentKey}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  expect(response.status).toBe(200);
  expect(started.config.version).toBe(EVALUATION_VERSION);
  const body = await response.text();
  expect(body).not.toContain('version mismatch');
  await started.close();
  rmSync(directory, { recursive: true, force: true });
});
