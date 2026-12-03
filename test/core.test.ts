import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS } from '../src/config.js';
import { evaluate, indexConfirms, referencePrice } from '../src/engine.js';
import { checkOrder, type GuardContext } from '../src/guard.js';
import { planSlice } from '../src/ladder.js';
import { parseProtection } from '../src/parser.js';
import { canonicalJson, sha256 } from '../src/crypto.js';
import { ruleCard } from '../src/store.js';
import { isValidTick, roundDownToTick, roundUpToTick } from '../src/price.js';
import { etParts, isTradable, regularCloseBefore, sessionAt } from '../src/sessions.js';
import type { Quote, Rule, RuleState } from '../src/types.js';

const P = DEFAULT_PARAMS;
const NOJ = { ...DEFAULT_PARAMS, triggerJitterMaxPct: 0 };
const et = (iso: string) => Date.parse(iso); // pass explicit offsets

describe('sessions', () => {
  it.each([
    ['2026-12-06T19:59:00-05:00', 'weekend'], // Sunday before 8pm
    ['2026-12-06T20:00:00-05:00', 'overnight'], // first 23/5 session opens
    ['2026-12-07T03:59:00-05:00', 'overnight'],
    ['2026-12-07T04:00:00-05:00', 'pre_market'],
    ['2026-12-07T09:29:00-05:00', 'pre_market'],
    ['2026-12-07T09:30:00-05:00', 'regular'],
    ['2026-12-07T15:59:00-05:00', 'regular'],
    ['2026-12-07T16:00:00-05:00', 'after_hours'],
    ['2026-12-07T19:59:00-05:00', 'after_hours'],
    ['2026-12-07T20:00:00-05:00', 'overnight'],
    ['2026-12-11T03:00:00-05:00', 'overnight'], // Friday early morning
    ['2026-12-11T20:00:00-05:00', 'weekend'], // Friday night
    ['2026-12-12T12:00:00-05:00', 'weekend'], // Saturday
    ['2026-12-13T02:00:00-05:00', 'weekend'], // Sunday early
    ['2026-12-25T10:00:00-05:00', 'closed'], // Christmas
    ['2026-12-24T21:00:00-05:00', 'closed'], // overnight into Christmas
    ['2027-01-17T21:00:00-05:00', 'closed'], // Sunday night into MLK day
    ['2026-07-06T21:00:00-04:00', 'overnight'], // summer time (EDT)
    ['2026-07-07T03:00:00-04:00', 'overnight'],
  ])('%s is %s', (iso, s) => expect(sessionAt(et(iso))).toBe(s));

  it('handles the DST switch (Nov 1, 2026)', () => {
    expect(sessionAt(Date.parse('2026-11-02T01:30:00Z'))).toBe('overnight'); // Sun 8:30pm EST
    expect(etParts(Date.parse('2026-11-02T01:30:00Z')).minuteOfDay).toBe(20 * 60 + 30);
  });

  it('weekend is only tradable when enabled', () => {
    expect(isTradable('weekend', false)).toBe(false);
    expect(isTradable('weekend', true)).toBe(true);
    expect(isTradable('regular', true)).toBe(false);
    expect(isTradable('closed', true)).toBe(false);
  });

  it('finds the last regular close', () => {
    expect(regularCloseBefore(et('2026-12-07T02:00:00-05:00'))).toBe('2026-12-04'); // Mon early -> Fri
    expect(regularCloseBefore(et('2026-12-07T17:00:00-05:00'))).toBe('2026-12-07');
    expect(regularCloseBefore(et('2026-12-07T10:00:00-05:00'))).toBe('2026-12-04');
    expect(regularCloseBefore(et('2026-12-28T03:00:00-05:00'))).toBe('2026-12-24'); // skips Christmas + weekend
  });
});

describe('price ticks', () => {
  it('rounds to Alpaca increments', () => {
    expect(roundDownToTick(157.5799)).toBe(157.57);
    expect(roundUpToTick(147.001)).toBe(147.01);
    expect(roundUpToTick(147)).toBe(147);
    expect(roundDownToTick(0.123456)).toBe(0.1234);
    expect(roundUpToTick(0.99999)).toBe(1);
    expect(isValidTick(1.005)).toBe(false);
    expect(isValidTick(0.0051)).toBe(true);
    expect(isValidTick(0)).toBe(false);
    expect(isValidTick(NaN)).toBe(false);
  });
});

