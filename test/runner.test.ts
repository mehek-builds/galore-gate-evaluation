import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { BrokerError } from '../src/broker/types.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { parseProtection } from '../src/parser.js';
import { Runner } from '../src/runner.js';
import { SCENARIOS, SimClock, runScenario } from '../src/sim.js';
import { Store } from '../src/store.js';

// Order-mechanics tests: hard-floor start delay, slice pauses and the participation cap off
// (a bid size of 0 here means "nothing fills"). The new pacing has its own tests in design-update.test.ts.
const MECH = { ...DEFAULT_PARAMS, hardFloorMaxStartDelayMs: 0, slicePauseMinMs: 0, slicePauseMaxMs: 0, participationCapPct: Infinity };

const START = Date.parse('2026-12-07T06:00:00Z'); // 1am ET Monday

function setup(opts: { shares?: number; text?: string; start?: number; asset?: Parameters<PaperBroker['setAsset']>[1] } = {}) {
  const clock = new SimClock(opts.start ?? START);
  const app = createApp({ now: clock.now, env: {}, params: { ...MECH }, notifier: {} });
  const broker = new PaperBroker(clock.now);
  const acct = app.store.createAccount({ name: 't', email: 'me@example.com', now: clock.now() });
  app.overrides.set(acct.id, broker);
  const shares = opts.shares ?? 20;
  broker.setPosition('NVDA', shares);
  broker.setAsset('NVDA', opts.asset);
  for (const s of ['QQQ', 'SPY']) {
    broker.setAsset(s);
    broker.setClose(s, 500);
    broker.setQuote(s, 499.9, 500.1);
  }
  broker.setQuote('NVDA', 169.9, 170.1);
  const parsed = parseProtection({ text: opts.text ?? 'Protect my 20 NVDA below $160, never sell under $150' }, { positions: { NVDA: shares }, prices: { NVDA: 170 } });
  if (!parsed.ok) throw new Error(parsed.errors.join());
  const rule = app.store.createRule(acct.id, parsed.draft, clock.now());
  app.store.signMandate(acct.id, rule.id, rule.cardHash, 'test', clock.now());
  const step = async (n = 1, quote?: [number, number, number?]) => {
    for (let i = 0; i < n; i++) {
      if (quote) broker.setQuote('NVDA', quote[0], quote[1], { bidSize: quote[2] });
      else broker.setQuote('NVDA', broker.quotes.get('NVDA')!.bid, broker.quotes.get('NVDA')!.ask, { bidSize: broker.quotes.get('NVDA')!.bidSize });
      for (const s of ['QQQ', 'SPY']) broker.setQuote(s, broker.quotes.get(s)!.bid, broker.quotes.get(s)!.ask);
      await app.runner.tick();
      clock.advance(5_000);
    }
  };
  return { app, broker, clock, acct, rule, step };
}

const placed = (b: PaperBroker) => b.calls.filter((c) => c.method === 'submitLimitSell').map((c) => c.args as { qty: number; limitPrice: number; extendedHours: boolean; clientOrderId: string });

