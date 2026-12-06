import { expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import type { GateMandateInput } from '../src/gate.js';
import { SimClock } from '../src/sim.js';

const START = Date.parse('2026-12-07T15:00:00Z');

function setup() {
  const clock = new SimClock(START);
  const app = createApp({
    env: {}, now: clock.now, notifier: {},
    params: { ...DEFAULT_PARAMS, triggerJitterMaxPct: 0, hardFloorMaxStartDelayMs: 0, slicePauseMinMs: 0, slicePauseMaxMs: 0 },
  });
  const account = app.store.createAccount({ name: 'perm', now: clock.now() });
  const broker = new PaperBroker(clock.now);
  app.overrides.set(account.id, broker);
  for (const symbol of ['AAPL', 'MSFT', 'SPY', 'QQQ']) {
    broker.setAsset(symbol);
    broker.setQuote(symbol, 99.98, 100);
    broker.setClose(symbol, 100);
  }
  const card: GateMandateInput = {
    agents: ['agent-A'], symbols: ['AAPL'], maxQty: 10, maxOrderUsd: 5000, maxExposureUsd: 5000,
    maxRiskUsd: 500, maxDailyLossUsd: 500, maxEntriesPerDay: 10, maxEntriesPerSymbol: 10,
    maxPriceDeviationPct: 1, expiresAt: START + 86400_000, resizeDown: false, minRetainedPct: 25,
    syntheticProtectionAccepted: true, protectionSessions: ['regular'], costAllowanceUsd: 0, duplicateWindowSeconds: 0,
  };
  const draft = app.gate.draft(account.id, card);
  app.gate.sign(account.id, draft.mandateId, draft.cardHash, 'human', 'member');
  const intent = {
    mandateId: draft.mandateId, eventId: 'e1', symbol: 'AAPL', qty: 1, limitPrice: 100,
    softLine: 99, stopPrice: 98, floorMin: 97, validUntil: clock.now() + 60_000,
  };
  return { app, account, broker, draft, intent };
}

it('a revoked permission does not allow a later trade', async () => {
  const t = setup();
  t.app.gate.revokeMandate(t.account.id, t.draft.mandateId, 'human', 'member');
  const result = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  expect(result.outcome).toBe('BLOCK');
  expect(result.reason).toBe('NO_SIGNED_MANDATE');
  expect(t.broker.calls.filter(call => call.method === 'submitLimitBuy')).toHaveLength(0);
  expect(() => t.app.gate.sign(t.account.id, t.draft.mandateId, t.draft.cardHash, 'human', 'member')).toThrow(/pending/);
  t.app.store.close();
});

it('halted entries do not reach the brokerage', async () => {
  const t = setup();
  t.app.gate.halt(t.account.id);
  const result = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  expect(result.reason).toBe('ENTRIES_HALTED');
  expect(t.broker.calls.filter(call => call.method === 'submitLimitBuy')).toHaveLength(0);
  t.app.store.close();
});
