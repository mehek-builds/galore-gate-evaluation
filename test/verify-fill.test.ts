import { expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { parseProtection } from '../src/parser.js';
import { SimClock } from '../src/sim.js';
import type { BrokerOrder } from '../src/types.js';

const START = Date.parse('2026-12-07T06:00:00Z');

it('a later broker snapshot with a smaller fill does not reduce the booked sale', async () => {
  const clock = new SimClock(START);
  const app = createApp({ now: clock.now, env: {}, notifier: {}, params: { ...DEFAULT_PARAMS, hardFloorMaxStartDelayMs: 0, slicePauseMinMs: 0, slicePauseMaxMs: 0 } });
  const broker = new PaperBroker(clock.now);
  const account = app.store.createAccount({ name: 'fill', now: clock.now() });
  app.overrides.set(account.id, broker);
  broker.setPosition('NVDA', 20);
  broker.setAsset('NVDA');
  for (const symbol of ['QQQ', 'SPY']) {
    broker.setAsset(symbol);
    broker.setClose(symbol, 500);
    broker.setQuote(symbol, 499.9, 500.1);
  }
  broker.setQuote('NVDA', 169.9, 170.1);
  const parsed = parseProtection(
    { text: 'Protect my 20 NVDA below $160, never sell under $150' },
    { positions: { NVDA: 20 }, prices: { NVDA: 170 } },
  );
  if (!parsed.ok) throw new Error(parsed.errors.join());
  const rule = app.store.createRule(account.id, parsed.draft, clock.now());
  const mandate = app.store.signMandate(account.id, rule.id, rule.cardHash, 'human', clock.now());
  const clientOrderId = `ns-${rule.id}-1`;
  app.store.insertOrder({
    clientOrderId, ruleId: rule.id, mandateId: mandate.id, accountId: account.id, symbol: 'NVDA',
    qty: 5, limitPrice: 160, status: 'open', trigger: 'hard', createdAt: clock.now(),
  });
  app.store.updateOrder(clientOrderId, { status: 'open', filledQty: 3, filledAvgPrice: 160, brokerOrderId: 'sim-1' }, clock.now());
  app.store.saveState({ ...app.store.getState(rule.id), soldQty: 3, orderSeq: 1 });
  const snapshot: BrokerOrder & { extendedHours: boolean } = {
    id: 'sim-1', clientOrderId, symbol: 'NVDA', side: 'sell', qty: 5, filledQty: 1, filledAvgPrice: 160,
    limitPrice: 160, status: 'open', rawStatus: 'partially_filled', submittedAt: clock.now(), extendedHours: true,
  };
  broker.orders.set(snapshot.id, snapshot);
  await app.runner.tick();
  expect(app.store.getOrder(clientOrderId)!.filledQty).toBe(3);
  expect(app.store.getState(rule.id).soldQty).toBe(3);
  app.store.close();
});
