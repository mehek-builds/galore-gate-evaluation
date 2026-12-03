import type { EngineParams } from './config.js';
import { pctChange } from './price.js';
import { isProtectable, isTradable } from './sessions.js';
import type { Quote, Rule, RuleState, SellTrigger, Session } from './types.js';

export interface EngineInput {
  rule: Rule;
  state: RuleState;
  now: number;
  session: Session;
  quote: Quote | undefined;
  /** Latest QQQ/SPY quotes. */
  indexQuotes: Quote[];
  /** Regular-session close per index symbol. */
  indexRefCloses: Record<string, number>;
  /**
   * A headline check (R13) says to wait, for example a reversing headline. Confirm-only (R5): it can
   * delay a soft-line sale, never trigger or speed one up, and it never touches the hard floor.
   */
  newsHold?: boolean;
  params: EngineParams;
}

export type Decision =
  | { kind: 'inactive'; reason: string }
  | { kind: 'expire' }
  | { kind: 'off_session'; session: Session; reason: string }
  | { kind: 'no_data'; reason: string }
  | { kind: 'watch'; ref: number; note: string }
  | { kind: 'sell'; trigger: SellTrigger; ref: number; reason: string }
  | { kind: 'continue_selling'; trigger: SellTrigger };

export interface EngineOutput {
  decision: Decision;
  nextState: RuleState;
}

/** Usable quote check. Returns the reference price (mid, or bid when there is no ask) or why not. */
export function referencePrice(quote: Quote | undefined, now: number, params: EngineParams): { ref: number } | { reason: string } {
  if (!quote) return { reason: 'no quote' };
  if (!Number.isFinite(quote.t)) return { reason: 'quote has no timestamp' };
  if (!Number.isFinite(quote.bid) || !Number.isFinite(quote.ask) || quote.ask < 0) return { reason: 'invalid quote prices' };
  const age = now - quote.t;
  if (age > params.quoteFreshnessMs) return { reason: `quote is stale (${Math.round(age / 1000)}s old)` };
  if (age < -params.quoteFreshnessMs) return { reason: 'quote timestamp is in the future' };
  if (!(quote.bid > 0)) return { reason: 'no bid' };
  if (quote.ask > 0 && quote.ask < quote.bid) return { reason: 'crossed quote (ask below bid)' };
  const ref = quote.ask > 0 ? quote.bid / 2 + quote.ask / 2 : quote.bid;
  return { ref };
}

/** A broad move: any index fresh and down at least indexDropPct since its regular close. */
export function indexConfirms(input: Pick<EngineInput, 'indexQuotes' | 'indexRefCloses' | 'now' | 'params'>): string | null {
  for (const q of input.indexQuotes) {
    const close = input.indexRefCloses[q.symbol];
    if (!close || close <= 0) continue;
    const r = referencePrice(q, input.now, input.params);
    if (!('ref' in r)) continue;
    const move = pctChange(close, r.ref);
    if (move <= -input.params.indexDropPct) return `${q.symbol} ${move.toFixed(2)}% since the regular close`;
  }
  return null;
}

/**
 * The overnight decision. Pure: same input, same output.
 * - Below the hard floor: start a careful sale, no confirmation (the ladder adds the start delay,
 *   participation cap and slice pauses).
 * - Below the soft line: sell only after it holds for the hold window AND an index move or a
 *   longer stock-specific hold confirms it. A headline can only make it wait longer.
 * - Otherwise keep watching; the floor stays live.
 * Once a sale starts it continues for the rest of the protected session; leaving protected hours ends it.
 */
export function evaluate(input: EngineInput): EngineOutput {
  const { rule, now, session, params } = input;
  const state: RuleState = { ...input.state };

  if (rule.status !== 'active' || !rule.mandateId) {
    return { decision: { kind: 'inactive', reason: `rule is ${rule.status}` }, nextState: state };
  }
  if (now >= rule.expiresAt) return { decision: { kind: 'expire' }, nextState: state };

  if (!rule.sessions.some(s => s === session)) {
    // Leaving protected hours ends any sale in progress: the next session starts from a fresh decision.
    state.softBreachSince = null;
    state.selling = null;
    state.sellingSince = null;
    return { decision: { kind: 'off_session', session, reason: `rule not active in ${session} session` }, nextState: state };
  }
  if (session !== 'regular' && !isTradable(session, params.weekendTradingEnabled)) {
    state.softBreachSince = null;
    state.selling = null;
    state.sellingSince = null;
    return { decision: { kind: 'off_session', session, reason: `${session} session is not tradable through the broker yet` }, nextState: state };
  }

  if (state.selling) return { decision: { kind: 'continue_selling', trigger: state.selling }, nextState: state };

  const rp = referencePrice(input.quote, now, params);
  if (!('ref' in rp)) {
    // A data gap breaks the hold: the soft-line hold must be observed on fresh quotes the whole way.
    // (The hard floor needs no hold, so it is unaffected.)
    state.softBreachSince = null;
    return { decision: { kind: 'no_data', reason: rp.reason }, nextState: state };
  }
  const ref = rp.ref;
  if (input.quote?.symbol !== rule.symbol) {
    state.softBreachSince = null;
    return { decision: { kind: 'no_data', reason: 'quote instrument does not match the rule' }, nextState: state };
  }
  // An unobserved monitor interval cannot establish a continuous soft breach.
  // Persisted timestamps also survive a process restart.
  if (state.lastObservedAt !== undefined && (state.lastObservedAt === null || now - state.lastObservedAt > params.quoteFreshnessMs || now < state.lastObservedAt)) state.softBreachSince = null;
  state.lastObservedAt = now;

  if (ref <= rule.hardFloor) {
    state.selling = 'hard';
    state.sellingSince = now;
    return {
      decision: { kind: 'sell', trigger: 'hard', ref, reason: `price ${ref.toFixed(2)} at or below hard floor ${rule.hardFloor}` },
      nextState: state,
    };
  }

  if (ref < rule.softLine) {
    if (state.softBreachSince === null) state.softBreachSince = now;
    const held = now - state.softBreachSince;
    if (held >= params.holdWindowMs) {
      let confirm: string | null;
      if (input.newsHold) {
        // A headline says wait: no index shortcut, and the stock-specific hold is extended.
        confirm = held >= params.stockSpecificHoldMs + params.newsHoldExtraMs ? `drop held ${Math.floor(held / 60_000)} minutes despite a headline that said wait` : null;
      } else {
        confirm = indexConfirms(input) ?? (held >= params.stockSpecificHoldMs ? `drop held ${Math.floor(held / 60_000)} minutes` : null);
      }
      if (confirm) {
        state.selling = 'soft';
        state.sellingSince = now;
        return {
          decision: { kind: 'sell', trigger: 'soft', ref, reason: `below soft line ${rule.softLine} for ${Math.floor(held / 1000)}s; confirmed: ${confirm}` },
          nextState: state,
        };
      }
      return { decision: { kind: 'watch', ref, note: `below soft line for ${Math.floor(held / 1000)}s, waiting for confirmation${input.newsHold ? ' (a headline said wait)' : ''}` }, nextState: state };
    }
    return { decision: { kind: 'watch', ref, note: `below soft line for ${Math.floor(held / 1000)}s, inside hold window` }, nextState: state };
  }

  state.softBreachSince = null;
  return { decision: { kind: 'watch', ref, note: 'above soft line' }, nextState: state };
}
