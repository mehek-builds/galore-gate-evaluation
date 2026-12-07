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
  const account = app.store.createAccount({ name: 'flight', now: clock.now() });
  const broker = new PaperBroker(clock.now);
  app.overrides.set(account.id, broker);
  for (const symbol of ['AAPL', 'MSFT', 'SPY', 'QQQ']) {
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
    mandateId: draft.mandateId, eventId: 'flight-1', symbol: 'AAPL', qty: 1, limitPrice: 100,
    softLine: 99, stopPrice: 98, floorMin: 97, validUntil: clock.now() + 60_000,
  };
  return { app, account, broker, draft, intent };
}

it('connecting a different broker blocks the next trade', async () => {
  const t = setup();
  const first = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  expect(first.outcome).toBe('PASS');
  t.app.store.setBroker(t.account.id, 'paper', 'other-connection', t.app.now());
  const next = await t.app.gate.submit(t.account.id, 'agent-A', { ...t.intent, eventId: 'flight-2', symbol: 'MSFT' });
  expect(next.outcome).toBe('BLOCK');
  expect(next.reason).toBe('BROKER_BINDING_CHANGED');
  expect(t.broker.calls.filter(call => call.method === 'submitLimitBuy')).toHaveLength(1);
  t.app.store.close();
});

it('revoking while a filled trade exists blocks the next trade and keeps the first', async () => {
  const t = setup();
  const first = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
  expect(first.outcome).toBe('PASS');
  t.app.gate.revokeMandate(t.account.id, t.draft.mandateId, 'human', 'member');
  const next = await t.app.gate.submit(t.account.id, 'agent-A', { ...t.intent, eventId: 'flight-2', symbol: 'MSFT' });
  expect(next.reason).toBe('NO_SIGNED_MANDATE');
  expect(t.broker.calls.filter(call => call.method === 'submitLimitBuy')).toHaveLength(1);
  t.app.store.close();
});
