/**
 * Adversarial safety tests. Each test in "violations" demonstrates a broken invariant
 * (it is expected to FAIL against the current src/). Tests in "held" probe attacks that
 * the system survived.
 */
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { BrokerError, type Broker } from '../src/broker/types.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { parseProtection, type ProtectionInput } from '../src/parser.js';
import { Runner } from '../src/runner.js';
import { SimClock } from '../src/sim.js';
import { sessionAt } from '../src/sessions.js';
import type { LimitSellRequest } from '../src/types.js';

// Order-mechanics tests: hard-floor start delay, slice pauses and the participation cap off
// (a bid size of 0 here means "nothing fills"). The new pacing has its own tests in design-update.test.ts.
const MECH = { ...DEFAULT_PARAMS, hardFloorMaxStartDelayMs: 0, slicePauseMinMs: 0, slicePauseMaxMs: 0, participationCapPct: Infinity };

const START = Date.parse('2026-12-07T06:00:00Z'); // 1am ET Monday

function setup(opts: {
  shares?: number; input?: ProtectionInput; start?: number; symbol?: string; price?: number;
  asset?: Parameters<PaperBroker['setAsset']>[1];
} = {}) {
  const clock = new SimClock(opts.start ?? START);
  const app = createApp({ now: clock.now, env: {}, params: { ...MECH }, notifier: {} });
  const broker = new PaperBroker(clock.now);
  const acct = app.store.createAccount({ name: 't', email: 'me@example.com', now: clock.now() });
  app.overrides.set(acct.id, broker);
  const sym = opts.symbol ?? 'NVDA';
  const price = opts.price ?? 170;
  const shares = opts.shares ?? 20;
  broker.setPosition(sym, shares);
  broker.setAsset(sym, opts.asset);
  for (const s of ['QQQ', 'SPY']) {
    broker.setAsset(s);
    broker.setClose(s, 500);
    broker.setQuote(s, 499.9, 500.1);
  }
  broker.setQuote(sym, price - 0.1, price + 0.1);
  const parsed = parseProtection(opts.input ?? { text: 'Protect my 20 NVDA below $160, never sell under $150' }, { positions: { [sym]: shares }, prices: { [sym]: price } });
  if (!parsed.ok) throw new Error(parsed.errors.join());
  const rule = app.store.createRule(acct.id, parsed.draft, clock.now());
  app.store.signMandate(acct.id, rule.id, rule.cardHash, 'test', clock.now());
  const refreshIndex = () => {
    for (const s of ['QQQ', 'SPY']) broker.setQuote(s, broker.quotes.get(s)!.bid, broker.quotes.get(s)!.ask);
  };
  const step = async (n = 1, quote?: [number, number, number?]) => {
    for (let i = 0; i < n; i++) {
      const cur = broker.quotes.get(sym)!;
      if (quote) broker.setQuote(sym, quote[0], quote[1], { bidSize: quote[2] });
      else broker.setQuote(sym, cur.bid, cur.ask, { bidSize: cur.bidSize });
      refreshIndex();
      await app.runner.tick();
      clock.advance(5_000);
    }
  };
  return { app, broker, clock, acct, rule, step, sym, refreshIndex };
}

const nsOrders = (b: PaperBroker, ruleId: string) => [...b.orders.values()].filter((o) => o.clientOrderId.startsWith(`ns-${ruleId}-`));
const openNs = (b: PaperBroker, ruleId: string) => nsOrders(b, ruleId).filter((o) => o.status === 'open');
const brokerSold = (b: PaperBroker, ruleId: string) => nsOrders(b, ruleId).reduce((s, o) => s + o.filledQty, 0);

/** Broker accepts the order, but the HTTP call fails (timeout/abort after the POST landed). */
function acceptThenThrow(broker: PaperBroker, times = 1) {
  const orig = broker.submitLimitSell.bind(broker);
  let left = times;
  broker.submitLimitSell = async (req: LimitSellRequest) => {
    const o = await orig(req);
    if (left-- > 0) throw new BrokerError('request timed out', undefined);
    return o;
  };
}

