/**
 * The 2026-12-01 design update (PRD R5, R6, R7, R7a, R22, R23, presets, honest report):
 * hidden, clustered, mechanical selling into thin overnight books is what amplified 1987,
 * so the hard floor sells carefully, levels are jittered, headlines can only delay,
 * many triggers on one stock slow everything down, and the report says when holding was better.
 */
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { DEFAULT_PARAMS, PRESETS } from '../src/config.js';
import { evaluate } from '../src/engine.js';
import { hardFloorStartDelayMs, ladderPace, planSlice, slicePauseMs } from '../src/ladder.js';
import { jitterLevels, parseProtection } from '../src/parser.js';
import { SimClock } from '../src/sim.js';
import { Store } from '../src/store.js';
import type { Quote } from '../src/types.js';

const P = DEFAULT_PARAMS;
const START = Date.parse('2026-12-07T06:00:00Z'); // 1am ET Monday, overnight session
const q = (bid: number, ask: number, bidSize = 1_000_000, t = START, symbol = 'NVDA'): Quote => ({ symbol, bid, ask, bidSize, askSize: 100, t });

describe('R7a trigger jitter and the floor gap', () => {
  const ctx = { positions: { NVDA: 20 }, prices: { NVDA: 170 } };

  it('moves both levels down a few cents, off round numbers, never narrowing the gap', () => {
    for (let i = 0; i < 500; i++) {
      const r = parseProtection({ text: 'Protect my 20 NVDA below $160, never sell under $150' }, ctx);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const { softLine, hardFloor, floorMin } = r.draft;
      expect(softLine).toBeLessThan(160);
      expect(softLine).toBeGreaterThanOrEqual(159.76);
      expect(hardFloor).toBeLessThan(150);
      expect(hardFloor).toBeGreaterThanOrEqual(149.77);
      expect(Math.round(softLine * 100) % 5).not.toBe(0);
      expect(Math.round(hardFloor * 100) % 5).not.toBe(0);
      expect(softLine - hardFloor).toBeGreaterThanOrEqual(10 - 1e-9);
      expect(floorMin).toBe(147); // from the user's $150, not the jittered floor
      expect(r.warnings.join(' ')).toMatch(/few cents below round numbers/);
    }
  });

  it('is fixed by a seed: the preview and the created card agree, and accounts differ', () => {
    const a1 = parseProtection({ text: 'Protect my 20 NVDA below $160, never sell under $150' }, { ...ctx, jitterSeed: 'acct-a' });
    const a2 = parseProtection({ text: 'Protect my 20 NVDA below $160, never sell under $150' }, { ...ctx, jitterSeed: 'acct-a' });
    expect(a1.ok && a2.ok && a1.draft.softLine === a2.draft.softLine && a1.draft.hardFloor === a2.draft.hardFloor).toBe(true);
    const floors = new Set<number>();
    for (let i = 0; i < 40; i++) {
      const r = parseProtection({ text: 'Protect my 20 NVDA below $160, never sell under $150' }, { ...ctx, jitterSeed: `acct-${i}` });
      if (r.ok) floors.add(r.draft.hardFloor);
    }
    expect(floors.size).toBeGreaterThan(5); // many accounts on the same round floor spread out
  });

  it('never pushes the floor under an explicit lowest price', () => {
    const r = parseProtection({ text: 'Protect my 20 NVDA below $160, hard floor $150, lowest $150' }, ctx);
    expect(r.ok && r.draft.hardFloor).toBe(150);
  });

  it('keeps cheap stocks to one or two ticks', () => {
    expect(jitterLevels(5.2, 4.9, () => 0.99, 0.15)).toEqual({ soft: 5.19, floor: 4.89 });
  });

  it('rejects a hard floor less than 4 points below the soft line, and says what would work', () => {
    const r = parseProtection({ text: 'Protect my 20 NVDA below $160, never sell under $155' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/at least 4 percentage points below the soft line.*\$153\.2 or lower/);
  });

  it('Careful preset is 5% / 12%, and every preset keeps the gap', () => {
    expect(PRESETS.careful).toEqual({ softPct: 5, floorPct: 12 });
    for (const p of Object.values(PRESETS)) expect(p.floorPct - p.softPct).toBeGreaterThanOrEqual(P.floorGapPct);
    const r = parseProtection({ text: 'protect my nvda, careful' }, { ...ctx, params: { ...P, triggerJitterMaxPct: 0 } });
    expect(r.ok && r.draft).toMatchObject({ softLine: 161.5, hardFloor: 149.6 });
  });
});

describe('R6 participation cap', () => {
  const base = { floorMin: 147, protectedQty: 100, remainingQty: 100, fractionalAllowed: false, params: P };

  it('caps every slice at 20% of the visible bid size', () => {
    expect(planSlice({ ...base, quote: q(158, 158.2, 50) })).toMatchObject({ ok: true, qty: 10, capped: true });
    expect(planSlice({ ...base, quote: q(158, 158.2, 10_000) })).toMatchObject({ ok: true, qty: 100, capped: false });
  });

  it('caps harder while the circuit breaker is on', () => {
    expect(planSlice({ ...base, quote: q(158, 158.2, 50), slowed: true })).toMatchObject({ ok: true, qty: 3 });
  });

  it('waits for bids instead of selling into an empty book', () => {
    expect(planSlice({ ...base, quote: q(158, 158.2, 0) })).toMatchObject({ ok: false, waiting: true, reason: expect.stringMatching(/waiting for bids/) });
    expect(planSlice({ ...base, quote: q(158, 158.2, 4) })).toMatchObject({ ok: false, waiting: true });
    expect(planSlice({ ...base, fractionalAllowed: true, quote: q(158, 158.2, 4) })).toMatchObject({ ok: true, qty: 0.8 });
  });
});

describe('R7 pacing', () => {
  it('gives each rule a fixed hard-floor start delay of 0-30s, spread across rules', () => {
    const delays = Array.from({ length: 200 }, (_, i) => hardFloorStartDelayMs(`rule_${i}`, P));
    for (const d of delays) expect(d >= 0 && d < 30_000).toBe(true);
    expect(hardFloorStartDelayMs('rule_x', P)).toBe(hardFloorStartDelayMs('rule_x', P));
    expect(new Set(delays.map((d) => Math.floor(d / 3_000))).size).toBe(10); // covers the whole window
  });

  it('pauses 20-40s after a filled slice, three times longer under the breaker', () => {
    for (let seq = 1; seq < 50; seq++) {
      const ms = slicePauseMs('rule_x', seq, P);
      expect(ms >= 20_000 && ms < 40_000).toBe(true);
      const slow = slicePauseMs('rule_x', seq, P, true);
      expect(slow >= 60_000 && slow < 120_000).toBe(true);
      expect(Math.abs(slow - ms * 3)).toBeLessThan(3);
    }
  });

  it('applies the start delay only to the hard floor, and the pause only after a fill', () => {
    const delay = hardFloorStartDelayMs('rule_x', P);
    const base = { ruleId: 'rule_x', sellingSince: START, lastClosed: undefined, params: P };
    if (delay > 0) expect(ladderPace({ ...base, trigger: 'hard', now: START })).toMatchObject({ reason: 'hard-floor start delay' });
    expect(ladderPace({ ...base, trigger: 'hard', now: START + delay })).toBeNull();
    expect(ladderPace({ ...base, trigger: 'soft', now: START })).toBeNull();
    const filled = { seq: 1, filledQty: 5, closedAt: START };
    expect(ladderPace({ ...base, trigger: 'soft', lastClosed: filled, now: START + 1_000 })).toMatchObject({ reason: 'slice pause' });
    expect(ladderPace({ ...base, trigger: 'soft', lastClosed: filled, now: START + 40_000 })).toBeNull();
    expect(ladderPace({ ...base, trigger: 'soft', lastClosed: { ...filled, filledQty: 0 }, now: START + 1_000 })).toBeNull(); // re-price cancel
  });
});

describe('R5 confirm-only news check', () => {
  it('a soft-line trigger records when the sale started', () => {
    const rule = {
      id: 'r', accountId: 'a', symbol: 'NVDA', qty: 20, softLine: 160, hardFloor: 150, floorMin: 147, sessions: ['overnight' as const],
      createdAt: 0, expiresAt: START + 1e9, status: 'active' as const, mandateId: 'm', preset: null, sourceText: null, cardHash: 'h', broker: 'paper',
    };
    const out = evaluate({ rule, state: { ruleId: 'r', softBreachSince: null, selling: null, sellingSince: null, soldQty: 0, orderSeq: 0 }, now: START, session: 'overnight', quote: q(149, 149.2), indexQuotes: [], indexRefCloses: {}, newsHold: true, params: P });
    expect(out.decision).toMatchObject({ kind: 'sell', trigger: 'hard' });
    expect(out.nextState.sellingSince).toBe(START);
  });
});

/** A live app with one paper broker per account, all holding NVDA. */
function world(accounts: number, opts: { bidSize?: number; seed?: string } = {}) {
  const clock = new SimClock(START);
  const app = createApp({ now: clock.now, env: {}, params: { ...DEFAULT_PARAMS }, notifier: {} });
  const brokers: PaperBroker[] = [];
  const rules: string[] = [];
  for (let i = 0; i < accounts; i++) {
    const acct = app.store.createAccount({ name: `u${i}`, now: clock.now() });
    const b = new PaperBroker(clock.now);
    b.setPosition('NVDA', 20);
    b.setAsset('NVDA');
    for (const s of ['QQQ', 'SPY']) {
      b.setAsset(s);
      b.setClose(s, 500);
    }
    app.overrides.set(acct.id, b);
    brokers.push(b);
    const r = parseProtection({ text: 'Protect my 20 NVDA below $160, never sell under $150' }, { positions: { NVDA: 20 }, prices: { NVDA: 170 }, jitterSeed: acct.id });
    if (!r.ok) throw new Error(r.errors.join());
    const rule = app.store.createRule(acct.id, r.draft, clock.now());
    app.store.signMandate(acct.id, rule.id, rule.cardHash, 'test', clock.now());
    rules.push(rule.id);
  }
  const quote = (bid: number, ask: number) => {
    for (const b of brokers) {
      b.setQuote('NVDA', bid, ask, { bidSize: opts.bidSize });
      for (const s of ['QQQ', 'SPY']) b.setQuote(s, 499.9, 500.1);
    }
  };
  const step = async (bid: number, ask: number) => {
    quote(bid, ask);
    await app.runner.tick();
    clock.advance(5_000);
  };
  const placed = () => brokers.flatMap((b) => b.calls.filter((c) => c.method === 'submitLimitSell').map((c) => ({ at: c.at, ...(c.args as { qty: number; clientOrderId: string }) })));
  return { app, clock, brokers, rules, step, placed };
}

describe('runner: careful hard floor', () => {
  it('waits the rule-specific start delay before the first slice', async () => {
    const w = world(1);
    const delay = hardFloorStartDelayMs(w.rules[0]!, P);
    await w.step(169.9, 170.1);
    const crashAt = w.clock.now();
    for (let i = 0; i < 10; i++) await w.step(148, 148.2);
    const first = w.app.store.ordersForRule(w.rules[0]!).sort((a, b) => a.createdAt - b.createdAt)[0];
    expect(first).toBeDefined();
    expect(first!.createdAt - crashAt).toBeGreaterThanOrEqual(delay);
    expect(first!.createdAt - crashAt).toBeLessThan(delay + 5_000 + 1);
  });

  it('slices a thin book with pauses and never takes more than 20% of the bids', async () => {
    const w = world(1, { bidSize: 25 });
    await w.step(169.9, 170.1);
    for (let i = 0; i < 80; i++) await w.step(148, 148.2);
    const orders = w.app.store.ordersForRule(w.rules[0]!).sort((a, b) => a.createdAt - b.createdAt);
    expect(orders.every((o) => o.qty <= 5)).toBe(true);
    for (let i = 1; i < orders.length; i++) expect(orders[i]!.createdAt - orders[i - 1]!.updatedAt).toBeGreaterThanOrEqual(20_000);
    expect(w.app.store.getState(w.rules[0]!).soldQty).toBe(20);
  });
});

describe('R23 circuit breaker', () => {
  it('slows every ladder on a symbol when many of its rules trigger at once', async () => {
    const w = world(12, { bidSize: 100 });
    await w.step(169.9, 170.1);
    for (let i = 0; i < 12; i++) await w.step(148, 148.2);
    const audit = w.app.store.audit({});
    expect(audit.some((e) => e.kind === 'circuit_breaker')).toBe(true);
    // Slowed cap: 20% / 3 of 100 bid = 6 shares, not 20.
    expect(w.placed().length).toBeGreaterThan(0);
    expect(w.placed().every((o) => o.qty <= 6)).toBe(true);
    const report = await w.app.runner.maybeSendMorningReport(w.app.store.listAccountIds()[0]!, true);
    expect(report).toMatch(/triggered at once/);
  });

  it('stays off for a single rule', async () => {
    const w = world(1, { bidSize: 100 });
    await w.step(169.9, 170.1);
    for (let i = 0; i < 12; i++) await w.step(148, 148.2);
    expect(w.app.store.audit({}).some((e) => e.kind === 'circuit_breaker')).toBe(false);
    expect(w.placed()[0]!.qty).toBe(20);
  });
});

describe('R22 aggregate trigger bands', () => {
  it('publishes nothing under 500 active rules, then only symbol-level bands', () => {
    const store = new Store(':memory:');
    let n = 0;
    const add = (symbol: string, floor: number, qty: number | null) => {
      const acct = store.createAccount({ name: `x${n++}` }); // one protection per symbol per account
      const r = store.createRule(acct.id, { symbol, qty, softLine: floor + 20, hardFloor: floor, floorMin: floor - 3, sessions: ['overnight'], expiresInDays: 30, preset: null, sourceText: null });
      store.signMandate(acct.id, r.id, r.cardHash, 't');
    };
    for (let i = 0; i < 499; i++) add('NVDA', 140 + (i % 20) + 0.37, i % 2 ? 10 : null);
    expect(store.aggregateBands(500, 20)).toMatchObject({ available: false, activeRules: 499, symbols: [] });
    add('NVDA', 150.37, 10);
    for (let i = 0; i < 5; i++) add('TSLA', 300.11, 1); // too few to publish
    const bands = store.aggregateBands(500, 20);
    expect(bands.available).toBe(true);
    expect(bands.symbols.map((s) => s.symbol)).toEqual(['NVDA']);
    const nv = bands.symbols[0]!;
    expect(nv.rules).toBe(500);
    expect(nv.wholePositionRules).toBe(250);
    expect(nv.sharesProtected).toBe(2500);
    expect(Number.isInteger(nv.floorBand[0]) && Number.isInteger(nv.floorBand[1])).toBe(true);
    expect(nv.floorBand[0]).toBeGreaterThanOrEqual(140);
    expect(nv.floorBand[1]).toBeLessThanOrEqual(160);
  });
});

describe('honest morning report', () => {
  it('says when holding would have been better', async () => {
    const w = world(1);
    await w.step(169.9, 170.1);
    for (let i = 0; i < 10; i++) await w.step(148, 148.2);
    expect(w.app.store.getState(w.rules[0]!).soldQty).toBe(20);
    w.brokers[0]!.setQuote('NVDA', 158, 158.2);
    const report = await w.app.runner.maybeSendMorningReport(w.app.store.listAccountIds()[0]!, true);
    expect(report).toMatch(/Holding would be worth \$\d+\.\d{2} more right now/);
    expect(report).toMatch(/Overnight drops often partly reverse/);
    expect(report).toMatch(/Fell below your hard floor/);
  });
});
