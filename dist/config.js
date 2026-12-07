export const DEFAULT_PARAMS = {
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
export const PRESETS = {
    careful: { softPct: 5, floorPct: 12 },
    balanced: { softPct: 8, floorPct: 15 },
    loose: { softPct: 12, floorPct: 20 },
};
export function paramsFromEnv(env = process.env) {
    return {
        ...DEFAULT_PARAMS,
        weekendTradingEnabled: env['NIGHT_STOP_WEEKEND_TRADING'] === '1',
    };
}
//# sourceMappingURL=config.js.map