describe('parser', () => {
  // Exact-level parsing is checked with jitter off; jitter has its own tests.
  const ctx = { positions: { NVDA: 20, AAPL: 10 }, prices: { NVDA: 170, AAPL: 200 }, params: NOJ };

  it('parses the PRD example exactly', () => {
    const r = parseProtection({ text: 'Protect my 20 NVDA below $160, never sell under $150' }, ctx);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.draft).toMatchObject({ symbol: 'NVDA', qty: 20, softLine: 160, hardFloor: 150, floorMin: 147, expiresInDays: 30 });
    expect(r.draft.sessions).toEqual(['overnight', 'pre_market', 'after_hours', 'weekend']);
  });

  it('supports presets relative to the current price', () => {
    const r = parseProtection({ text: 'protect my nvda, balanced' }, ctx);
    expect(r.ok && r.draft).toMatchObject({ softLine: 156.4, hardFloor: 144.5, qty: null, preset: 'balanced' });
  });

  it('supports percentages, floor minimum, sessions and expiry', () => {
    const r = parseProtection({ text: 'protect 5 AAPL if it drops 5%, hard floor 180, lowest $178, overnight only, for 2 weeks' }, ctx);
    expect(r.ok && r.draft).toMatchObject({ symbol: 'AAPL', qty: 5, softLine: 190, hardFloor: 180, floorMin: 178, sessions: ['overnight'], expiresInDays: 14 });
  });

  it('does not read "15%" as a $1 price', () => {
    const r = parseProtection({ text: 'protect NVDA below 15%, floor 20%' }, ctx);
    expect(r.ok && r.draft).toMatchObject({ softLine: 144.5, hardFloor: 136 });
  });

  it('handles thousands separators and the comma after a price', () => {
    const r = parseProtection({ text: 'protect NVDA below $1,600, never sell under $1,500' }, { positions: { NVDA: 1 }, prices: { NVDA: 1700 }, params: NOJ });
    expect(r.ok && r.draft).toMatchObject({ softLine: 1600, hardFloor: 1500 });
  });

  it('never guesses a missing hard floor', () => {
    const r = parseProtection({ text: 'protect my NVDA below 160' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/hard floor/);
  });

  it.each([
    [{ text: 'protect TSLA below 160, never under 150' }, /do not hold/],
    [{ text: 'protect 30 NVDA below 160, never under 150' }, /hold 20/],
    [{ text: 'protect NVDA below 150, never under 160' }, /must be below the soft line/],
    [{ text: 'protect NVDA below 175, never under 150' }, /would sell at once/],
    [{ text: 'protect NVDA and AAPL below 160, never under 150' }, /more than one/],
    [{ text: 'protect NVDA below 160, never under 150, lowest 155' }, /cannot be above the hard floor/],
    [{ text: 'protect NVDA below 160, never under 150, for 120 days' }, /Expiry/],
    [{ text: '' }, /symbol or a sentence/],
    [{ symbol: 'NVDA', softLine: 160, hardFloor: 150, sessions: [] }, /at least one session/],
    [{ text: 'x'.repeat(1001) }, /too long/],
    [{ symbol: 'NV$A', softLine: 1, hardFloor: 0.5 }, /not a valid/],
  ])('rejects %j', (input, msg) => {
    const r = parseProtection(input as never, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(' ')).toMatch(msg);
  });

  it('conflicting structured fields require clarification', () => {
    const r = parseProtection({ text: 'protect NVDA below 160, never under 150', hardFloor: 140 }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join()).toMatch(/conflict/);
  });

  it('rounds the floor minimum up so the ladder never goes below the user number', () => {
    const r = parseProtection({ symbol: 'NVDA', softLine: 160, hardFloor: 150.55 }, ctx);
    expect(r.ok && r.draft.floorMin).toBe(147.54); // 150.55 * 0.98 = 147.539 -> 147.54
  });
});

