import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { limitDecision, limitDecisionSelected, type LimitFacts } from '../src/decision.js';
import { referencePrice } from '../src/engine.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { rustJson } from '../src/wasm-core.js';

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
});
