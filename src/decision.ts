import { rustJson } from './wasm-core.js';

export interface LimitFacts {
  qty: number;
  cap: number;
  resizeDown: boolean;
  minRetainedPct: number;
  lossCents: bigint;
  reportedLossCents: bigint;
  lossCapCents: bigint;
  buyingCents: bigint;
  orderCostCents: bigint;
  exposureCents: bigint;
  addedExposureCents: bigint;
  exposureCapCents: bigint;
}

export interface LimitDecision {
  outcome: 'ALLOW' | 'BLOCK' | 'HOLD';
  reason: string;
  qty: number;
}

/** The TypeScript decision. Rust `limit_decision` is checked against this. */
export function limitDecision(facts: LimitFacts): LimitDecision {
  if (facts.qty < 1) return { outcome: 'BLOCK', reason: 'BELOW_WHOLE_SHARE_MINIMUM', qty: 0 };
  let qty = facts.qty;
  if (qty > facts.cap) {
    if (!facts.resizeDown) return { outcome: 'BLOCK', reason: 'SIZE_OR_RISK_LIMIT', qty: 0 };
    if (facts.cap < 1 || Number((BigInt(facts.cap) * 100n) / BigInt(qty)) < facts.minRetainedPct) return { outcome: 'HOLD', reason: 'RESIZE_REQUIRES_REVIEW', qty: 0 };
    qty = facts.cap;
  }
  if (facts.lossCents >= facts.lossCapCents || facts.reportedLossCents >= facts.lossCapCents) return { outcome: 'BLOCK', reason: 'LOSS_LIMIT', qty: 0 };
  if (facts.buyingCents < facts.orderCostCents) return { outcome: 'HOLD', reason: 'BUYING_POWER', qty: 0 };
  if (facts.exposureCents + facts.addedExposureCents > facts.exposureCapCents) return { outcome: 'BLOCK', reason: 'EXPOSURE_LIMIT', qty: 0 };
  return { outcome: 'ALLOW', reason: 'ALLOW', qty };
}

export function decisionCore(): 'ts' | 'rust' {
  return process.env['GALORE_DECISION_CORE'] === 'rust' ? 'rust' : 'ts';
}

export function limitDecisionSelected(facts: LimitFacts): LimitDecision {
  if (decisionCore() === 'ts') return limitDecision(facts);
  const parsed: unknown = rustJson({
    Limits: {
      qty: facts.qty,
      cap: facts.cap,
      resize_down: facts.resizeDown,
      min_retained_pct: facts.minRetainedPct,
      loss_cents: Number(facts.lossCents),
      reported_loss_cents: Number(facts.reportedLossCents),
      loss_cap_cents: Number(facts.lossCapCents),
      buying_cents: Number(facts.buyingCents),
      order_cost_cents: Number(facts.orderCostCents),
      exposure_cents: Number(facts.exposureCents),
      added_exposure_cents: Number(facts.addedExposureCents),
      exposure_cap_cents: Number(facts.exposureCapCents),
    },
  });
  if (typeof parsed !== 'object' || parsed === null || !('Limits' in parsed)) return { outcome: 'BLOCK', reason: 'INVALID_OR_UNSUPPORTED_ORDER', qty: 0 };
  const limits = parsed['Limits'];
  if (typeof limits !== 'object' || limits === null || !('outcome' in limits) || !('reason' in limits) || !('qty' in limits)) {
    return { outcome: 'BLOCK', reason: 'INVALID_OR_UNSUPPORTED_ORDER', qty: 0 };
  }
  const outcome = limits['outcome'];
  const reason = limits['reason'];
  const qty = limits['qty'];
  if ((outcome !== 'ALLOW' && outcome !== 'BLOCK' && outcome !== 'HOLD') || typeof reason !== 'string' || typeof qty !== 'number') {
    return { outcome: 'BLOCK', reason: 'INVALID_OR_UNSUPPORTED_ORDER', qty: 0 };
  }
  return { outcome, reason, qty };
}
