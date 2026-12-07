import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp, localAccount } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { startEvaluation } from '../src/evaluation/runtime.js';
import { MAX_REFUSAL_AUDITS_PER_MINUTE, type GateMandateInput } from '../src/gate.js';
import { createHttpServer, MCP_CONTRACT_HEADER, REQUIRE_CONTRACT_ENV, requireContractVersionFrom } from '../src/http.js';
import { SimClock } from '../src/sim.js';
import { ACCOUNT_LOCK_TIMEOUT, Store } from '../src/store.js';
import type { LimitBuyRequest } from '../src/types.js';

const START = Date.parse('2026-12-07T15:00:00Z');

function setup() {
  const clock = new SimClock(START);
  const app = createApp({
    env: {}, now: clock.now, notifier: {},
    params: { ...DEFAULT_PARAMS, triggerJitterMaxPct: 0, hardFloorMaxStartDelayMs: 0, slicePauseMinMs: 0, slicePauseMaxMs: 0 },
  });
  const account = app.store.createAccount({ name: 'fixes', now: clock.now() });
  const broker = new PaperBroker(clock.now);
  app.overrides.set(account.id, broker);
  for (const symbol of ['AAPL', 'MSFT']) {
    broker.setAsset(symbol);
    broker.setQuote(symbol, 99.98, 100);
    broker.setClose(symbol, 100);
  }
  const card: GateMandateInput = {
    agents: ['agent-A'], symbols: ['AAPL', 'MSFT'], maxQty: 10, maxOrderUsd: 5000, maxExposureUsd: 5000,
    maxRiskUsd: 500, maxDailyLossUsd: 500, maxEntriesPerDay: 10, maxEntriesPerSymbol: 10,
    maxPriceDeviationPct: 1, expiresAt: START + 86400_000, resizeDown: false, minRetainedPct: 25,
    syntheticProtectionAccepted: true, protectionSessions: ['regular'], costAllowanceUsd: 0, duplicateWindowSeconds: 0,
  };
  const draft = app.gate.draft(account.id, card);
  app.gate.sign(account.id, draft.mandateId, draft.cardHash, 'human', 'member');
  const intent = {
    mandateId: draft.mandateId, eventId: 'fix-1', symbol: 'AAPL', qty: 1, limitPrice: 100,
    softLine: 99, stopPrice: 98, floorMin: 97, validUntil: clock.now() + 60_000,
  };
  return { app, account, broker, draft, intent };
}

const buys = (broker: PaperBroker) => broker.calls.filter(call => call.method === 'submitLimitBuy');

function holdOpen(broker: PaperBroker) {
  const real = broker.submitLimitBuy.bind(broker);
  let release = () => {};
  let mark = () => {};
  const open = new Promise<void>((resolve) => { mark = resolve; });
  broker.submitLimitBuy = (req: LimitBuyRequest) => new Promise((resolve, reject) => {
    mark();
    release = () => { void real(req).then(resolve, reject); };
  });
  return { open, finish: () => release() };
}