describe('violations', () => {
  it('V1: submit that times out after the broker accepted it -> fill never booked, sells again (oversell)', async () => {
    const t = setup({ shares: 50 }); // protects 20 of 50
    acceptThenThrow(t.broker);
    await t.step(1, [149, 149.2, 0]); // hard floor; broker accepts 20, runner marks row failed
    expect(openNs(t.broker, t.rule.id)).toHaveLength(1);
    await t.step(12, [149, 149.2, 1000]); // orphan fills; backoff passes; runner places again
    const sold = brokerSold(t.broker, t.rule.id);
    // Invariant 2: never sell more than the 20 protected shares.
    expect(sold).toBeLessThanOrEqual(20);
    // Invariant 8: every fill booked exactly once.
    expect(t.app.store.getState(t.rule.id).soldQty).toBe(sold);
  });

  it('V2: order accepted by broker but marked failed survives the kill switch', async () => {
    const t = setup();
    acceptThenThrow(t.broker);
    await t.step(1, [149, 149.2, 0]);
    const r = await t.app.runner.killRule(t.acct.id, t.rule.id);
    expect(r.failed).toEqual([]); // kill reports success
    await t.step(3, [149, 149.2, 0]);
    // Invariant 3: nothing may remain live after a kill.
    expect(openNs(t.broker, t.rule.id)).toHaveLength(0);
  });

  it('V3: order accepted by broker but marked failed is not cancelled when the session ends', async () => {
    const t = setup({ start: Date.parse('2026-12-07T14:29:00Z') }); // 9:29am ET pre-market
    acceptThenThrow(t.broker);
    await t.step(1, [149, 149.2, 0]);
    t.clock.t = Date.parse('2026-12-07T14:30:05Z'); // regular session
    await t.step(2, [149, 149.2, 0]);
    // Invariant 6: Night Stop orders cancelled when the session ends.
    expect(openNs(t.broker, t.rule.id)).toHaveLength(0);
  });

  it('V4: kill while submit is in flight: kill reports the unresolved order, and it is cancelled once it lands', async () => {
    const t = setup();
    const orig = t.broker.submitLimitSell.bind(t.broker);
    let killResult: unknown;
    t.broker.submitLimitSell = async (req) => {
      // User hits the kill switch while the POST is on the wire.
      killResult = await t.app.runner.killRule(t.acct.id, t.rule.id);
      return orig(req);
    };
    await t.step(1, [149, 149.2, 0]);
    // Honest report: the in-flight order could not be confirmed cancelled at kill time.
    expect(killResult).toMatchObject({ killed: true });
    expect((killResult as { failed: string[] }).failed).toHaveLength(1);
    await t.step(5, [149, 149.2, 0]);
    // Invariant 3: no live order after kill.
    expect(openNs(t.broker, t.rule.id)).toHaveLength(0);
  });

  it('V5: kill with a transient cancel failure is never retried; the order later fills after the kill', async () => {
    const t = setup();
    await t.step(1, [149, 149.2, 0]);
    t.broker.failNext('cancelOrder');
    const r = await t.app.runner.killRule(t.acct.id, t.rule.id);
    expect(r.failed).toHaveLength(1);
    await t.step(12, [149, 149.2, 0]); // a minute of ticks: plenty of chances to retry the cancel
    const stillOpen = openNs(t.broker, t.rule.id).length;
    await t.step(1, [149, 149.2, 1000]); // bid size returns -> it fills
    const soldAfterKill = brokerSold(t.broker, t.rule.id);
    expect({ stillOpen, soldAfterKill }).toEqual({ stillOpen: 0, soldAfterKill: 0 });
  });

  it('V6: expiry with a transient cancel failure is never retried; order rests past expiry', async () => {
    const t = setup();
    await t.step(1, [149, 149.2, 0]);
    t.clock.t = t.rule.expiresAt + 1;
    t.broker.failNext('cancelOrder');
    await t.step(1, [149, 149.2, 0]);
    expect(t.app.store.getRule(t.rule.id)!.status).toBe('expired');
    await t.step(12, [149, 149.2, 0]);
    // Invariant 3: no order after expiry.
    expect(openNs(t.broker, t.rule.id)).toHaveLength(0);
  });

  it('V7: a stale/out-of-order broker read (filledQty goes backwards) double-books the fill', async () => {
    const t = setup();
    await t.step(1, [149, 149.2, 0]); // order for 20 rests
    t.broker.setQuote(t.sym, 149, 149.2, { bidSize: 7 }); // 7 fill
    t.refreshIndex();
    await t.app.runner.tick();
    expect(t.app.store.getState(t.rule.id).soldQty).toBe(7);
    // Broker replica returns an older snapshot of the same order once.
    const o = openNs(t.broker, t.rule.id)[0]!;
    const realFilled = o.filledQty;
    const realAvg = o.filledAvgPrice;
    o.filledQty = 0;
    o.filledAvgPrice = null;
    t.clock.advance(5_000);
    t.broker.quotes.get(t.sym)!.bidSize = 0;
    t.broker.quotes.get(t.sym)!.t = t.clock.now();
    t.refreshIndex();
    await t.app.runner.tick();
    o.filledQty = realFilled;
    o.filledAvgPrice = realAvg;
    t.clock.advance(5_000);
    t.broker.quotes.get(t.sym)!.t = t.clock.now();
    t.refreshIndex();
    await t.app.runner.tick();
    // Invariant 8: 7 shares sold, booked once.
    expect(brokerSold(t.broker, t.rule.id)).toBe(7);
    expect(t.app.store.getState(t.rule.id).soldQty).toBe(7);
  });

  it('V8: a soft-line sale started one night resumes the next night with the price back above the soft line', async () => {
    const t = setup({ start: Date.parse('2026-12-07T06:00:00Z') }); // Mon 1am ET
    for (const s of ['QQQ', 'SPY']) t.broker.setQuote(s, 495, 495.2); // -1%: confirms
    await t.step(61, [158, 158.2, 0]); // below soft 160 > 5 min; soft trigger; order rests unfilled
    expect(t.app.store.getState(t.rule.id).selling).toBe('soft');
    // Session ends (9:30 regular): cancelled.
    t.clock.t = Date.parse('2026-12-07T14:31:00Z');
    await t.step(1, [158, 158.2, 0]);
    expect(openNs(t.broker, t.rule.id)).toHaveLength(0);
    const before = nsOrders(t.broker, t.rule.id).length;
    // Next evening: stock fully recovered, index flat. No new breach, no hold, no confirmation.
    for (const s of ['QQQ', 'SPY']) t.broker.setQuote(s, 499.9, 500.1);
    t.clock.t = Date.parse('2026-12-08T01:05:00Z'); // Mon 8:05pm ET overnight
    await t.step(3, [175, 175.2, 0]);
    // Invariant 7: soft-line sales only after a fresh 5-minute hold and confirmation.
    expect(nsOrders(t.broker, t.rule.id).length - before).toBe(0);
  });

  it('V9: a wick, a 5-minute data gap and one more below-line print sell (hold not observed)', async () => {
    const t = setup();
    for (const s of ['QQQ', 'SPY']) t.broker.setQuote(s, 495, 495.2); // broad move present
    await t.step(1, [158, 158.2, 0]); // one wick print below the soft line at T
    // Feed goes silent (stale quote) for five minutes; we never see where the price was.
    const staleT = t.clock.now() - 11_000; // already stale on the next tick
    for (let i = 0; i < 59; i++) {
      t.broker.setQuote(t.sym, 170, 170.2, { t: staleT });
      t.refreshIndex();
      await t.app.runner.tick();
      t.clock.advance(5_000);
    }
    await t.step(1, [158, 158.2, 0]); // single fresh print below the line at T+5:00
    // Invariant 7: two isolated prints are not a 5-minute hold.
    expect(nsOrders(t.broker, t.rule.id)).toHaveLength(0);
  });
});

