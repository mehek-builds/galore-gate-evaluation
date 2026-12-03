import type { EvaluationConfig } from './runtime.js';

export function fixturePermissions(config: EvaluationConfig, now: number) {
  return { agents: [config.agentId], symbols: ['AAPL','MSFT'], maxQty: 10,
    maxOrderUsd: 1000, maxExposureUsd: 2000, maxRiskUsd: 30, maxDailyLossUsd: 100,
    maxEntriesPerDay: 10, maxEntriesPerSymbol: 2, maxPriceDeviationPct: 1,
    expiresAt: now + 86400000, resizeDown: false, minRetainedPct: 25,
    syntheticProtectionAccepted: true, protectionSessions: ['regular','overnight','pre_market','after_hours'],
    costAllowanceUsd: 0 };
}

export function fixtureOrder(mandateId: string, now: number) {
  return { mandateId, eventId: 'evaluation-order-1', symbol: 'AAPL', qty: 5,
    limitPrice: 100, softLine: 99, stopPrice: 98, floorMin: 97, validUntil: now + 60000 };
}
