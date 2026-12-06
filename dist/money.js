export function cents(n) {
    if (!Number.isFinite(n))
        throw new Error('NONFINITE_MONEY');
    return BigInt(Math.round(n * 100));
}
export function wholeShareQty(notionalUsd, limitPrice) {
    const limit = cents(limitPrice);
    if (limit <= 0n)
        return 0;
    return Number(cents(notionalUsd) / limit);
}
export function quantityCap(input) {
    const limit = cents(input.limitPrice);
    const perShare = limit - cents(input.floorMin) + cents(input.costAllowanceUsd);
    if (limit <= 0n || perShare <= 0n)
        return 0;
    return Math.min(input.maxQty, Number(cents(input.maxOrderUsd) / limit), Number(cents(input.maxRiskUsd) / perShare));
}
export function buyingPowerCents(buyingPower) {
    if (!Number.isFinite(buyingPower) || buyingPower < 0)
        return -1n;
    return BigInt(Math.floor(buyingPower * 100 + 1e-6));
}
export function costWithinBuyingPower(buyingPower, limitPrice, qty) {
    if (!Number.isFinite(buyingPower) || buyingPower < 0 || !Number.isInteger(qty) || qty < 0)
        return false;
    return buyingPowerCents(buyingPower) >= cents(limitPrice) * BigInt(qty);
}
export function adverseLossCents(entry, mark, qty) {
    if (!Number.isFinite(entry) || !Number.isFinite(mark) || !Number.isFinite(qty) || qty < 0)
        throw new Error('LOSS_STATE_UNKNOWN');
    const perShare = cents(entry) - cents(mark);
    if (perShare <= 0n || qty === 0)
        return 0n;
    const nanos = BigInt(Math.round(qty * 1e9));
    if (nanos <= 0n)
        return 0n;
    return (perShare * nanos + 1000000000n - 1n) / 1000000000n;
}
export function reportedLossCents(dollars) {
    if (!Number.isFinite(dollars) || dollars < 0)
        throw new Error('LOSS_STATE_UNKNOWN');
    if (dollars === 0)
        return 0n;
    return BigInt(Math.ceil(dollars * 100 - 1e-9));
}
//# sourceMappingURL=money.js.map