describe('paper-trading scenarios (simulated nights)', () => {
  it.each(SCENARIOS.map((s) => [s.name, s]))('%s', async (_n, s) => {
    const r = await runScenario(s);
    // Universal invariants: never below the floor minimum, never more than protected, every order tied to a mandate.
    for (const o of placed(r.broker)) {
      expect(o.limitPrice).toBeGreaterThanOrEqual(147);
      expect(o.extendedHours).toBe(true);
      expect(o.clientOrderId.startsWith(`ns-${r.ruleId}-`)).toBe(true);
    }
    expect(r.soldQty).toBeLessThanOrEqual(s.shares);
    if (r.minFillPrice !== null) expect(r.minFillPrice).toBeGreaterThanOrEqual(147);
    for (const o of r.app.store.ordersForRule(r.ruleId)) expect(r.app.store.getMandate(o.mandateId)?.ruleId).toBe(r.ruleId);
    expect(r.app.store.verifyAuditChain()).toBeNull();

    switch (s.name) {
      case 'quiet-night':
      case '2am-wick':
        expect(r.soldQty).toBe(0);
        expect(r.ordersPlaced).toBe(0);
        expect(r.ruleStatus).toBe('active');
        break;
      case 'confirmed-by-index': {
        expect(r.soldQty).toBe(20);
        const trig = r.app.store.audit({ ruleId: r.ruleId }).find((e) => e.kind === 'trigger')!;
        expect(trig.ts - Date.parse(s.start)).toBe(10 * 60_000); // breach at 5m + 5m hold
        expect(String(trig.data.reason)).toMatch(/QQQ/);
        break;
      }
      case 'stock-specific-drop': {
        const trig = r.app.store.audit({ ruleId: r.ruleId }).find((e) => e.kind === 'trigger')!;
        expect(trig.ts - Date.parse(s.start)).toBe(20 * 60_000); // breach at 5m + 15m
        expect(r.soldQty).toBe(20);
        break;
      }
      case 'gap-through-floor':
        expect(r.soldQty).toBe(20);
        expect(r.minFillPrice).toBe(148);
        break;
      case 'crash-below-floor-minimum':
        expect(r.soldQty).toBe(0);
        expect(r.ruleStatus).toBe('active'); // still trying, parked at the floor minimum
        expect(r.ordersPlaced).toBe(1); // no churn: same price is left resting
        expect([...r.broker.orders.values()].filter((o) => o.status === 'open')).toHaveLength(1);
        expect(r.report).toMatch(/held at your never-sell-for-less-than price/);
        break;
      case 'thin-market': {
        expect(r.soldQty).toBe(20);
        expect(placed(r.broker).every((o) => o.qty === 5)).toBe(true);
        const fills = r.app.store.audit({ ruleId: r.ruleId }).filter((e) => e.kind === 'fill').map((e) => e.ts);
        for (let i = 1; i < fills.length; i++) expect(fills[i]! - fills[i - 1]!).toBeGreaterThanOrEqual(20_000); // slice pause
        break;
      }
      case 'thin-book-participation-cap':
        expect(r.soldQty).toBeGreaterThan(0);
        expect(placed(r.broker).every((o) => o.qty <= 2)).toBe(true);
        break;
      case 'not-overnight-eligible':
        expect(r.ordersPlaced).toBe(0);
        expect(r.report).toMatch(/could not be traded/);
        break;
    }
  });
});

