import { createHash } from 'node:crypto';
import type { EngineParams } from './config.js';
import { roundDownToTick } from './price.js';
import type { Quote, SellTrigger } from './types.js';

export interface SliceInput {
  quote: Quote;
  floorMin: number;
  /** Shares protected by the rule right now (fixed qty, or the live position for "all"). */
  protectedQty: number;
  /** Shares still to sell: protected minus already sold, capped by what the broker shows as available. */
  remainingQty: number;
  /** Whether fractional shares may be sold in this session. */
  fractionalAllowed: boolean;
  params: EngineParams;
  /** Circuit breaker on for this symbol: the participation cap is divided by params.breakerSlowFactor. */
  slowed?: boolean;
}

export type SlicePlan =
  | { ok: true; qty: number; limitPrice: number; thin: boolean; atFloorMin: boolean; capped: boolean }
  | { ok: false; reason: string; waiting?: boolean };

/** Round share counts to 9 decimals, the precision Alpaca reports. */
export function roundQty(q: number): number {
  return Math.round(q * 1e9) / 1e9;
}

/** Limit price for a slice: bid minus the offset, never below the floor minimum. */
export function limitFor(quote: Quote, floorMin: number, params: EngineParams): { limitPrice: number; atFloorMin: boolean } {
  const target = roundDownToTick(quote.bid * (1 - params.limitOffsetPct / 100));
  return target < floorMin ? { limitPrice: floorMin, atFloorMin: true } : { limitPrice: target, atFloorMin: false };
}

/**
 * Next slice of the sell ladder: a limit priced off the bid (bid minus the offset), never below the
 * floor minimum; 25% slices when the spread is wide, else everything left. Every slice is also capped
 * at a share of the visible bid size (R6), so Night Stop never takes the whole book; when the cap
 * rounds to nothing it waits for bids instead of selling.
 */
export function planSlice(input: SliceInput): SlicePlan {
  const { quote, floorMin, params } = input;
  const remaining = roundQty(input.remainingQty);
  if (!(remaining > 0)) return { ok: false, reason: 'nothing left to sell' };
  if (!(quote.bid > 0)) return { ok: false, reason: 'no bid' };

  const mid = quote.ask > 0 ? (quote.bid + quote.ask) / 2 : quote.bid;
  const spreadPct = quote.ask > 0 ? ((quote.ask - quote.bid) / mid) * 100 : Infinity;
  const thin = spreadPct > params.spreadLimitPct;

  let qty = thin ? Math.min(remaining, Math.ceil((input.protectedQty * params.thinSlicePct) / 100)) : remaining;
  const capPct = params.participationCapPct / (input.slowed ? params.breakerSlowFactor : 1);
  const bidSize = Number.isFinite(quote.bidSize) && quote.bidSize > 0 ? quote.bidSize : 0;
  // No visible bids means a cap of zero: wait. (An infinite capPct switches the cap off; tests only.)
  const cap = Number.isFinite(capPct) ? (bidSize * capPct) / 100 : Infinity;
  const capped = qty > cap;
  if (capped) qty = cap;
  if (!input.fractionalAllowed) qty = Math.floor(qty + 1e-9);
  else qty = Math.floor(qty * 1e9) / 1e9;
  if (qty <= 0) {
    if (capped) {
      return { ok: false, waiting: true, reason: `waiting for bids: ${capPct}% of the ${bidSize} shares bid is less than ${input.fractionalAllowed ? 'a tradable amount' : 'one share'}` };
    }
    return { ok: false, reason: input.fractionalAllowed ? 'slice rounds to zero' : `only a fractional remainder (${remaining}) is left and fractional orders are not allowed in this session` };
  }

  const { limitPrice, atFloorMin } = limitFor(quote, floorMin, params);
  return { ok: true, qty, limitPrice, thin, atFloorMin, capped };
}

/** A stable number in [0, 1) from a key: the same rule always gets the same delay, different rules differ. */
export function spread01(key: string): number {
  return createHash('sha256').update(key).digest().readUInt32BE(0) / 2 ** 32;
}

/** Fixed per-rule delay before a hard-floor sale's first slice (R7). */
export function hardFloorStartDelayMs(ruleId: string, params: EngineParams): number {
  return Math.floor(spread01(`${ruleId}:start`) * params.hardFloorMaxStartDelayMs);
}

/** Pause after a filled slice before the next one, fixed per rule and slice. */
export function slicePauseMs(ruleId: string, seq: number, params: EngineParams, slowed = false): number {
  const base = params.slicePauseMinMs + spread01(`${ruleId}:pause:${seq}`) * (params.slicePauseMaxMs - params.slicePauseMinMs);
  return Math.floor(base * (slowed ? params.breakerSlowFactor : 1));
}

export interface PaceInput {
  ruleId: string;
  trigger: SellTrigger;
  sellingSince: number | null;
  /** The rule's most recent order that is no longer working, if any. */
  lastClosed: { seq: number; filledQty: number; closedAt: number } | undefined;
  now: number;
  params: EngineParams;
  slowed?: boolean;
}

/** Whether the ladder must wait before its next slice, and why. Pure. */
export function ladderPace(input: PaceInput): { waitMs: number; reason: string } | null {
  const { params, now } = input;
  if (input.trigger === 'hard' && input.sellingSince !== null && input.lastClosed === undefined) {
    const until = input.sellingSince + hardFloorStartDelayMs(input.ruleId, params);
    if (now < until) return { waitMs: until - now, reason: 'hard-floor start delay' };
  }
  const lc = input.lastClosed;
  if (lc && lc.filledQty > 0) {
    const until = lc.closedAt + slicePauseMs(input.ruleId, lc.seq, params, input.slowed);
    if (now < until) return { waitMs: until - now, reason: input.slowed ? 'slice pause (slowed by the circuit breaker)' : 'slice pause' };
  }
  return null;
}
