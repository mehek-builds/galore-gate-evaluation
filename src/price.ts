/**
 * Price helpers. Alpaca accepts at most 2 decimals at or above $1.00 and 4 below.
 * All rounding works on integer ticks to avoid float drift.
 */
export function tickDecimals(price: number): number {
  return price >= 1 ? 2 : 4;
}

function scale(price: number): number {
  return 10 ** tickDecimals(price);
}

/** Largest valid price that is <= price. */
export function roundDownToTick(price: number): number {
  const s = scale(price);
  const r = Math.floor(price * s + 1e-7) / s;
  // Crossing the $1 boundary downward changes the tick; a 4-decimal value below $1 is valid either way.
  return r;
}

/** Smallest valid price that is >= price. */
export function roundUpToTick(price: number): number {
  const s = scale(price);
  const r = Math.ceil(price * s - 1e-7) / s;
  return r >= 1 && price < 1 ? 1 : r;
}

export function isValidTick(price: number): boolean {
  if (!Number.isFinite(price) || price <= 0) return false;
  const s = scale(price);
  return Math.abs(price * s - Math.round(price * s)) < 1e-6;
}

export function formatPrice(price: number): string {
  return price.toFixed(tickDecimals(price));
}

export function pctChange(from: number, to: number): number {
  return ((to - from) / from) * 100;
}