function mkRule(over: Partial<Rule> = {}): Rule {
  return {
    id: 'rule_x', accountId: 'acct', symbol: 'NVDA', qty: 20, softLine: 160, hardFloor: 150, floorMin: 147,
    sessions: ['overnight', 'pre_market', 'after_hours', 'weekend'], createdAt: 0, expiresAt: Date.parse('2027-01-01T00:00:00Z'),
    status: 'active', mandateId: 'mdt', preset: null, sourceText: null, cardHash: 'h', ...over,
  };
}
const state0 = (): RuleState => ({ ruleId: 'rule_x', softBreachSince: null, selling: null, soldQty: 0, orderSeq: 0 });
const NOW = Date.parse('2026-12-07T06:00:00Z'); // 1am ET Monday, overnight
const q = (bid: number, ask: number, t = NOW, symbol = 'NVDA', bidSize = 100): Quote => ({ symbol, bid, ask, bidSize, askSize: 100, t });
const input = (over: Partial<Parameters<typeof evaluate>[0]> = {}) => ({
  rule: mkRule(), state: state0(), now: NOW, session: sessionAt(NOW), quote: q(169.9, 170.1), indexQuotes: [] as Quote[], indexRefCloses: {}, params: P, ...over,
});

describe('engine', () => {
  it('watches above the soft line', () => {
    expect(evaluate(input()).decision.kind).toBe('watch');
  });

  it('sells at once at or below the hard floor', () => {
    const r = evaluate(input({ quote: q(149.9, 150.1) }));
    expect(r.decision).toMatchObject({ kind: 'sell', trigger: 'hard' });
    expect(r.nextState.selling).toBe('hard');
  });

  it('does not sell on a soft breach inside the hold window', () => {
    const r = evaluate(input({ quote: q(158, 158.2) }));
    expect(r.decision.kind).toBe('watch');
    expect(r.nextState.softBreachSince).toBe(NOW);
  });

  it('sells a held soft breach when the index confirms', () => {
    const st = { ...state0(), softBreachSince: NOW - 5 * 60_000 };
    const idx = [q(495.9, 496.1, NOW, 'QQQ')]; // -0.8%
    const r = evaluate(input({ state: st, quote: q(158, 158.2), indexQuotes: idx, indexRefCloses: { QQQ: 500 } }));
    expect(r.decision).toMatchObject({ kind: 'sell', trigger: 'soft' });
  });

  it('waits for confirmation when the index is flat', () => {
    const st = { ...state0(), softBreachSince: NOW - 10 * 60_000 };
    const r = evaluate(input({ state: st, quote: q(158, 158.2), indexQuotes: [q(499.9, 500.1, NOW, 'QQQ')], indexRefCloses: { QQQ: 500 } }));
    expect(r.decision.kind).toBe('watch');
  });

  it('confirms on a 15-minute hold; a headline never confirms (R5 confirm-only)', () => {
    const st5 = { ...state0(), softBreachSince: NOW - 5 * 60_000 };
    expect(evaluate(input({ state: st5, quote: q(158, 158.2) })).decision.kind).toBe('watch');
    const st15 = { ...state0(), softBreachSince: NOW - 15 * 60_000 };
    const r = evaluate(input({ state: st15, quote: q(158, 158.2) }));
    expect(r.decision.kind).toBe('sell');
    expect(r.nextState.sellingSince).toBe(NOW);
  });

  it('a headline that says wait delays a soft sale, even past an index confirmation, but never the hard floor', () => {
    const idx = { indexQuotes: [q(495.9, 496.1, NOW, 'QQQ')], indexRefCloses: { QQQ: 500 } };
    const st6 = { ...state0(), softBreachSince: NOW - 6 * 60_000 };
    expect(evaluate(input({ state: st6, quote: q(158, 158.2), ...idx })).decision.kind).toBe('sell');
    expect(evaluate(input({ state: st6, quote: q(158, 158.2), ...idx, newsHold: true })).decision).toMatchObject({ kind: 'watch', note: expect.stringMatching(/headline/) });
    const st20 = { ...state0(), softBreachSince: NOW - 20 * 60_000 };
    expect(evaluate(input({ state: st20, quote: q(158, 158.2), newsHold: true })).decision.kind).toBe('watch');
    const st30 = { ...state0(), softBreachSince: NOW - 30 * 60_000 };
    expect(evaluate(input({ state: st30, quote: q(158, 158.2), newsHold: true })).decision).toMatchObject({ kind: 'sell', reason: expect.stringMatching(/despite a headline/) });
    expect(evaluate(input({ quote: q(149, 149.2), newsHold: true })).decision).toMatchObject({ kind: 'sell', trigger: 'hard' });
  });

  it('resets the breach timer on recovery and on a data gap', () => {
    const st = { ...state0(), softBreachSince: NOW - 60_000 };
    expect(evaluate(input({ state: st, quote: q(165, 165.2) })).nextState.softBreachSince).toBeNull();
    expect(evaluate(input({ state: st, quote: undefined })).nextState.softBreachSince).toBeNull();
  });

  it('ends a sale in progress when protected hours end', () => {
    const r = evaluate(input({ state: { ...state0(), selling: 'soft' }, session: 'regular', now: Date.parse('2026-12-07T15:00:00Z') }));
    expect(r.decision.kind).toBe('off_session');
    expect(r.nextState.selling).toBeNull();
  });

  it.each([
    ['stale', q(140, 141, NOW - 11_000)],
    ['future', q(140, 141, NOW + 60_000)],
    ['no bid', q(0, 141)],
    ['crossed', q(141, 140)],
    ['missing', undefined],
  ])('never acts on a %s quote, even below the floor', (_n, quote) => {
    expect(evaluate(input({ quote })).decision.kind).toBe('no_data');
  });

  it('uses the bid when there is no ask', () => {
    expect(referencePrice(q(149, 0), NOW, P)).toEqual({ ref: 149 });
    expect(evaluate(input({ quote: q(149, 0) })).decision.kind).toBe('sell');
  });

  it('ignores stale index quotes for confirmation', () => {
    expect(indexConfirms({ indexQuotes: [q(480, 480.2, NOW - 60_000, 'SPY')], indexRefCloses: { SPY: 500 }, now: NOW, params: P })).toBeNull();
    expect(indexConfirms({ indexQuotes: [q(480, 480.2, NOW, 'SPY')], indexRefCloses: {}, now: NOW, params: P })).toBeNull();
  });

  it('is inactive unless active and signed, and expires', () => {
    expect(evaluate(input({ rule: mkRule({ status: 'pending' }) })).decision.kind).toBe('inactive');
    expect(evaluate(input({ rule: mkRule({ mandateId: null }) })).decision.kind).toBe('inactive');
    expect(evaluate(input({ rule: mkRule({ expiresAt: NOW }) })).decision.kind).toBe('expire');
  });

  it('does nothing in regular hours, unselected sessions, closed days, or weekends while disabled', () => {
    const reg = Date.parse('2026-12-07T15:00:00Z');
    expect(evaluate(input({ now: reg, session: 'regular', quote: q(100, 100.1, reg) })).decision.kind).toBe('off_session');
    expect(evaluate(input({ rule: mkRule({ sessions: ['pre_market'] }), quote: q(100, 100.1) })).decision.kind).toBe('off_session');
    expect(evaluate(input({ session: 'closed', quote: q(100, 100.1) })).decision.kind).toBe('off_session');
    expect(evaluate(input({ session: 'weekend', quote: q(100, 100.1) })).decision.kind).toBe('off_session');
    expect(evaluate(input({ session: 'weekend', quote: q(100, 100.1), params: { ...P, weekendTradingEnabled: true } })).decision.kind).toBe('sell');
  });

  it('keeps selling once started even if price recovers', () => {
    expect(evaluate(input({ state: { ...state0(), selling: 'soft' }, quote: q(169, 169.2) })).decision.kind).toBe('continue_selling');
  });
});

