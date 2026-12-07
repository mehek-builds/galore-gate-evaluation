import { expect, it } from 'vitest';
import { DEFAULT_PARAMS } from '../src/config.js';
import { evaluate } from '../src/engine.js';
import type { Quote, Rule, RuleState } from '../src/types.js';

const now = Date.parse('2026-12-07T18:00:00Z');

function rule(): Rule {
  return {
    id: 'rule_v', accountId: 'acct', symbol: 'AAPL', qty: 20, softLine: 99, hardFloor: 90, floorMin: 80,
    sessions: ['regular'], createdAt: now, expiresAt: now + 86_400_000, status: 'active',
    mandateId: 'mdt', preset: null, sourceText: null, cardHash: 'abc', broker: 'alpaca-paper',
  };
}

it('a headline does not stop a hard-floor sale', () => {
  const quote: Quote = { symbol: 'AAPL', bid: 89, ask: 89.02, bidSize: 100, askSize: 100, t: now };
  const state: RuleState = { ruleId: 'rule_v', softBreachSince: null, selling: null, sellingSince: null, soldQty: 0, orderSeq: 0, lastObservedAt: now };
  const out = evaluate({
    rule: rule(), state, now, session: 'regular', quote, indexQuotes: [], indexRefCloses: {},
    newsHold: true, params: DEFAULT_PARAMS,
  });
  expect(out.decision).toMatchObject({ kind: 'sell', trigger: 'hard' });
});

it('leaving the protected session clears a sale that had started', () => {
  const state: RuleState = { ruleId: 'rule_v', softBreachSince: now, selling: 'hard', sellingSince: now, soldQty: 0, orderSeq: 0 };
  const out = evaluate({
    rule: rule(), state, now, session: 'overnight', quote: undefined, indexQuotes: [], indexRefCloses: {},
    params: DEFAULT_PARAMS,
  });
  expect(out.decision.kind).toBe('off_session');
  expect(out.nextState.selling).toBeNull();
});
