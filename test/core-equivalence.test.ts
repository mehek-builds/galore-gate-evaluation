import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { limitDecision, limitDecisionSelected, type LimitFacts } from '../src/decision.js';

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

describe('rust limit decision matches the TypeScript core', () => {
  it('agrees on generated facts', async () => {
    await fc.assert(fc.asyncProperty(facts, async (sample: LimitFacts) => {
      const ts = limitDecision(sample);
      const previous = process.env['GALORE_DECISION_CORE'];
      process.env['GALORE_DECISION_CORE'] = 'rust';
      const rust = limitDecisionSelected(sample);
      if (previous === undefined) delete process.env['GALORE_DECISION_CORE'];
      else process.env['GALORE_DECISION_CORE'] = previous;
      expect(rust).toEqual(ts);
    }), { numRuns: 40 });
  });
});