describe('sell ladder', () => {
  const base = { floorMin: 147, protectedQty: 20, remainingQty: 20, fractionalAllowed: false, params: P };
  it('prices at bid minus 0.2%, full size in a tight market', () => {
    expect(planSlice({ ...base, quote: q(158, 158.2, NOW, 'NVDA', 1000) })).toEqual({ ok: true, qty: 20, limitPrice: 157.68, thin: false, atFloorMin: false, capped: false });
  });
  it('never prices below the floor minimum', () => {
    expect(planSlice({ ...base, quote: q(140, 140.2) })).toMatchObject({ ok: true, limitPrice: 147, atFloorMin: true });
    expect(planSlice({ ...base, quote: q(147.1, 147.2) })).toMatchObject({ limitPrice: 147, atFloorMin: true }); // 147.1*0.998 = 146.81
  });
  it('slices 25% when the spread is wider than 1%', () => {
    expect(planSlice({ ...base, quote: q(150, 152) })).toMatchObject({ qty: 5, thin: true });
    expect(planSlice({ ...base, remainingQty: 3, quote: q(150, 152) })).toMatchObject({ qty: 3 });
    expect(planSlice({ ...base, quote: q(150, 0) })).toMatchObject({ thin: true });
  });
  it('handles fractional remainders', () => {
    expect(planSlice({ ...base, remainingQty: 0.5, quote: q(150, 150.1) })).toMatchObject({ ok: false });
    expect(planSlice({ ...base, remainingQty: 2.5, quote: q(150, 150.1) })).toMatchObject({ ok: true, qty: 2 });
    expect(planSlice({ ...base, remainingQty: 2.5, fractionalAllowed: true, quote: q(150, 150.1) })).toMatchObject({ ok: true, qty: 2.5 });
    expect(planSlice({ ...base, remainingQty: 0, quote: q(150, 150.1) })).toMatchObject({ ok: false });
  });
  it('rounds sub-dollar prices to 4 decimals', () => {
    expect(planSlice({ ...base, floorMin: 0.5, quote: q(0.8123, 0.8125) })).toMatchObject({ limitPrice: 0.8106 });
  });
});

