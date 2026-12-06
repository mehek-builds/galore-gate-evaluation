import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { limitDecision, limitDecisionSelected, type LimitFacts } from '../src/decision.js';
import { evaluate, indexConfirms, referencePrice, type EngineInput } from '../src/engine.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { rustJson } from '../src/wasm-core.js';
import type { Quote, Rule, RuleState, Session } from '../src/types.js';

const facts = fc.record({
  qty: fc.integer({ min: 0, max: 100 }),
  cap: fc.integer({ min: 0, max: 100 }),
  resizeDown: fc.boolean(),
  minRetainedPct: fc.integer({ min: 1, max: 100 }),
  lossCents: fc.bigInt({ min: 0n, max: 1_000_000n }),
  reportedLossCents: fc.bigInt({ min: 0n, max: 1_000_000n }),
  lossCapCents: fc.bigInt({ min: 1n, max: 1_000_000n }),
  buyingCents: fc.bigInt({ min: 0n, max: 1_000_000n }),
  orderCostCents: fc.bigInt({ min: 0n, max: 1_000_000n }),
  exposureCents: fc.bigInt({ min: 0n, max: 1_000_000n }),
  addedExposureCents: fc.bigInt({ min: 0n, max: 1_000_000n }),
  exposureCapCents: fc.bigInt({ min: 1n, max: 1_000_000n }),
});

const room: Omit<LimitFacts, 'qty' | 'cap' | 'resizeDown' | 'minRetainedPct'> = {
  lossCents: 0n, reportedLossCents: 0n, lossCapCents: 1_000_000n,
  buyingCents: 1_000_000n, orderCostCents: 100n, exposureCents: 0n,
  addedExposureCents: 100n, exposureCapCents: 1_000_000n,
};

function both(sample: LimitFacts) {
  const ts = limitDecision(sample);
  const previous = process.env['GALORE_DECISION_CORE'];
  process.env['GALORE_DECISION_CORE'] = 'rust';
  const rust = limitDecisionSelected(sample);
  if (previous === undefined) delete process.env['GALORE_DECISION_CORE'];
  else process.env['GALORE_DECISION_CORE'] = previous;
  return { ts, rust };
}

