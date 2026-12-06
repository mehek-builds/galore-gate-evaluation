

export function cents(n: number): bigint {
  if (!Number.isFinite(n)) throw new Error('NONFINITE_MONEY');
  return BigInt(Math.round(n * 100));
}

export function wholeShareQty(notionalUsd: number, limitPrice: number): number {
  const limit = cents(limitPrice);
  if (limit <= 0n) return 0;
  return Number(cents(notionalUsd) / limit);
}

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

export function buyingPowerCents(buyingPower: number): bigint {
  if (!Number.isFinite(buyingPower) || buyingPower < 0) return -1n;
  return BigInt(Math.floor(buyingPower * 100 + 1e-6));
}

export function costWithinBuyingPower(buyingPower: number, limitPrice: number, qty: number): boolean {
  if (!Number.isFinite(buyingPower) || buyingPower < 0 || !Number.isInteger(qty) || qty < 0) return false;
  return buyingPowerCents(buyingPower) >= cents(limitPrice) * BigInt(qty);
}

export function adverseLossCents(entry: number, mark: number, qty: number): bigint {
  if (!Number.isFinite(entry) || !Number.isFinite(mark) || !Number.isFinite(qty) || qty < 0) throw new Error('LOSS_STATE_UNKNOWN');
  const perShare = cents(entry) - cents(mark);
  if (perShare <= 0n || qty === 0) return 0n;
  const nanos = BigInt(Math.round(qty * 1e9));
  if (nanos <= 0n) return 0n;
  return (perShare * nanos + 1_000_000_000n - 1n) / 1_000_000_000n;
}

export function reportedLossCents(dollars: number): bigint {
  if (!Number.isFinite(dollars) || dollars < 0) throw new Error('LOSS_STATE_UNKNOWN');
  if (dollars === 0) return 0n;
  return BigInt(Math.ceil(dollars * 100 - 1e-9));
}
