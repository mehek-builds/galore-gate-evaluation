/**
 * Whole-cent arithmetic for gate limits.
 * Prices that have already passed the whole-cent schema round back to that cent.
 * Loss is never rounded down: a cap comparison uses the ceiling of the cent loss,
 * so a binary product cannot land just under a limit the account has already reached.
 */

/** Nearest cent. Throws on non-finite input instead of coercing it to zero. */
export function cents(n: number): bigint {
  if (!Number.isFinite(n)) throw new Error('NONFINITE_MONEY');
  return BigInt(Math.round(n * 100));
}

/**
 * Whole shares affordable at `limitPrice` without spending more than `notionalUsd`.
 * Integer division truncates toward zero, so the notional is never rounded up.
 */
export function wholeShareQty(notionalUsd: number, limitPrice: number): number {
  const limit = cents(limitPrice);
  if (limit <= 0n) return 0;
  return Number(cents(notionalUsd) / limit);
}

/** Largest whole-share size that stays inside the signed quantity, notional and risk caps. */
export function quantityCap(input: {
  maxQty: number;
  maxOrderUsd: number;
  maxRiskUsd: number;
  limitPrice: number;
  floorMin: number;
  costAllowanceUsd: number;
}): number {
  const limit = cents(input.limitPrice);
  const perShare = limit - cents(input.floorMin) + cents(input.costAllowanceUsd);
  if (limit <= 0n || perShare <= 0n) return 0;
  return Math.min(input.maxQty, Number(cents(input.maxOrderUsd) / limit), Number(cents(input.maxRiskUsd) / perShare));
}

/** True when floored-to-the-cent buying power covers the exact cent cost. */
export function costWithinBuyingPower(buyingPower: number, limitPrice: number, qty: number): boolean {
  if (!Number.isFinite(buyingPower) || buyingPower < 0 || !Number.isInteger(qty) || qty < 0) return false;
  return cents(buyingPower) >= cents(limitPrice) * BigInt(qty);
}

/**
 * Adverse price move in cents, rounded up. Whole-share counts stay exact.
 * Entry and mark are the per-share prices; a gain returns zero.
 */
export function adverseLossCents(entry: number, mark: number, qty: number): bigint {
  if (!Number.isFinite(entry) || !Number.isFinite(mark) || !Number.isFinite(qty) || qty < 0) throw new Error('LOSS_STATE_UNKNOWN');
  const perShare = cents(entry) - cents(mark);
  if (perShare <= 0n || qty === 0) return 0n;
  const nanos = BigInt(Math.round(qty * 1e9));
  if (nanos <= 0n) return 0n;
  return (perShare * nanos + 1_000_000_000n - 1n) / 1_000_000_000n;
}

/** Broker-reported dollar loss, rounded up to the next cent. Exact cent amounts stay put. */
export function reportedLossCents(dollars: number): bigint {
  if (!Number.isFinite(dollars) || dollars < 0) throw new Error('LOSS_STATE_UNKNOWN');
  if (dollars === 0) return 0n;
  return BigInt(Math.ceil(dollars * 100 - 1e-9));
}