describe('rust limit decision matches the TypeScript core', () => {
  it('agrees on the retained-percent boundaries', () => {
    const cases: Array<[number, number, number, string]> = [[100, 58, 58, 'ALLOW'], [100, 57, 58, 'HOLD'], [10, 2, 25, 'HOLD'], [10, 3, 25, 'ALLOW']];
    for (const [qty, cap, minRetainedPct, outcome] of cases) {
      const sample: LimitFacts = { ...room, qty, cap, resizeDown: true, minRetainedPct };
      const { ts, rust } = both(sample);
      expect(ts.outcome).toBe(outcome);
      expect(rust).toEqual(ts);
    }
  });

  it('the binary quote age matches referencePrice and records the observation time', () => {
    const stale = referencePrice({ symbol: 'AAPL', bid: 100, ask: 100.02, bidSize: 1, askSize: 1, t: 4999.6 }, 10_000, { ...DEFAULT_PARAMS, quoteFreshnessMs: 5_000 });
    expect('reason' in stale).toBe(true);
    const body = {
      active: true, has_mandate: true, now: 10_000, expires_at: 20_000, session: 'regular', sessions: ['regular'],
      weekend_tradable: false, hard_floor: 90, soft_line: 95, bid: 100, ask: 100.02, quote_t: 4999.6,
      quote_present: true, quote_symbol_matches: true, freshness_ms: 5_000, hold_window_ms: 300_000,
      stock_hold_ms: 300_000, news_hold: false, news_extra_ms: 0, index_confirms: false,
      soft_breach_since: null, selling: null, last_observed_defined: false, last_observed_at: null,
    };
    const staleRust = rustJson({ Evaluate: body }) as { Evaluate: { kind: string; last_observed_at: number | null } };
    expect(staleRust.Evaluate.kind).toBe('no_data');
    expect(staleRust.Evaluate.last_observed_at).toBeNull();
    const fresh = rustJson({ Evaluate: { ...body, quote_t: 9_000, bid: 80, ask: 80.02, hard_floor: 90 } }) as { Evaluate: { kind: string; last_observed_at: number | null } };
    expect(fresh.Evaluate.kind).toBe('sell');
    expect(fresh.Evaluate.last_observed_at).toBe(10_000);
  });

  it('agrees on generated facts', async () => {
    await fc.assert(fc.asyncProperty(facts, async (sample: LimitFacts) => {
      expect(both(sample).rust).toEqual(both(sample).ts);
    }), { numRuns: 40 });
  });

  it('agrees on every exact boundary, and both block what JSON cannot carry', () => {
    const at = (over: Partial<LimitFacts>): LimitFacts => ({ ...room, qty: 10, cap: 10, resizeDown: false, minRetainedPct: 25, ...over });
    const cases: Array<[Partial<LimitFacts>, string]> = [
      [{ lossCents: 900n, lossCapCents: 900n }, 'LOSS_LIMIT'],
      [{ lossCents: 899n, lossCapCents: 900n }, 'ALLOW'],
      [{ reportedLossCents: 900n, lossCapCents: 900n }, 'LOSS_LIMIT'],
      [{ buyingCents: 99n, orderCostCents: 100n }, 'BUYING_POWER'],
      [{ buyingCents: 100n, orderCostCents: 100n }, 'ALLOW'],
      [{ exposureCents: 900n, addedExposureCents: 100n, exposureCapCents: 1000n }, 'ALLOW'],
      [{ exposureCents: 901n, addedExposureCents: 100n, exposureCapCents: 1000n }, 'EXPOSURE_LIMIT'],
      [{ qty: 0 }, 'BELOW_WHOLE_SHARE_MINIMUM'],
      [{ qty: 11, cap: 10 }, 'SIZE_OR_RISK_LIMIT'],
      [{ qty: 1.5 }, 'INVALID_OR_UNSUPPORTED_ORDER'],
      [{ cap: Number.NaN }, 'INVALID_OR_UNSUPPORTED_ORDER'],
      [{ exposureCents: BigInt(Number.MAX_SAFE_INTEGER) + 1n }, 'INVALID_OR_UNSUPPORTED_ORDER'],
      [{ exposureCents: BigInt(Number.MAX_SAFE_INTEGER), addedExposureCents: 1n, exposureCapCents: BigInt(Number.MAX_SAFE_INTEGER) }, 'EXPOSURE_LIMIT'],
    ];
    for (const [over, reason] of cases) {
      const { ts, rust } = both(at(over));
      expect(ts.reason, JSON.stringify(over, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v))).toBe(reason);
      expect(rust).toEqual(ts);
    }
  });

  it('agrees with the TypeScript engine on generated evaluations', async () => {
    const sessions: Session[] = ['regular', 'pre_market', 'after_hours', 'overnight', 'weekend'];
    const params = { ...DEFAULT_PARAMS, quoteFreshnessMs: 5_000, holdWindowMs: 60_000, stockSpecificHoldMs: 120_000, newsHoldExtraMs: 30_000 };
    // Mostly on the path that reaches a price decision; the early exits are cheap to hit anyway.
    const usually = fc.oneof({ arbitrary: fc.constant(true), weight: 9 }, { arbitrary: fc.constant(false), weight: 1 });
    const sample = fc.record({
      active: usually, mandate: usually, now: fc.integer({ min: 1_000_000, max: 2_000_000 }), expiresIn: fc.oneof({ arbitrary: fc.integer({ min: 1, max: 1_000_000 }), weight: 9 }, { arbitrary: fc.integer({ min: -10, max: 0 }), weight: 1 }),
      session: fc.constantFrom<Session>('regular', 'regular', 'regular', ...sessions), ruleSessions: fc.oneof({ arbitrary: fc.constant(sessions), weight: 4 }, { arbitrary: fc.subarray(sessions, { minLength: 1 }), weight: 1 }), weekend: fc.boolean(),
      hard: fc.double({ min: 50, max: 100, noNaN: true }), softGap: fc.double({ min: 0, max: 5, noNaN: true }),
      bid: fc.oneof({ arbitrary: fc.double({ min: -2, max: 8, noNaN: true }), weight: 9 }, { arbitrary: fc.double({ min: -101, max: 100, noNaN: true }), weight: 1 }), spread: fc.double({ min: -1, max: 2, noNaN: true }),
      age: fc.oneof({ arbitrary: fc.integer({ min: -4_000, max: 4_000 }), weight: 6 }, { arbitrary: fc.double({ min: -7_000, max: 7_000, noNaN: true }), weight: 2 }, { arbitrary: fc.constantFrom(5_000, -5_000, 5_000.4, 4_999.6), weight: 1 }),
      quote: usually, sameSymbol: usually, news: fc.boolean(),
      soft: fc.option(fc.integer({ min: 0, max: 400_000 }), { nil: null }), selling: fc.constantFrom(null, 'hard' as const, 'soft' as const),
      observed: fc.constantFrom('undefined', 'null', 'value'), observedAgo: fc.integer({ min: -2_000, max: 12_000 }),
      index: fc.option(fc.double({ min: 90, max: 110, noNaN: true }), { nil: null }),
    });
    await fc.assert(fc.asyncProperty(sample, async c => {
      const bid = c.hard + c.bid;
      const quote: Quote | undefined = c.quote ? { symbol: c.sameSymbol ? 'AAPL' : 'MSFT', bid, ask: c.spread < 0 ? 0 : bid + c.spread, bidSize: 1, askSize: 1, t: c.now - c.age } : undefined;
      const rule = { id: 'r', accountId: 'a', symbol: 'AAPL', qty: null, softLine: c.hard + c.softGap, hardFloor: c.hard, floorMin: c.hard - 1, sessions: c.ruleSessions,
        createdAt: 0, expiresAt: c.now + c.expiresIn, status: c.active ? 'active' : 'paused', mandateId: c.mandate ? 'm' : null, preset: null, sourceText: null, cardHash: 'h', broker: 'alpaca-paper' } as unknown as Rule;
      const state: RuleState = { ruleId: 'r', softBreachSince: c.soft === null ? null : c.now - c.soft, selling: c.selling, sellingSince: null, soldQty: 0, orderSeq: 0,
        ...(c.observed === 'undefined' ? {} : { lastObservedAt: c.observed === 'null' ? null : c.now - c.observedAgo }) };
      const indexQuotes: Quote[] = c.index === null ? [] : [{ symbol: 'QQQ', bid: c.index, ask: c.index + 0.01, bidSize: 1, askSize: 1, t: c.now }];
      const input: EngineInput = { rule, state, now: c.now, session: c.session, quote, indexQuotes, indexRefCloses: { QQQ: 100 }, newsHold: c.news, params: { ...params, weekendTradingEnabled: c.weekend } };
      const ts = evaluate(input);
      const rust = rustJson({ Evaluate: {
        active: c.active, has_mandate: c.mandate, now: c.now, expires_at: rule.expiresAt, session: c.session, sessions: c.ruleSessions, weekend_tradable: c.weekend,
        hard_floor: rule.hardFloor, soft_line: rule.softLine, bid: quote?.bid ?? 0, ask: quote?.ask ?? 0, quote_t: quote?.t ?? 0, quote_present: quote !== undefined,
        quote_symbol_matches: quote?.symbol === 'AAPL', freshness_ms: params.quoteFreshnessMs, hold_window_ms: params.holdWindowMs, stock_hold_ms: params.stockSpecificHoldMs,
        news_hold: c.news, news_extra_ms: params.newsHoldExtraMs, index_confirms: indexConfirms(input) !== null, soft_breach_since: state.softBreachSince, selling: state.selling,
        last_observed_defined: state.lastObservedAt !== undefined, last_observed_at: state.lastObservedAt ?? null,
      } }) as { Evaluate: { kind: string; trigger: string | null; soft_breach_since: number | null; selling: string | null; last_observed_at: number | null } };
      const r = rust.Evaluate;
      expect(r.kind).toBe(ts.decision.kind);
      expect(r.trigger ?? null).toBe('trigger' in ts.decision ? ts.decision.trigger : null);
      expect(r.soft_breach_since).toBe(ts.nextState.softBreachSince);
      expect(r.selling).toBe(ts.nextState.selling);
      // Rust reports a new observation time, or null for none; TypeScript keeps the previous value then.
      expect(r.last_observed_at ?? state.lastObservedAt).toBe(ts.nextState.lastObservedAt);
    }), { numRuns: 600 });
  });

  it('a slow, crashed or garbled core fails closed in the shape that was asked for', () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-'));
    // Each fake core reads its stdin first, as the real one does, so the parent's write never meets a closed pipe (EPIPE).
    const script = (name: string, body: string) => { const file = join(dir, name); writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); return file; };
    const slow = script('slow', 'cat >/dev/null; sleep 5; echo \'{"Limits":{"outcome":"ALLOW","reason":"ALLOW","qty":9}}\'');
    const started = Date.now();
    expect(rustJson({ Limits: {} }, { bin: slow, timeoutMs: 100 })).toEqual({ Limits: { outcome: 'HOLD', reason: 'DECISION_CORE_UNAVAILABLE', qty: 0 } });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(rustJson({ Evaluate: {} }, { bin: slow, timeoutMs: 100 })).toEqual({ Evaluate: { kind: 'no_data', trigger: null, soft_breach_since: null, selling: null, last_observed_at: null } });
    expect(rustJson({ Limits: {} }, { bin: script('crash', 'cat >/dev/null; exit 3') })).toEqual({ Limits: { outcome: 'HOLD', reason: 'DECISION_CORE_UNAVAILABLE', qty: 0 } });
    expect(rustJson({ Limits: {} }, { bin: script('garbled', 'cat >/dev/null; echo not-json') })).toEqual({ Limits: { outcome: 'HOLD', reason: 'DECISION_CORE_UNAVAILABLE', qty: 0 } });
    expect(rustJson({ Limits: {} }, { bin: join(dir, 'missing') })).toEqual({ Limits: { outcome: 'HOLD', reason: 'DECISION_CORE_UNAVAILABLE', qty: 0 } });
    const previous = process.env['GALORE_DECISION_CORE'];
    const previousBin = process.env['GALORE_GATE_CORE_BIN'];
    process.env['GALORE_DECISION_CORE'] = 'rust';
    process.env['GALORE_GATE_CORE_BIN'] = script('allow', 'cat >/dev/null; echo \'{"Limits":{"outcome":"ALLOW","reason":"ALLOW","qty":5}}\'');
    try {
      expect(limitDecisionSelected({ ...room, qty: 5, cap: 5, resizeDown: false, minRetainedPct: 25 }).outcome).toBe('ALLOW');
    } finally {
      if (previous === undefined) delete process.env['GALORE_DECISION_CORE']; else process.env['GALORE_DECISION_CORE'] = previous;
      if (previousBin === undefined) delete process.env['GALORE_GATE_CORE_BIN']; else process.env['GALORE_GATE_CORE_BIN'] = previousBin;
    }
  });
});
