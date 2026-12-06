import type { PresetName } from './types.js';

/** Decision engine parameters. Defaults are the PRD's "Decision engine parameters" table. */
export interface EngineParams {
  /** Price must stay below the soft line this long. */
  holdWindowMs: number;
  /** With no broad move and no headline, a drop must hold this long to confirm. */
  stockSpecificHoldMs: number;
  /** QQQ or SPY down at least this percent since the regular close confirms a drop. */
  indexDropPct: number;
  indexSymbols: string[];
  /** Spread wider than this percent of mid counts as a thin market. */
  spreadLimitPct: number;
  /** Slice size in thin markets, percent of protected shares. */
  thinSlicePct: number;
  /** Limit price = bid minus this percent. */
  limitOffsetPct: number;
  /** Unfilled orders are cancelled and re-priced after this long. */
  repriceIntervalMs: number;
  /** Default floor minimum = hard floor minus this percent. */
  floorMinBelowFloorPct: number;
  ruleExpiryDays: number;
  maxRuleExpiryDays: number;
  /** Quotes older than this block any action. */
  quoteFreshnessMs: number;
  /** Deadline for each broker read during an entry decision; a timeout holds the order. Default 5000. */
  brokerReadTimeoutMs?: number;
  pollIntervalMs: number;
  /** Weekend sessions only become tradable once the broker supports them by API (R19). */
  weekendTradingEnabled: boolean;
  /** Participation cap (R6): no slice takes more than this percent of the visible bid size. */
  participationCapPct: number;
  /** Only bids within this percent of the best bid count as visible depth. With top-of-book quotes that is the best bid itself. */
  participationBandPct: number;
  /** Hard floor (R7): each rule waits a fixed, rule-specific 0..this before its first slice, so rules sharing a floor do not fire together. */
  hardFloorMaxStartDelayMs: number;
  /** Pause between slices after a fill, rule-specific within this range, so the book can refill. */
  slicePauseMinMs: number;
  slicePauseMaxMs: number;
  /** Trigger jitter (R7a): levels move down by a few cents, up to this percent, off round numbers. Fixed at signing. */
  triggerJitterMaxPct: number;
  /** The hard floor sits at least this many percentage points (of the current price) below the soft line. */
  floorGapPct: number;
  /** A headline that says "wait" (R5, confirm-only) extends the stock-specific hold by this long. It never shortens a wait. */
  newsHoldExtraMs: number;
  /** Circuit breaker (R23): if this percent of the rules on one symbol triggered inside the window, slow every ladder on it. */
  breakerSharePct: number;
  breakerWindowMs: number;
  /** The breaker only applies to symbols with at least this many rules, so one rule cannot trip it alone. */
  breakerMinRules: number;
  /** While the breaker is on: participation cap divided by this, slice pause multiplied by it. */
  breakerSlowFactor: number;
  /** Aggregate trigger bands (R22) are published only once this many rules are active... */
  bandsMinRules: number;
  /** ...and only for symbols with at least this many active rules. */
  bandsMinRulesPerSymbol: number;
}

export const DEFAULT_PARAMS: EngineParams = {
  holdWindowMs: 5 * 60_000,
  stockSpecificHoldMs: 15 * 60_000,
  indexDropPct: 0.75,
  indexSymbols: ['QQQ', 'SPY'],
  spreadLimitPct: 1,
  thinSlicePct: 25,
  limitOffsetPct: 0.2,
  repriceIntervalMs: 60_000,
  floorMinBelowFloorPct: 2,
  ruleExpiryDays: 30,
  maxRuleExpiryDays: 90,
  quoteFreshnessMs: 10_000,
  pollIntervalMs: 5_000,
  weekendTradingEnabled: false,
  participationCapPct: 20,
  participationBandPct: 0.5,
  hardFloorMaxStartDelayMs: 30_000,
  slicePauseMinMs: 20_000,
  slicePauseMaxMs: 40_000,
  triggerJitterMaxPct: 0.15,
  floorGapPct: 4,
  newsHoldExtraMs: 15 * 60_000,
  breakerSharePct: 20,
  breakerWindowMs: 10 * 60_000,
  breakerMinRules: 10,
  breakerSlowFactor: 3,
  bandsMinRules: 500,
  bandsMinRulesPerSymbol: 20,
};

/** Presets: soft line and hard floor as percent below the current price. The floor is always at least floorGapPct below the soft line. */
export const PRESETS: Record<PresetName, { softPct: number; floorPct: number }> = {
  careful: { softPct: 5, floorPct: 12 },
  balanced: { softPct: 8, floorPct: 15 },
  loose: { softPct: 12, floorPct: 20 },
};

export function paramsFromEnv(env: NodeJS.ProcessEnv = process.env): EngineParams {
  return {
    ...DEFAULT_PARAMS,
    weekendTradingEnabled: env['NIGHT_STOP_WEEKEND_TRADING'] === '1',
  };
}
