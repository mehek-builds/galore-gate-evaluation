import { formatPrice } from './price.js';
function fmtTime(ms) {
    return new Date(ms).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }) + ' ET';
}
function money(v) {
    return typeof v === 'number' && Number.isFinite(v) ? `$${formatPrice(v)}` : String(v);
}
/**
 * Plain-English morning report built only from the audit log and stored orders,
 * so it can never claim something Night Stop did not record.
 */
export function buildMorningReport(store, opts) {
    const entries = store.audit({ accountId: opts.accountId, since: opts.since, until: opts.until });
    const rules = store.listRules(opts.accountId);
    const lines = ['Night Stop morning report', ''];
    const touched = new Set(entries.map((e) => e.ruleId).filter(Boolean));
    const relevant = rules.filter((r) => r.status === 'active' || touched.has(r.id));
    let sold = false;
    if (relevant.length === 0) {
        lines.push('No protections were active last night.');
        return lines.join('\n');
    }
    for (const rule of relevant) {
        const ev = entries.filter((e) => e.ruleId === rule.id);
        const head = `${rule.symbol} (${rule.qty ?? 'all'} shares; sell if it stays below ${money(rule.softLine)}, sell without waiting for confirmation below ${money(rule.hardFloor)}, never for less than ${money(rule.floorMin)})`;
        const out = [];
        const obs = store.getObservation(rule.id);
        for (const e of ev) {
            const d = e.data;
            switch (e.kind) {
                case 'trigger':
                    out.push(`${fmtTime(e.ts)}: ${d['trigger'] === 'hard' ? 'Fell below your hard floor' : 'Stayed below your sell-if-it-stays-below price and the drop was confirmed'} at ${money(d['ref'])} (${d['reason']}). Started selling${d['trigger'] === 'hard' ? ' in small slices' : ''}.`);
                    break;
                case 'order_placed':
                    out.push(`${fmtTime(e.ts)}: Limit sell ${d['qty']} at ${money(d['limitPrice'])}${d['atFloorMin'] ? ' (held at your never-sell-for-less-than price)' : ''}.`);
                    break;
                case 'fill':
                    out.push(`${fmtTime(e.ts)}: Sold ${d['qty']} at ${money(d['price'])}.`);
                    break;
                case 'order_blocked':
                    out.push(`${fmtTime(e.ts)}: An order was blocked by a safety check: ${d['violations'].join('; ')}.`);
                    break;
                case 'order_failed':
                    out.push(`${fmtTime(e.ts)}: The broker rejected an order: ${d['error']}.`);
                    break;
                case 'cancel_failed':
                    out.push(`${fmtTime(e.ts)}: Could not cancel order ${d['clientOrderId']}: ${d['error']}. Check it in your broker.`);
                    break;
                case 'not_eligible':
                    out.push(`${fmtTime(e.ts)}: ${rule.symbol} could not be traded in this session (${d['reason']}). The position was not protected then.`);
                    break;
                case 'no_data':
                    out.push(`${fmtTime(e.ts)}: No usable quote (${d['reason']}). No action taken until data returned.`);
                    break;
                case 'circuit_breaker':
                    out.push(`${fmtTime(e.ts)}: Many protections on ${rule.symbol} triggered at once, so every sale on it slowed down to avoid pushing the price lower.`);
                    break;
                case 'broker_error':
                    out.push(`${fmtTime(e.ts)}: Broker error: ${d['error']}.`);
                    break;
                case 'rule_killed':
                case 'rule_expired':
                case 'rule_completed':
                    out.push(`${fmtTime(e.ts)}: Protection ${e.kind.slice(5)} (${d['reason']}).`);
                    break;
            }
        }
        const fills = store.ordersForRule(rule.id).filter((o) => o.filledQty > 0 && o.updatedAt >= opts.since && o.updatedAt < opts.until);
        const soldQty = fills.reduce((s, o) => s + o.filledQty, 0);
        const notional = fills.reduce((s, o) => s + o.filledQty * (o.filledAvgPrice ?? 0), 0);
        lines.push(head);
        if (out.length === 0) {
            lines.push(obs ? `Watched all night. Low ${money(obs.low)} at ${fmtTime(obs.lowAt)}, last ${money(obs.last)}. No sale needed.` : 'Watched; no action needed.');
        }
        else {
            lines.push(...out);
            if (obs)
                lines.push(`Night low ${money(obs.low)} at ${fmtTime(obs.lowAt)}.`);
        }
        if (soldQty > 0) {
            const avg = notional / soldQty;
            const shares = Math.round(soldQty * 1e9) / 1e9;
            lines.push(`Total sold: ${shares} shares, average ${money(avg)}.`);
            // Honest outcome: say so when holding would have been better, not only when the sale helped.
            const latest = opts.latestPrices?.[rule.symbol];
            if (latest !== undefined && Number.isFinite(latest) && latest > 0) {
                const diff = (latest - avg) * soldQty;
                const movePct = ((latest - avg) / avg) * 100;
                if (movePct > 0.5)
                    lines.push(`Since the sale ${rule.symbol} has come back to ${money(latest)} bid. Holding would be worth $${diff.toFixed(2)} more right now. Night Stop followed your rule; it cannot promise a better price than the open.`);
                else if (movePct < -0.5)
                    lines.push(`Since the sale ${rule.symbol} has fallen to ${money(latest)} bid, $${(-diff).toFixed(2)} below what the sale got.`);
                else
                    lines.push(`${rule.symbol} is at ${money(latest)} bid, about where it sold.`);
            }
            sold = true;
        }
        lines.push('');
    }
    if (sold)
        lines.push('Overnight drops often partly reverse by the 9:30 open, so a sale is not always the better outcome. Night Stop runs the rule you set at bedtime.');
    lines.push('Night Stop places limit sells only, on the protections you confirmed. It never withdraws money.');
    return lines.join('\n').trim();
}
//# sourceMappingURL=report.js.map