import { createApp } from './app.js';
import { AlpacaBroker } from './broker/alpaca.js';
import { DEFAULT_PARAMS } from './config.js';
import { canonicalJson, sha256 } from './crypto.js';
import { roundDownToTick, roundUpToTick } from './price.js';
import { isTradable, regularCloseBefore, sessionAt } from './sessions.js';
import { ruleCard } from './store.js';
/**
 * Live check against an Alpaca PAPER account. Read-only unless --trade is passed.
 * With --trade (paper only, outside regular hours): buys 1 share if needed, then runs the real
 * runner with a deliberately triggered hard floor so a real extended-hours limit sell goes
 * through the guard and ladder on Alpaca's paper venue, and reports what happened.
 */
export async function paperCheck(opts) {
    const { log } = opts;
    const keyId = process.env['ALPACA_KEY_ID'];
    const secretKey = process.env['ALPACA_SECRET_KEY'];
    if (!keyId || !secretKey)
        throw new Error('Set ALPACA_KEY_ID and ALPACA_SECRET_KEY (paper keys).');
    if (process.env['ALPACA_PAPER'] === '0')
        throw new Error('paper-check only runs against paper accounts.');
    const broker = new AlpacaBroker({ mode: 'paper', auth: { type: 'keys', keyId, secretKey } });
    const symbol = opts.symbol.toUpperCase();
    const now = Date.now();
    const session = sessionAt(now);
    const results = { session };
    log(`Session now: ${session}`);
    const asset = await broker.getAsset(symbol);
    results['asset'] = asset;
    log(`Asset ${symbol}: tradable=${asset.tradable} overnight_tradable=${asset.overnightTradable} overnight_halted=${asset.overnightHalted} fractional_eh=${asset.fractionalExtendedHours}`);
    const quotes = await broker.getLatestQuotes([symbol, ...DEFAULT_PARAMS.indexSymbols], session);
    results['quotes'] = quotes;
    for (const q of Object.values(quotes))
        log(`Quote ${q.symbol}: bid ${q.bid} ask ${q.ask} age ${Math.round((now - q.t) / 1000)}s`);
    const closes = await broker.getRegularCloses(DEFAULT_PARAMS.indexSymbols, regularCloseBefore(now));
    results['indexCloses'] = closes;
    log(`Index regular closes (${regularCloseBefore(now)}): ${JSON.stringify(closes)}`);
    const positions = await broker.getPositions();
    log(`Positions: ${positions.map((p) => `${p.symbol} ${p.qty} (avail ${p.qtyAvailable})`).join(', ') || 'none'}`);
    if (!opts.trade)
        return results;
    if (!isTradable(session, false))
        throw new Error(`--trade needs an extended-hours session (now: ${session}).`);
    const q = quotes[symbol];
    if (!q || !(q.bid > 0))
        throw new Error(`No usable ${symbol} quote on the ${broker.feedFor(session)} feed.`);
    let pos = positions.find((p) => p.symbol === symbol);
    if (!pos || pos.qty < 1) {
        // Paper only: buy 1 share with an extended-hours limit at the ask so there is something to protect.
        const limit = roundUpToTick((q.ask > 0 ? q.ask : q.bid) * 1.002);
        log(`Buying 1 ${symbol} (paper) at limit ${limit} so there is a position to protect...`);
        const res = await fetch('https://paper-api.alpaca.markets/v2/orders', {
            method: 'POST',
            headers: { 'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secretKey, 'content-type': 'application/json' },
            body: JSON.stringify({ symbol, qty: '1', side: 'buy', type: 'limit', time_in_force: 'day', limit_price: String(limit), extended_hours: true, client_order_id: `nscheck-buy-${now}` }),
        });
        const body = await res.text();
        if (!res.ok)
            throw new Error(`paper buy failed (${res.status}): ${body}`);
        for (let i = 0; i < 20; i++) {
            await new Promise((r) => setTimeout(r, 1500));
            pos = (await broker.getPositions()).find((p) => p.symbol === symbol);
            if (pos && pos.qty >= 1)
                break;
        }
        if (!pos || pos.qty < 1)
            throw new Error('paper buy did not fill within 30s; try a more liquid symbol.');
    }
    // Real runner, real Alpaca paper broker, a rule whose hard floor sits above the market so it triggers now.
    const app = createApp({ env: {}, params: { ...DEFAULT_PARAMS }, notifier: {} });
    const acct = app.store.createAccount({ name: 'paper-check' });
    app.overrides.set(acct.id, broker);
    const bid = q.bid;
    const draft = {
        symbol, qty: 1, softLine: roundDownToTick(bid * 1.02), hardFloor: roundDownToTick(bid * 1.01), floorMin: roundUpToTick(bid * 0.97),
        sessions: ['overnight', 'pre_market', 'after_hours'], expiresInDays: 1, preset: null, sourceText: 'paper-check forced trigger',
    };
    const rule = app.store.createRule(acct.id, draft);
    if (rule.cardHash !== sha256(canonicalJson(ruleCard(rule))))
        throw new Error('card hash mismatch');
    app.store.signMandate(acct.id, rule.id, rule.cardHash, 'paper-check');
    log(`Rule: hard floor ${draft.hardFloor} (above bid ${bid}, forces a sale), lowest acceptable ${draft.floorMin}`);
    for (let i = 0; i < 24; i++) {
        await app.runner.tick();
        const st = app.store.getRule(rule.id);
        if (st.status !== 'active')
            break;
        await new Promise((r) => setTimeout(r, 5000));
    }
    const orders = app.store.ordersForRule(rule.id);
    const audit = app.store.audit({ ruleId: rule.id }).map((e) => ({ kind: e.kind, data: e.data }));
    results['orders'] = orders;
    results['audit'] = audit;
    results['ruleStatus'] = app.store.getRule(rule.id).status;
    results['auditChainIntact'] = app.store.verifyAuditChain() === null;
    for (const e of audit)
        log(`audit ${e.kind} ${JSON.stringify(e.data)}`);
    for (const o of orders) {
        log(`order ${o.clientOrderId}: ${o.status} qty ${o.qty} limit ${o.limitPrice} filled ${o.filledQty} @ ${o.filledAvgPrice}`);
        if (o.limitPrice < draft.floorMin)
            throw new Error(`INVARIANT BROKEN: limit ${o.limitPrice} below floor min ${draft.floorMin}`);
    }
    // Leave nothing behind.
    await app.runner.killAll(acct.id, 'paper-check cleanup');
    log(`Rule ended as: ${results['ruleStatus']}`);
    return results;
}
//# sourceMappingURL=papercheck.js.map