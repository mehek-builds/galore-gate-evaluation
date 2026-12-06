/**
 * Property tests for bug classes fixed before the public snapshot.
 *
 * Git history after ff14dd1 is docs and packaging only. Closed PRs #1-#4 do not
 * change gate decisions. The fixes live in the initial runtime, named by the
 * adversarial tests (V1-V9 oversell and hold, P1-P8 parser misreads, R71
 * owned-exit bounds, Greptile draft and loss fixes). Each property below is the
 * class, not one fixture.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS } from '../src/config.js';
import { evaluate } from '../src/engine.js';
import { checkOrder, type GuardContext } from '../src/guard.js';
import { limitFor, planSlice } from '../src/ladder.js';
import { adverseLossCents, quantityCap, wholeShareQty } from '../src/money.js';
import { parseProtection } from '../src/parser.js';
import type { Quote, Rule, RuleState } from '../src/types.js';

const params = { ...DEFAULT_PARAMS, quoteFreshnessMs: 10_000, newsHoldExtraMs: 60_000, holdWindowMs: 60_000, stockSpecificHoldMs: 120_000 };
const now = Date.parse('2026-12-07T18:00:00Z');

function rule(over: Partial<Rule> = {}): Rule {
  return {
    id: 'rule_p', accountId: 'acct', symbol: 'AAPL', qty: 20, softLine: 99, hardFloor: 90, floorMin: 80,
    sessions: ['regular', 'overnight'], createdAt: now - 1000, expiresAt: now + 86400_000, status: 'active',
    mandateId: 'mdt', preset: null, sourceText: null, cardHash: 'abc', broker: 'alpaca-paper', ...over,
  };
}
function state(over: Partial<RuleState> = {}): RuleState {
  return { ruleId: 'rule_p', softBreachSince: null, selling: null, sellingSince: null, soldQty: 0, orderSeq: 0, lastObservedAt: now, ...over };
}
function quote(bid: number, ask = bid + 0.02, t = now): Quote {
  return { symbol: 'AAPL', bid, ask, bidSize: 1000, askSize: 1000, t };
}

describe('fixed bug classes', () => {
  it('P1: an explicit share count is never rewritten to the whole position', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 80 }), fc.constantFrom('NVDA', 'AAPL'), (shares, symbol) => {
      const parsed = parseProtection(
        { text: `Protect ${shares} of my ${symbol} below $160, never sell under $150` },
        { positions: { [symbol]: 500 }, prices: { [symbol]: 170 } },
      );
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.draft.qty).toBe(shares);
    }), { numRuns: 40 });
  });

  it('P5: a percent floor is not parsed as that many dollars', () => {
    fc.assert(fc.property(fc.integer({ min: 5, max: 25 }), pct => {
      const price = 170;
      const parsed = parseProtection(
        { text: `Protect my 20 NVDA below $160, hard floor ${pct} percent` },
        { positions: { NVDA: 20 }, prices: { NVDA: price }, params: { ...DEFAULT_PARAMS, triggerJitterMaxPct: 0 } },
      );
      if (!parsed.ok) return;
      expect(parsed.draft.hardFloor).toBeGreaterThan(pct + 1);
      expect(parsed.draft.hardFloor).toBeLessThan(price);
    }), { numRuns: 20 });
  });

  it('V8: leaving the protected session clears an in-progress sale', () => {
    fc.assert(fc.property(fc.constantFrom('hard' as const, 'soft' as const, 'user' as const), trigger => {
      const out = evaluate({
        rule: rule({ sessions: ['overnight'] }), state: state({ selling: trigger, sellingSince: now - 1000 }),
        now, session: 'regular', quote: quote(50), indexQuotes: [], indexRefCloses: {}, params,
      });
      expect(out.decision.kind).toBe('off_session');
      expect(out.nextState.selling).toBeNull();
    }));
  });

  it('V9: an unobserved gap longer than quote freshness breaks a soft-line hold', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 30 }), minutes => {
      const gap = params.quoteFreshnessMs + minutes * 1000;
      const out = evaluate({
        rule: rule(), state: state({ softBreachSince: now - 60_000, lastObservedAt: now - gap }),
        now, session: 'regular', quote: quote(98), indexQuotes: [], indexRefCloses: {}, params,
      });
      expect(out.nextState.softBreachSince).not.toBe(now - 60_000);
      expect(out.decision.kind).not.toBe('sell');
    }), { numRuns: 20 });
  });

  it('a headline cannot delay or cancel a hard-floor sale', () => {
    fc.assert(fc.property(fc.double({ min: 1, max: 90, noNaN: true }), bid => {
      const out = evaluate({
        rule: rule({ hardFloor: 90, softLine: 99 }), state: state(), now, session: 'regular',
        quote: quote(bid, bid + 0.02), indexQuotes: [], indexRefCloses: {}, newsHold: true, params,
      });
      if (bid + 0.01 <= 90) expect(out.decision).toMatchObject({ kind: 'sell', trigger: 'hard' });
    }), { numRuns: 30 });
  });

  it('the engine is deterministic for a frozen input', () => {
    fc.assert(fc.property(fc.double({ min: 50, max: 150, noNaN: true }), fc.boolean(), (bid, news) => {
      const input = {
        rule: rule(), state: state({ softBreachSince: now - 10 * 60_000 }), now, session: 'regular' as const,
        quote: quote(bid), indexQuotes: [], indexRefCloses: {}, newsHold: news, params,
      };
      expect(evaluate(input)).toEqual(evaluate(input));
    }), { numRuns: 30 });
  });

  it('a slice limit is never priced below the signed floor', () => {
    fc.assert(fc.property(
      fc.double({ min: 1, max: 500, noNaN: true }),
      fc.double({ min: 1, max: 500, noNaN: true }),
      (bid, floor) => {
        const plan = limitFor(quote(bid, bid + 0.05), floor, params);
        expect(plan.limitPrice).toBeGreaterThanOrEqual(floor);
      },
    ), { numRuns: 50 });
  });

  it('a slice never sells more than the shares still held', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 500 }), fc.integer({ min: 1, max: 500 }), (protectedQty, remaining) => {
      const plan = planSlice({
        quote: quote(100, 100.01), floorMin: 90, protectedQty, remainingQty: remaining,
        fractionalAllowed: false, params,
      });
      if (plan.ok) expect(plan.qty).toBeLessThanOrEqual(remaining);
    }), { numRuns: 40 });
  });

  it('the order guard rejects a limit under the floor for any positive quantity', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 20 }), qty => {
      const violations = checkOrder(
        { symbol: 'AAPL', qty, limitPrice: 79, clientOrderId: 'ns-rule_p-1', extendedHours: true },
        {
          rule: rule(), mandate: undefined, position: { symbol: 'AAPL', qty: 20, qtyAvailable: 20, side: 'long', currentPrice: 100, avgEntryPrice: 100 },
          openOrdersForRule: [], soldQty: 0, session: 'overnight', weekendTradingEnabled: false, platformHalted: false, now,
        } satisfies GuardContext,
      );
      expect(violations.some(v => v.includes('floor minimum'))).toBe(true);
    }), { numRuns: 15 });
  });

  it('notional sizing never rounds up to a share the signed dollars cannot cover', () => {
    fc.assert(fc.property(fc.integer({ min: 100, max: 5_000 }), fc.integer({ min: 100, max: 5_000 }), (limitCents, notionalCents) => {
      const qty = wholeShareQty(notionalCents / 100, limitCents / 100);
      expect(qty * limitCents).toBeLessThanOrEqual(notionalCents);
      expect((qty + 1) * limitCents).toBeGreaterThan(notionalCents);
    }), { numRuns: 80 });
  });

  it('the quantity cap never exceeds the signed share, notional or risk budget', () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 100 }),
      fc.integer({ min: 100, max: 20_000 }),
      fc.integer({ min: 100, max: 20_000 }),
      fc.integer({ min: 200, max: 500 }),
      fc.integer({ min: 1, max: 100 }),
      (maxQty, orderCents, riskCents, limitCents, gapCents) => {
        const floorCents = limitCents - gapCents;
        const cap = quantityCap({
          maxQty, maxOrderUsd: orderCents / 100, maxRiskUsd: riskCents / 100,
          limitPrice: limitCents / 100, floorMin: floorCents / 100, costAllowanceUsd: 0,
        });
        expect(cap).toBeLessThanOrEqual(maxQty);
        expect(cap * limitCents).toBeLessThanOrEqual(orderCents);
        expect(cap * gapCents).toBeLessThanOrEqual(riskCents);
      },
    ), { numRuns: 60 });
  });

  it('cent loss is never below the whole-cent move, which float multiplication can miss', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 100_000 }), qty => {
      const floatLoss = (100.1 - 100.01) * qty;
      const exact = adverseLossCents(100.1, 100.01, qty);
      expect(exact).toBe(9n * BigInt(qty));
      expect(floatLoss).toBeLessThan(Number(exact) / 100);
    }), { numRuns: 40 });
  });
});