describe('order guard', () => {
  const rule = mkRule({ id: 'r1', cardHash: 'abc' });
  const cardJson = canonicalJson(ruleCard(rule));
  rule.cardHash = sha256(cardJson);
  const good: GuardContext = {
    rule, mandate: { id: 'mdt', ruleId: 'r1', cardHash: rule.cardHash, cardJson },
    position: { symbol: 'NVDA', qty: 20, qtyAvailable: 20, side: 'long', currentPrice: 150, avgEntryPrice: 100 },
    openOrdersForRule: [], soldQty: 0, session: 'overnight', weekendTradingEnabled: false, platformHalted: false, now: NOW,
  };
  const order = { symbol: 'NVDA', qty: 20, limitPrice: 147, clientOrderId: 'ns-r1-1', extendedHours: true };

  it('passes a valid order', () => expect(checkOrder(order, good)).toEqual([]));
  it.each<[string, Partial<typeof order>, Partial<GuardContext>, RegExp]>([
    ['below floor min', { limitPrice: 146.99 }, {}, /below the floor minimum/],
    ['sub-penny', { limitPrice: 147.001 }, {}, /invalid limit/],
    ['more than protected', { qty: 21 }, { position: { ...good.position!, qty: 30, qtyAvailable: 30 } }, /protected shares/],
    ['more than available', { qty: 20 }, { position: { ...good.position!, qtyAvailable: 10 } }, /available/],
    ['after partial sales', { qty: 20 }, { soldQty: 5 }, /protected shares left \(15\)/],
    ['wrong symbol', { symbol: 'AAPL' }, {}, /not the protected symbol/],
    ['unlinked id', { clientOrderId: 'ns-other-1' }, {}, /not linked/],
    ['no ext hours', { extendedHours: false }, {}, /extended-hours/],
    ['zero qty', { qty: 0 }, {}, /invalid quantity/],
    ['NaN price', { limitPrice: NaN }, {}, /invalid limit/],
    ['no mandate', {}, { mandate: undefined }, /no signed mandate/],
    ['tampered card', {}, { mandate: { id: 'mdt', ruleId: 'r1', cardHash: 'zzz', cardJson } }, /different rule card/],
    ['killed', {}, { rule: { ...rule, status: 'killed' } }, /rule is killed/],
    ['expired', {}, { now: rule.expiresAt }, /expired/],
    ['halt', {}, { platformHalted: true }, /kill switch/],
    ['regular hours', {}, { session: 'regular' }, /not tradable/],
    ['session not chosen', {}, { rule: { ...rule, sessions: ['pre_market'] } }, /not active in the overnight/],
    ['second order', {}, { openOrdersForRule: [{ id: 'x', clientOrderId: 'ns-r1-0', symbol: 'NVDA', side: 'sell', qty: 1, filledQty: 0, filledAvgPrice: null, limitPrice: 150, status: 'open', rawStatus: 'new', submittedAt: 0 }] }, /already has an open order/],
    ['no position', {}, { position: undefined }, /no long/],
    ['short position', {}, { position: { ...good.position!, side: 'short' } }, /no long/],
  ])('blocks: %s', (_n, o, c, msg) => {
    expect(checkOrder({ ...order, ...o }, { ...good, ...c }).join('; ')).toMatch(msg);
  });
});