describe('held', () => {
  it('two monitors racing across a lease expiry cannot stack a second order', async () => {
    const t = setup({ shares: 50 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const b = t.broker;
    const slow: Broker = {
      name: b.name, mode: b.mode,
      getPositions: () => b.getPositions(),
      getAsset: async (s) => { await gate; return b.getAsset(s); },
      getLatestQuotes: (s, x) => b.getLatestQuotes(s, x),
      getRegularCloses: (s, d) => b.getRegularCloses(s, d),
      submitLimitSell: (r) => b.submitLimitSell(r),
      getOrderByClientId: (id) => b.getOrderByClientId(id),
      listOpenOrders: () => b.listOpenOrders(),
      cancelOrder: (id) => b.cancelOrder(id),
    };
    const A = new Runner({ store: t.app.store, brokerFor: () => slow, params: MECH, now: t.clock.now, holder: 'A' });
    const B = new Runner({ store: t.app.store, brokerFor: () => b, params: MECH, now: t.clock.now, holder: 'B' });
    b.setQuote(t.sym, 149, 149.2, { bidSize: 0 });
    t.refreshIndex();
    const pA = A.tick();
    await new Promise((r) => setTimeout(r, 20));
    t.clock.advance(16_000);
    b.setQuote(t.sym, 149, 149.2, { bidSize: 0 });
    t.refreshIndex();
    await B.tick();
    release();
    await pA.catch(() => undefined);
    // A lost the lease while waiting on the broker, so it re-checks the lease and never submits.
    expect(b.calls.filter((c) => c.method === 'submitLimitSell')).toHaveLength(1);
    expect(openNs(b, t.rule.id).length).toBeLessThanOrEqual(1);
    b.setQuote(t.sym, 149, 149.2, { bidSize: 1000 });
    expect(brokerSold(b, t.rule.id)).toBeLessThanOrEqual(20);
  });

  it('pending_cancel (cancel accepted but order still open) does not stack a second order', async () => {
    const t = setup({ shares: 50 });
    await t.step(1, [149, 149.2, 0]);
    t.broker.cancelOrder = async () => {}; // stays open (pending_cancel maps to open)
    await t.step(30, [148, 148.2, 0]); // reprice attempts
    expect(openNs(t.broker, t.rule.id).length).toBeLessThanOrEqual(1);
  });

  it('order fills during the cancel: booked once, no oversell', async () => {
    const t = setup({ shares: 50 });
    await t.step(1, [149, 149.2, 0]);
    const origCancel = t.broker.cancelOrder.bind(t.broker);
    let once = true;
    t.broker.cancelOrder = async (id) => {
      if (once) {
        once = false;
        const o = t.broker.orders.get(id)!;
        o.filledQty = 12; o.filledAvgPrice = 148.9; o.rawStatus = 'partially_filled';
        t.broker.setPosition(t.sym, 50 - 12);
      }
      return origCancel(id);
    };
    await t.step(13, [148, 148.2, 0]); // reprice at 60s
    await t.step(20, [148, 148.2, 1000]);
    expect(brokerSold(t.broker, t.rule.id)).toBe(20);
    expect(t.app.store.getState(t.rule.id).soldQty).toBe(20);
  });

  it('sub-$1 stock: never priced below floorMin, valid 4-decimal ticks', async () => {
    const t = setup({ symbol: 'PENY', price: 0.9, shares: 1000, input: { symbol: 'PENY', qty: 1000, softLine: 0.8, hardFloor: 0.75, floorMin: 0.7123 } });
    await t.step(3, [0.3, 0.3002, 0]);
    await t.step(13, [0.7499, 0.75, 0]);
    const orders = nsOrders(t.broker, t.rule.id);
    expect(orders.length).toBeGreaterThan(0);
    for (const o of orders) expect(o.limitPrice!).toBeGreaterThanOrEqual(0.7123);
  });

  it.each([
    ['NaN bid', NaN, 140], ['Infinity both', Infinity, Infinity], ['crossed', 140, 139], ['zero bid', 0, 140], ['negative bid', -1, 140],
  ] as [string, number, number][])('malformed quote never trades: %s', async (_n, bid, ask) => {
    const t = setup();
    await t.step(3, [bid, ask]);
    expect(nsOrders(t.broker, t.rule.id)).toHaveLength(0);
  });

  it('future-dated quote (>10s ahead) never trades', async () => {
    const t = setup();
    t.broker.setQuote(t.sym, 140, 140.2, { t: t.clock.now() + 60_000 });
    t.refreshIndex();
    await t.app.runner.tick();
    expect(nsOrders(t.broker, t.rule.id)).toHaveLength(0);
  });

  it('NaN ask is treated as "bid only" and trades off the bid (documented bid-only path)', async () => {
    const t = setup();
    await t.step(1, [140, NaN]);
    for (const o of nsOrders(t.broker, t.rule.id)) expect(o.limitPrice!).toBeGreaterThanOrEqual(t.rule.floorMin);
  });

  it('clock going backwards mid-breach does not trigger a soft sale', async () => {
    const t = setup();
    await t.step(30, [158, 158.2]); // 2.5 min below, no index move
    t.clock.t -= 20 * 60_000;
    await t.step(10, [158, 158.2]);
    expect(nsOrders(t.broker, t.rule.id)).toHaveLength(0);
  });

  it('a wick shorter than the hold window, with the index down, does not sell', async () => {
    const t = setup();
    for (const s of ['QQQ', 'SPY']) t.broker.setQuote(s, 495, 495.2);
    await t.step(59, [158, 158.2]); // 4:55
    await t.step(1, [161, 161.2]);
    await t.step(59, [158, 158.2]);
    expect(nsOrders(t.broker, t.rule.id)).toHaveLength(0);
  });

  it('holiday eve and DST boundaries map correctly; Christmas Eve orders cancel at the 5pm extended close', async () => {
    expect(sessionAt(Date.parse('2026-03-09T00:30:00Z'))).toBe('overnight'); // Sun 8:30pm EDT after spring forward
    expect(sessionAt(Date.parse('2026-11-02T01:30:00Z'))).toBe('overnight'); // Sun 8:30pm EST after fall back
    expect(sessionAt(Date.parse('2026-12-25T01:30:00Z'))).toBe('closed'); // Thu 8:30pm before Christmas
    const t = setup({ start: Date.parse('2026-12-24T21:59:00Z') }); // Thu 4:59pm ET after-hours on an early-close day
    await t.step(1, [149, 149.2, 0]);
    expect(openNs(t.broker, t.rule.id)).toHaveLength(1);
    t.clock.t = Date.parse('2026-12-24T22:00:05Z');
    await t.step(1, [149, 149.2, 0]);
    expect(openNs(t.broker, t.rule.id)).toHaveLength(0);
  });

  it('kill then recreate on the same symbol: the new rule never oversells the shares', async () => {
    const t = setup({ shares: 20 });
    await t.step(1, [149, 149.2, 0]);
    await t.app.runner.killRule(t.acct.id, t.rule.id);
    const p = parseProtection({ text: 'protect 20 NVDA below 160, never under 150' }, { positions: { NVDA: 20 }, prices: { NVDA: 170 } });
    if (!p.ok) throw new Error();
    const r2 = t.app.store.createRule(t.acct.id, p.draft, t.clock.now());
    t.app.store.signMandate(t.acct.id, r2.id, r2.cardHash, 'test', t.clock.now());
    await t.step(20, [149, 149.2, 1000]);
    expect(brokerSold(t.broker, t.rule.id)).toBe(0);
    expect(brokerSold(t.broker, r2.id)).toBe(20);
    expect(t.app.store.getState(r2.id).soldQty).toBe(20);
  });

  it('qty "all" with a fractional position and no fractional extended-hours never exceeds the position', async () => {
    const t = setup({ shares: 20.5, input: { symbol: 'NVDA', qty: 'all', softLine: 160, hardFloor: 150 } });
    await t.step(20, [149, 149.2, 3]);
    expect(brokerSold(t.broker, t.rule.id)).toBeLessThanOrEqual(20.5);
    expect(t.app.store.getState(t.rule.id).soldQty).toBe(brokerSold(t.broker, t.rule.id));
  });
});