function latch() {
  let open = () => {};
  const done = new Promise<void>((resolve) => { open = resolve; });
  return { done, open };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('account lock: per-account frame and a wait deadline', () => {
  it('a same-account call made after an await inside the hold runs at once instead of waiting on itself', async () => {
    const store = new Store(':memory:');
    const value = await store.withAccount('A', async () => {
      await tick();
      return store.withAccount('A', () => 'nested', 50);
    });
    expect(value).toBe('nested');
    store.close();
  });

  it('a call for another account from inside a hold still waits for that account’s own lock', async () => {
    const store = new Store(':memory:');
    const holdB = latch();
    const bHeld = store.withAccount('B', () => holdB.done);
    let ranB = false;
    const insideA = store.withAccount('A', async () => {
      await store.withAccount('B', () => { ranB = true; });
    });
    await tick();
    expect(ranB).toBe(false);
    holdB.open();
    await bHeld;
    await insideA;
    expect(ranB).toBe(true);
    store.close();
  });

  it('a hold on one account does not delay another account', async () => {
    const store = new Store(':memory:');
    const holdA = latch();
    const aHeld = store.withAccount('A', () => holdA.done);
    expect(await store.withAccount('B', () => 'free', 50)).toBe('free');
    holdA.open();
    await aHeld;
    store.close();
  });

  it('a waiter past its deadline fails without running, and the queue behind it still waits for the holder', async () => {
    const store = new Store(':memory:');
    const hold = latch();
    const order: string[] = [];
    const held = store.withAccount('A', async () => { await hold.done; order.push('holder'); });
    let lateRan = false;
    const late = store.withAccount('A', () => { lateRan = true; }, 20);
    const behind = store.withAccount('A', () => { order.push('behind'); }, 5_000);
    await expect(late).rejects.toThrow(ACCOUNT_LOCK_TIMEOUT);
    expect(lateRan).toBe(false);
    await tick();
    expect(order).toEqual([]);
    hold.open();
    await held;
    await behind;
    expect(order).toEqual(['holder', 'behind']);
    expect(lateRan).toBe(false);
    expect(await store.withAccount('A', () => 'after', 50)).toBe('after');
    store.close();
  });

  it('work started inside a hold cannot reuse that hold after it ends', async () => {
    const store = new Store(':memory:');
    const later = latch();
    let laterCall: Promise<void> | undefined;
    let ranLater = false;
    await store.withAccount('A', () => {
      laterCall = later.done.then(() => store.withAccount('A', () => { ranLater = true; }, 5_000));
    });
    const hold = latch();
    const other = store.withAccount('A', () => hold.done);
    later.open();
    await tick();
    expect(ranLater).toBe(false);
    hold.open();
    await other;
    await laterCall;
    expect(ranLater).toBe(true);
    store.close();
  });

  it('an uncontended hold starts before withAccount returns', () => {
    const store = new Store(':memory:');
    let ran = false;
    void store.withAccount('A', () => { ran = true; });
    expect(ran).toBe(true);
    store.close();
  });

  it('halt and revoke apply after the deadline while a brokerage send hangs, and say a send was in flight', async () => {
    const t = setup();
    t.app.store.lockWaitMs = 20;
    const held = holdOpen(t.broker);
    const first = t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    await held.open;
    const halted = await t.app.gate.halt(t.account.id);
    expect(halted).toMatchObject({ halted: true, sendInFlight: true });
    const revoked = await t.app.gate.revokeMandate(t.account.id, t.draft.mandateId, 'human', 'member');
    expect(revoked).toMatchObject({ status: 'revoked', sendInFlight: true });
    const row = t.app.store.db.prepare('SELECT status, halted FROM gate_mandates WHERE id=?').get(t.draft.mandateId);
    expect(row).toMatchObject({ status: 'revoked', halted: 1 });
    const restricted = t.app.store.audit({ accountId: t.account.id }).filter(r => r.kind === 'gate_restricted_while_send_in_flight');
    expect(restricted).toHaveLength(2);
    held.finish();
    expect((await first).outcome).toBe('PASS');
    const next = await t.app.gate.submit(t.account.id, 'agent-A', { ...t.intent, eventId: 'fix-2', symbol: 'MSFT' });
    expect(next.outcome).toBe('BLOCK');
    expect(buys(t.broker)).toHaveLength(1);
    t.app.store.close();
  });

  it('halt without contention takes the lock and reports no in-flight send', async () => {
    const t = setup();
    const halted = await t.app.gate.halt(t.account.id);
    expect(halted).toEqual({ halted: true, protectionPreserved: true });
    t.app.store.close();
  });

  it('a submit that cannot get the account lock in time sends nothing and does not strand its reservation', async () => {
    const t = setup();
    t.app.store.lockWaitMs = 20;
    const hold = latch();
    const other = t.app.store.withAccount(t.account.id, () => hold.done);
    const timedOut = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    expect(timedOut).toMatchObject({ outcome: 'HOLD', reason: ACCOUNT_LOCK_TIMEOUT, status: 'rejected' });
    expect(buys(t.broker)).toHaveLength(0);
    expect(t.app.store.getRule(timedOut.ruleId!)?.status).toBe('killed');
    const entry = t.app.store.db.prepare('SELECT status, error FROM gate_entries WHERE client_id=?').get(timedOut.clientOrderId!);
    expect(entry).toMatchObject({ status: 'rejected', error: ACCOUNT_LOCK_TIMEOUT });
    hold.open();
    await other;
    const next = await t.app.gate.submit(t.account.id, 'agent-A', { ...t.intent, eventId: 'fix-2', symbol: 'MSFT' });
    expect(next.outcome).toBe('PASS');
    expect(buys(t.broker)).toHaveLength(1);
    t.app.store.close();
  });
});

describe('setBroker is awaited', () => {
  it('localAccount waits for an in-flight send before it changes the broker binding', async () => {
    const t = setup();
    const held = holdOpen(t.broker);
    const first = t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    await held.open;
    t.app.store.setSetting('local_account', t.account.id);
    const before = t.app.store.getAccount(t.account.id)?.brokerAuth;
    let linked = false;
    const linking = localAccount(t.app, { ALPACA_KEY_ID: 'PKFIXTURE', ALPACA_SECRET_KEY: 'fixture' }).then((id) => { linked = true; return id; });
    await tick();
    expect(linked).toBe(false);
    expect(t.app.store.getAccount(t.account.id)?.brokerAuth).toBe(before);
    held.finish();
    expect((await first).outcome).toBe('PASS');
    expect(await linking).toBe(t.account.id);
    expect(t.app.store.getAccount(t.account.id)?.brokerAuth).not.toBe(before);
    t.app.store.close();
  });

  it('a failed broker change rejects to the caller instead of being dropped', async () => {
    const t = setup();
    await expect(t.app.store.setBroker('acct_missing', 'paper', 'x')).rejects.toThrow('no such account');
    t.app.store.close();
  });
});

describe('EVIDENCE_NOT_RECORDED on every sent outcome', () => {
  function failAudit(t: ReturnType<typeof setup>, kinds: string[]) {
    const orig = t.app.store.appendAudit.bind(t.app.store);
    t.app.store.appendAudit = (entry) => {
      if (kinds.includes(entry.kind)) throw new Error('audit down');
      return orig(entry);
    };
  }

  it('an unfilled send whose result and decision were not recorded reports the gap and keeps the order identity', async () => {
    const t = setup();
    const real = t.broker.submitLimitBuy.bind(t.broker);
    t.broker.submitLimitBuy = async (request) => ({ ...await real(request), filledQty: 0, filledAvgPrice: null });
    failAudit(t, ['gate_entry_result', 'gate_order_decision']);
    const done = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    expect(buys(t.broker)).toHaveLength(1);
    expect(done).toMatchObject({ outcome: 'HOLD', reason: 'EVIDENCE_NOT_RECORDED', status: 'unknown' });
    expect(done.clientOrderId).toMatch(/^cog-/);
    t.app.store.close();
  });

  it('a sent HOLD whose result was recorded but whose decision was not still reports the gap', async () => {
    const t = setup();
    const real = t.broker.submitLimitBuy.bind(t.broker);
    t.broker.submitLimitBuy = async (request) => ({ ...await real(request), filledQty: 0, filledAvgPrice: null });
    failAudit(t, ['gate_order_decision']);
    const done = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    expect(done).toMatchObject({ outcome: 'HOLD', reason: 'EVIDENCE_NOT_RECORDED', status: 'unknown' });
    t.app.store.close();
  });

  it('a brokerage rejection whose result was not recorded reports the gap', async () => {
    const t = setup();
    t.broker.submitLimitBuy = async () => { throw Object.assign(new Error('insufficient buying power'), { status: 422 }); };
    failAudit(t, ['gate_entry_result']);
    const done = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    expect(done).toMatchObject({ outcome: 'HOLD', reason: 'EVIDENCE_NOT_RECORDED', status: 'rejected' });
    t.app.store.close();
  });

  it('a send that errors out of the gate after the brokerage call reports the gap when the decision is not recorded', async () => {
    const t = setup();
    t.broker.submitLimitBuy = async () => { throw Object.assign(new Error('rejected'), { status: 422 }); };
    t.app.store.endRule = () => { throw new Error('disk full'); };
    failAudit(t, ['gate_order_decision']);
    const done = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    expect(done).toMatchObject({ outcome: 'HOLD', reason: 'EVIDENCE_NOT_RECORDED', status: 'rejected' });
    expect(done.clientOrderId).toMatch(/^cog-/);
    t.app.store.close();
  });

  it('the same post-send error with the decision recorded stays GATE_INTERNAL_ERROR', async () => {
    const t = setup();
    t.broker.submitLimitBuy = async () => { throw Object.assign(new Error('rejected'), { status: 422 }); };
    t.app.store.endRule = () => { throw new Error('disk full'); };
    const done = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    expect(done).toMatchObject({ outcome: 'HOLD', reason: 'GATE_INTERNAL_ERROR' });
    t.app.store.close();
  });

  it('a retry of an event whose send is still open is not itself a sent outcome', async () => {
    const t = setup();
    const held = holdOpen(t.broker);
    const first = t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    await held.open;
    failAudit(t, ['gate_order_decision']);
    const retry = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    expect(retry).toMatchObject({ outcome: 'HOLD', reason: 'EVENT_ALREADY_ALLOCATED' });
    held.finish();
    expect(await first).toMatchObject({ outcome: 'HOLD', reason: 'EVIDENCE_NOT_RECORDED', status: 'filled' });
    expect(buys(t.broker)).toHaveLength(1);
    t.app.store.close();
  });

  it('a sent outcome is recorded even when the refusal budget is used up', async () => {
    const t = setup();
    for (let n = 0; n < MAX_REFUSAL_AUDITS_PER_MINUTE; n++) await t.app.gate.submit(t.account.id, 'agent-A', {});
    t.broker.submitLimitBuy = async () => { throw Object.assign(new Error('rejected'), { status: 422 }); };
    t.app.store.endRule = () => { throw new Error('disk full'); };
    const prepare = t.app.store.db.prepare.bind(t.app.store.db);
    t.app.store.db.prepare = ((sql: string) => sql.startsWith('SELECT client_id,status,rule_id,qty') ? { get: () => undefined } : prepare(sql)) as typeof t.app.store.db.prepare;
    const done = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    t.app.store.db.prepare = prepare;
    expect(done).toMatchObject({ outcome: 'HOLD', reason: 'GATE_INTERNAL_ERROR' });
    expect(done.clientOrderId).toBeUndefined();
    const decisions = t.app.store.audit({ accountId: t.account.id }).filter(r => r.kind === 'gate_order_decision');
    expect(decisions).toHaveLength(MAX_REFUSAL_AUDITS_PER_MINUTE + 1);
    expect(decisions.some(r => r.data['reason'] === 'GATE_INTERNAL_ERROR')).toBe(true);
    t.app.store.close();
  });

  it('a refusal that never reached the brokerage keeps its own reason when its decision was not recorded', async () => {
    const t = setup();
    failAudit(t, ['gate_order_decision']);
    const done = await t.app.gate.submit(t.account.id, 'agent-A', { ...t.intent, symbol: 'TSLA' });
    expect(done.outcome).toBe('BLOCK');
    expect(done.reason).not.toBe('EVIDENCE_NOT_RECORDED');
    expect(buys(t.broker)).toHaveLength(0);
    t.app.store.close();
  });

  it('a filled send with every record written is a plain PASS', async () => {
    const t = setup();
    const done = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    expect(done).toMatchObject({ outcome: 'PASS', reason: 'filled' });
    t.app.store.close();
  });
});

describe('GALORE_REQUIRE_CONTRACT_VERSION', () => {
  it('reads unset and empty as off, 1/true as on, 0/false as off', () => {
    expect(requireContractVersionFrom({})).toBe(false);
    expect(requireContractVersionFrom({ [REQUIRE_CONTRACT_ENV]: '' })).toBe(false);
    expect(requireContractVersionFrom({ [REQUIRE_CONTRACT_ENV]: '1' })).toBe(true);
    expect(requireContractVersionFrom({ [REQUIRE_CONTRACT_ENV]: 'TRUE' })).toBe(true);
    expect(requireContractVersionFrom({ [REQUIRE_CONTRACT_ENV]: '0' })).toBe(false);
    expect(requireContractVersionFrom({ [REQUIRE_CONTRACT_ENV]: 'false' })).toBe(false);
  });

  it('an unrecognised value stops the server at startup instead of silently accepting missing versions', () => {
    expect(() => requireContractVersionFrom({ [REQUIRE_CONTRACT_ENV]: 'yes please' })).toThrow(/must be 1, true, 0 or false/);
    const app = createApp({ env: {}, notifier: {} });
    expect(() => createHttpServer(app, { env: { [REQUIRE_CONTRACT_ENV]: 'on' } })).toThrow(REQUIRE_CONTRACT_ENV);
    app.store.close();
  });

  async function post(baseUrl: string, key: string, headers: Record<string, string>, body: Record<string, unknown> = {}) {
    return fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', ...body }),
    });
  }

  async function withEnv<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
    const prior = process.env[REQUIRE_CONTRACT_ENV];
    if (value === undefined) delete process.env[REQUIRE_CONTRACT_ENV]; else process.env[REQUIRE_CONTRACT_ENV] = value;
    try { return await fn(); }
    finally { if (prior === undefined) delete process.env[REQUIRE_CONTRACT_ENV]; else process.env[REQUIRE_CONTRACT_ENV] = prior; }
  }

  it('when set, a call with no version is refused and a supported version is served', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'galore-require-'));
    await withEnv('1', async () => {
      const started = await startEvaluation({ directory, port: 0 });
      try {
        const missing = await post(started.config.baseUrl, started.config.agentKey, {});
        expect(missing.status).toBe(400);
        const body = await missing.json() as { error?: { message?: string } };
        expect(body.error?.message).toContain('Missing contract version');
        expect((await post(started.config.baseUrl, started.config.agentKey, { [MCP_CONTRACT_HEADER]: '1' })).status).toBe(200);
        expect((await post(started.config.baseUrl, started.config.agentKey, {}, { contractVersion: 1 })).status).toBe(200);
        expect((await post(started.config.baseUrl, started.config.agentKey, { [MCP_CONTRACT_HEADER]: '9' })).status).toBe(400);
      } finally { await started.close(); }
    });
    rmSync(directory, { recursive: true, force: true });
  });

  it('by default, a call with no version is still served', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'galore-default-'));
    await withEnv(undefined, async () => {
      const started = await startEvaluation({ directory, port: 0 });
      try { expect((await post(started.config.baseUrl, started.config.agentKey, {})).status).toBe(200); }
      finally { await started.close(); }
    });
    rmSync(directory, { recursive: true, force: true });
  });

  it('an unrecognised value stops the evaluation server from starting', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'galore-badenv-'));
    await withEnv('maybe', async () => {
      await expect(startEvaluation({ directory, port: 0 })).rejects.toThrow(REQUIRE_CONTRACT_ENV);
    });
    rmSync(directory, { recursive: true, force: true });
  });
});