describe('runner edge cases', () => {
  it('re-prices an unfilled order after 60s with one open order at a time', async () => {
    const t = setup();
    await t.step(1, [149, 149.2, 0]); // hard floor; bid size 0 -> no fill
    expect(placed(t.broker)).toHaveLength(1);
    await t.step(11, [149, 149.2, 0]); // 55s: still waiting
    expect(placed(t.broker)).toHaveLength(1);
    await t.step(1, [148.5, 148.7, 0]); // 60s: lower bid -> re-price
    const p = placed(t.broker);
    expect(p).toHaveLength(2);
    expect(p[1]!.limitPrice).toBe(148.2);
    expect([...t.broker.orders.values()].filter((o) => o.status === 'open')).toHaveLength(1);
  });

  it('books partial fills and never oversells', async () => {
    const t = setup();
    await t.step(1, [149, 149.2, 7]); // 7 shares at the bid
    expect(t.app.store.getState(t.rule.id).soldQty).toBe(7);
    await t.step(13, [149, 149.2, 7]);
    await t.step(14, [149, 149.2, 7]);
    const sold = t.app.store.getState(t.rule.id).soldQty;
    expect(sold).toBe(20);
    expect(t.broker.positions.get('NVDA')).toBeUndefined();
    expect(t.app.store.getRule(t.rule.id)!.status).toBe('completed');
  });

  it('protects only the protected shares of a larger position', async () => {
    const t = setup({ shares: 50 });
    await t.step(3, [149, 149.2]);
    expect(t.broker.positions.get('NVDA')!.qty).toBe(30);
    expect(t.app.store.getRule(t.rule.id)!.status).toBe('completed');
  });

  it('recomputes quantity when the user sells shares mid-night', async () => {
    const t = setup();
    await t.step(1);
    t.broker.setPosition('NVDA', 8);
    await t.step(2, [149, 149.2]);
    expect(placed(t.broker)[0]!.qty).toBe(8);
    expect(t.app.store.getRule(t.rule.id)!.status).toBe('completed');
  });

  it('completes when the position is gone', async () => {
    const t = setup();
    t.broker.setPosition('NVDA', 0);
    await t.step(2, [149, 149.2]);
    expect(placed(t.broker)).toHaveLength(0);
    const r = t.app.store.getRule(t.rule.id)!;
    expect(r.status).toBe('completed');
  });

  it('does not touch shares reserved by the user’s own order', async () => {
    const t = setup();
    await t.broker.submitLimitSell({ symbol: 'NVDA', qty: 20, limitPrice: 500, clientOrderId: 'user-1', extendedHours: true });
    await t.step(2, [149, 149.2]);
    expect(placed(t.broker).filter((o) => o.clientOrderId.startsWith('ns-'))).toHaveLength(0);
    expect(t.app.store.getRule(t.rule.id)!.status).toBe('active');
    expect(t.app.store.audit({ ruleId: t.rule.id }).some((e) => e.kind === 'order_blocked' && JSON.stringify(e.data).includes('reserved'))).toBe(true);
  });

  it('blocks orders on stale quotes and fails over cleanly', async () => {
    const t = setup();
    t.broker.setQuote('NVDA', 140, 140.2, { t: START - 60_000 });
    await t.app.runner.tick();
    expect(placed(t.broker)).toHaveLength(0);
    expect(t.app.store.audit({ ruleId: t.rule.id }).some((e) => e.kind === 'no_data')).toBe(true);
  });

  it('survives broker errors without placing orders and audits them once', async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) t.broker.failNext('getPositions');
    await t.step(3, [140, 140.2]);
    expect(placed(t.broker)).toHaveLength(0);
    expect(t.app.store.audit({ accountId: t.acct.id }).filter((e) => e.kind === 'broker_error')).toHaveLength(1);
    await t.step(1, [149, 149.2]);
    expect(placed(t.broker)).toHaveLength(1);
  });

  it('backs off after a rejected order, then retries', async () => {
    const t = setup();
    t.broker.failNext('submitLimitSell', new BrokerError('rejected', 422));
    await t.step(1, [149, 149.2]);
    expect(t.app.store.ordersForRule(t.rule.id)[0]!.status).toBe('failed');
    await t.step(5, [149, 149.2]); // inside 30s backoff
    expect(placed(t.broker)).toHaveLength(1);
    await t.step(2, [149, 149.2]);
    expect(placed(t.broker)).toHaveLength(2);
    expect(t.app.store.getState(t.rule.id).soldQty).toBe(20);
  });

  it('a timed-out submit stays pending and is adopted, not re-sent', async () => {
    const t = setup();
    const orig = t.broker.submitLimitSell.bind(t.broker);
    t.broker.submitLimitSell = async (req) => {
      await orig(req); // the broker accepted it...
      throw new BrokerError('timeout'); // ...but the response was lost
    };
    await t.step(1, [149, 149.2, 0]);
    expect(t.app.store.ordersForRule(t.rule.id)[0]!.status).not.toBe('failed');
    t.broker.submitLimitSell = orig;
    await t.step(3, [149, 149.2, 0]);
    expect(t.broker.calls.filter((c) => c.method === 'submitLimitSell')).toHaveLength(1);
    expect(t.app.store.ordersForRule(t.rule.id)[0]!.status).toBe('open');
  });

  it('recovers an order that was sent but not recorded (crash between submit and save)', async () => {
    const t = setup();
    await t.step(1, [149, 149.2, 0]);
    const row = t.app.store.ordersForRule(t.rule.id)[0]!;
    t.app.store.updateOrder(row.clientOrderId, { status: 'submitting', brokerOrderId: null });
    t.broker.setQuote('NVDA', 149, 149.2, { bidSize: 100 });
    await t.step(1, [149, 149.2]);
    expect(t.app.store.getOrder(row.clientOrderId)!.status).toBe('filled');
    expect(t.app.store.getState(t.rule.id).soldQty).toBe(20);
  });

  it('kill switch: stops the rule and cancels its live order', async () => {
    const t = setup();
    await t.step(1, [149, 149.2, 0]);
    const r = await t.app.runner.killRule(t.acct.id, t.rule.id);
    expect(r).toMatchObject({ killed: true, canceled: 1, failed: [] });
    expect([...t.broker.orders.values()].every((o) => o.status !== 'open')).toBe(true);
    await t.step(3, [140, 140.2]);
    expect(placed(t.broker)).toHaveLength(1);
  });

  it('kill switch reports orders it could not cancel', async () => {
    const t = setup();
    await t.step(1, [149, 149.2, 0]);
    t.broker.failNext('cancelOrder');
    const r = await t.app.runner.killRule(t.acct.id, t.rule.id);
    expect(r.failed).toHaveLength(1);
    expect(t.app.store.getRule(t.rule.id)!.status).toBe('killed');
  });

  it('platform halt cancels live orders and blocks new ones', async () => {
    const t = setup();
    await t.step(1, [149, 149.2, 0]);
    t.app.store.setSetting('platform_halt', '1');
    await t.step(3, [140, 140.2]);
    expect([...t.broker.orders.values()].every((o) => o.status !== 'open')).toBe(true);
    expect(placed(t.broker)).toHaveLength(1);
    t.app.store.setSetting('platform_halt', '0');
    await t.step(1, [149, 149.2]);
    expect(placed(t.broker)).toHaveLength(2);
  });

  it('cancels its orders when the protected session ends (9:30 open)', async () => {
    const t = setup({ start: Date.parse('2026-12-07T14:29:00Z') }); // 9:29am ET
    await t.step(1, [149, 149.2, 0]);
    expect(placed(t.broker)).toHaveLength(1);
    t.clock.t = Date.parse('2026-12-07T14:30:05Z');
    await t.step(1, [149, 149.2, 0]);
    expect([...t.broker.orders.values()].every((o) => o.status !== 'open')).toBe(true);
    expect(placed(t.broker)).toHaveLength(1);
  });

  it('expires rules and cancels their orders', async () => {
    const t = setup();
    await t.step(1, [149, 149.2, 0]);
    t.clock.t = t.rule.expiresAt + 1;
    await t.step(1, [149, 149.2, 0]);
    expect(t.app.store.getRule(t.rule.id)!.status).toBe('expired');
    expect([...t.broker.orders.values()].every((o) => o.status !== 'open')).toBe(true);
  });

  it('a pending (unsigned) rule never trades', async () => {
    const t = setup();
    await t.app.runner.killRule(t.acct.id, t.rule.id);
    const p = parseProtection({ text: 'protect 20 NVDA below 160, never under 150' }, { positions: { NVDA: 20 }, prices: { NVDA: 170 } });
    if (!p.ok) throw new Error();
    t.app.store.createRule(t.acct.id, p.draft, t.clock.now());
    await t.step(3, [140, 140.2]);
    expect(placed(t.broker)).toHaveLength(0);
  });

  it('does not trade overnight-halted symbols', async () => {
    const t = setup({ asset: { overnightHalted: true } });
    await t.step(2, [140, 140.2]);
    expect(placed(t.broker)).toHaveLength(0);
  });

  it('only one monitor runs at a time (lease)', async () => {
    const store = new Store();
    let now = START;
    const a = new Runner({ store, brokerFor: () => undefined, params: MECH, now: () => now, holder: 'a' });
    const b = new Runner({ store, brokerFor: () => undefined, params: MECH, now: () => now, holder: 'b' });
    expect((await a.tick()).ran).toBe(true);
    expect((await b.tick()).ran).toBe(false);
    now += 16_000; // a died; lease expired
    expect((await b.tick()).ran).toBe(true);
    expect((await a.tick()).ran).toBe(false);
  });

  it('sends the morning report once, from 6:30 local, by email and SMS', async () => {
    const t = setup();
    const sent: string[] = [];
    const runner = new Runner({
      store: t.app.store, brokerFor: t.app.brokerFor, params: MECH, now: t.clock.now,
      notifier: { email: async (to, subj, html) => void sent.push(`email:${to}:${subj}:${html.startsWith('<p>')}`), sms: async (to) => void sent.push(`sms:${to}`) },
    });
    t.app.store.setContact(t.acct.id, { phone: '+15555550100' });
    expect(await runner.maybeSendMorningReport(t.acct.id)).toBeUndefined(); // 1am
    t.clock.t = Date.parse('2026-12-07T11:35:00Z'); // 6:35am ET
    const body = await runner.maybeSendMorningReport(t.acct.id);
    expect(body).toMatch(/NVDA/);
    expect(await runner.maybeSendMorningReport(t.acct.id)).toBeUndefined(); // once per day
    expect(sent).toEqual(['email:me@example.com:Night Stop: your morning report (2026-12-07):true', 'sms:+15555550100']);
    expect(t.app.store.getReport(t.acct.id)!.delivery).toEqual({ email: 'sent', sms: 'sent' });
  });

  it('records delivery failures instead of hiding them', async () => {
    const t = setup();
    const runner = new Runner({
      store: t.app.store, brokerFor: t.app.brokerFor, params: MECH, now: () => Date.parse('2026-12-07T11:35:00Z'),
      notifier: { email: async () => { throw new Error('smtp down'); } },
    });
    await runner.maybeSendMorningReport(t.acct.id);
    expect(t.app.store.getReport(t.acct.id)!.delivery).toEqual({ email: 'failed: smtp down' });
  });
});
