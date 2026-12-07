import { etParts, regularCloseBefore } from '../sessions.js';
import { localOccurrence } from '../zoned-time.js';
import { BrokerError } from './types.js';
const TRADING_BASE = { paper: 'https://paper-api.alpaca.markets', live: 'https://api.alpaca.markets' };
const DATA_BASE = 'https://data.alpaca.markets';
/** Alpaca order statuses that can still fill count as open, so Night Stop never stacks a second order. */
const OPEN_STATUSES = new Set([
    'new', 'partially_filled', 'accepted', 'pending_new', 'accepted_for_bidding', 'pending_cancel', 'pending_replace', 'held', 'calculated', 'stopped', 'suspended',
]);
export function mapAlpacaStatus(raw) {
    if (raw === 'filled')
        return 'filled';
    if (raw === 'rejected')
        return 'rejected';
    if (raw === 'expired' || raw === 'done_for_day')
        return 'expired';
    if (raw === 'canceled' || raw === 'replaced')
        return 'canceled';
    if (OPEN_STATUSES.has(raw))
        return 'open';
    return 'open'; // Unknown statuses are treated as live: safer than assuming the shares are free.
}
function n(v) {
    const x = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(x) ? x : 0;
}
function nOrNull(v) {
    if (v === null || v === undefined || v === '')
        return null;
    const x = Number(v);
    return Number.isFinite(x) ? x : null;
}
/** Decimal string without exponent notation (Alpaca rejects "1e-7"). */
export function decimalString(v, maxDecimals = 9) {
    if (!Number.isFinite(v))
        throw new Error(`not a finite number: ${v}`);
    const s = v.toFixed(maxDecimals);
    return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}
export function toOrder(o) {
    return {
        id: String(o['id']),
        clientOrderId: String(o['client_order_id'] ?? ''),
        symbol: String(o['symbol']),
        side: o['side'] === 'buy' ? 'buy' : 'sell',
        qty: n(o['qty']),
        filledQty: n(o['filled_qty']),
        filledAvgPrice: nOrNull(o['filled_avg_price']),
        limitPrice: nOrNull(o['limit_price']),
        status: mapAlpacaStatus(String(o['status'])),
        rawStatus: String(o['status']),
        submittedAt: Date.parse(String(o['submitted_at'] ?? o['created_at'] ?? '')) || 0,
    };
}
export class AlpacaBroker {
    opts;
    name = 'alpaca';
    mode;
    fetchImpl;
    overnightFeed;
    dayFeed;
    timeoutMs;
    constructor(opts) {
        this.opts = opts;
        this.mode = opts.mode;
        this.fetchImpl = opts.fetchImpl ?? fetch;
        this.overnightFeed = opts.overnightFeed ?? 'overnight';
        this.dayFeed = opts.dayFeed ?? 'iex';
        this.timeoutMs = opts.timeoutMs ?? 8_000;
    }
    headers() {
        const a = this.opts.auth;
        const h = { accept: 'application/json' };
        if (a.type === 'keys') {
            h['APCA-API-KEY-ID'] = a.keyId;
            h['APCA-API-SECRET-KEY'] = a.secretKey;
        }
        else {
            h['authorization'] = `Bearer ${a.accessToken}`;
        }
        return h;
    }
    async request(base, path, init = {}) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
        try {
            const res = await this.fetchImpl(base + path, {
                method: init.method ?? 'GET',
                headers: { ...this.headers(), ...(init.body ? { 'content-type': 'application/json' } : {}) },
                ...(init.body ? { body: JSON.stringify(init.body) } : {}),
                signal: ctrl.signal,
            });
            const text = await res.text();
            if (res.status === 404 && init.allow404)
                return null;
            if (!res.ok) {
                let msg = text.slice(0, 300);
                try {
                    msg = JSON.parse(text).message ?? msg;
                }
                catch { }
                throw new BrokerError(`Alpaca ${init.method ?? 'GET'} ${path} failed (${res.status}): ${msg}`, res.status, text.slice(0, 2000));
            }
            return text ? JSON.parse(text) : null;
        }
        catch (e) {
            if (e instanceof BrokerError)
                throw e;
            throw new BrokerError(`Alpaca ${init.method ?? 'GET'} ${path} failed: ${e.message}`);
        }
        finally {
            clearTimeout(timer);
        }
    }
    trading(path, init) {
        return this.request(TRADING_BASE[this.mode], path, init);
    }
    async getPositions() {
        const rows = (await this.trading('/v2/positions'));
        if (!Array.isArray(rows) || rows.some(p => p['qty'] == null || !Number.isFinite(Number(p['qty'])) || !Number.isFinite(Number(p['qty_available'] ?? p['qty'])) || !['long', 'short'].includes(String(p['side']))))
            throw new BrokerError('invalid broker position payload');
        return rows.map((p) => ({
            symbol: String(p['symbol']),
            qty: Math.abs(n(p['qty'])),
            qtyAvailable: Math.abs(n(p['qty_available'] ?? p['qty'])),
            side: p['side'] === 'short' ? 'short' : 'long',
            currentPrice: nOrNull(p['current_price']),
            avgEntryPrice: nOrNull(p['avg_entry_price']),
        }));
    }
    async getAsset(symbol) {
        const a = (await this.trading(`/v2/assets/${encodeURIComponent(symbol)}`));
        const attrs = Array.isArray(a['attributes']) ? a['attributes'] : [];
        return {
            symbol: String(a['symbol']),
            tradable: a['tradable'] === true,
            fractionable: a['fractionable'] === true,
            overnightTradable: attrs.includes('overnight_tradable'),
            overnightHalted: attrs.includes('overnight_halted'),
            fractionalExtendedHours: attrs.includes('fractional_eh_enabled'),
        };
    }
    feedFor(session) {
        return session === 'overnight' || session === 'weekend' ? this.overnightFeed : this.dayFeed;
    }
    async getLatestQuotes(symbols, session) {
        if (symbols.length === 0)
            return {};
        const qs = new URLSearchParams({ symbols: symbols.join(','), feed: this.feedFor(session) });
        const body = (await this.request(DATA_BASE, `/v2/stocks/quotes/latest?${qs}`));
        const out = {};
        for (const [sym, q] of Object.entries(body?.quotes ?? {})) {
            out[sym] = { symbol: sym, bid: q['bp'] == null ? NaN : Number(q['bp']), ask: q['ap'] == null ? NaN : Number(q['ap']), bidSize: n(q['bs']), askSize: n(q['as']), t: Date.parse(String(q['t'])) };
        }
        return out;
    }
    async getRegularCloses(symbols, date) {
        if (symbols.length === 0)
            return {};
        const start = new Date(`${date}T00:00:00Z`);
        start.setUTCDate(start.getUTCDate() - 7);
        const qs = new URLSearchParams({ symbols: symbols.join(','), timeframe: '1Day', start: start.toISOString(), feed: this.dayFeed, limit: '1000' });
        const body = (await this.request(DATA_BASE, `/v2/stocks/bars?${qs}`));
        const out = {};
        for (const [sym, bars] of Object.entries(body?.bars ?? {})) {
            const bar = bars.find((b) => etParts(Date.parse(String(b['t']))).date === date);
            if (bar && n(bar['c']) > 0)
                out[sym] = n(bar['c']);
        }
        return out;
    }
    async submitLimitSell(req) {
        const o = (await this.trading('/v2/orders', {
            method: 'POST',
            body: {
                symbol: req.symbol,
                qty: decimalString(req.qty),
                side: 'sell',
                type: 'limit',
                time_in_force: 'day',
                limit_price: decimalString(req.limitPrice, 4),
                extended_hours: req.extendedHours,
                client_order_id: req.clientOrderId,
            },
        }));
        return toOrder(o);
    }
    async getOrderByClientId(clientOrderId) {
        const qs = new URLSearchParams({ client_order_id: clientOrderId });
        const o = (await this.trading(`/v2/orders:by_client_order_id?${qs}`, { allow404: true }));
        return o ? toOrder(o) : null;
    }
    async getBuyingPower() {
        const account = await this.trading('/v2/account');
        const value = Number(account['buying_power']);
        if (!Number.isFinite(value) || value < 0 || account['trading_blocked'] === true)
            throw new BrokerError('buying power unavailable or trading blocked');
        return value;
    }
    async getDailyLoss() {
        const account = await this.trading('/v2/account');
        const equity = Number(account['equity']), previous = Number(account['last_equity']);
        if (account['equity'] == null || account['last_equity'] == null || !Number.isFinite(equity) || !Number.isFinite(previous))
            throw new BrokerError('account loss state unavailable');
        // Alpaca documents last_equity as 16:00 ET on balance_asof. Query activity
        // creation times strictly after that snapshot, not midnight of its date:
        // pre-baseline deposits are already included in last_equity.
        const baselineDate = regularCloseBefore((this.opts.now ?? Date.now)());
        if (account['balance_asof'] !== baselineDate)
            throw new BrokerError('account loss baseline is stale or unavailable');
        const baseline = localOccurrence(baselineDate, 16 * 60, 'America/New_York', 'first');
        if (baseline === null)
            throw new BrokerError('account loss baseline time unavailable');
        const after = new Date(baseline).toISOString();
        let flows = 0, token;
        const cashTypes = new Set(['CSD', 'CSW', 'JNLC', 'ACATC']);
        const incomeTypes = new Set(['FILL', 'DIV', 'DIVFEE', 'DIVNRA', 'DIVFT', 'DIVTXEX', 'INT', 'FEE', 'CFEE', 'CGD']);
        for (let page = 0; page < 10; page++) {
            const query = new URLSearchParams({ after, page_size: '100', direction: 'asc', ...(token ? { page_token: token } : {}) });
            const rows = await this.trading(`/v2/account/activities?${query}`);
            if (!Array.isArray(rows))
                throw new BrokerError('activity ledger unavailable');
            for (const row of rows) {
                if (row['created_at'] != null) {
                    const created = Date.parse(String(row['created_at']));
                    if (!Number.isFinite(created))
                        throw new BrokerError('activity creation time unavailable');
                    if (created <= baseline)
                        continue;
                }
                const type = String(row['activity_type']);
                if (cashTypes.has(type)) {
                    if (row['net_amount'] == null || !Number.isFinite(Number(row['net_amount'])))
                        throw new BrokerError('unresolved cash flow in loss calculation');
                    flows += Math.max(0, Number(row['net_amount']));
                }
                else if (!incomeTypes.has(type))
                    throw new BrokerError(`unresolved activity type ${type} in loss calculation`);
            }
            if (rows.length < 100)
                return Math.max(0, Math.ceil((previous + flows - equity) * 100) / 100);
            const next = String(rows.at(-1)?.['id'] ?? '');
            if (!next || next === token)
                throw new BrokerError('activity pagination is unresolved');
            token = next;
        }
        throw new BrokerError('activity history incomplete; new entries held');
    }
    async getConnectionHealth() {
        const expiresAt = this.opts.auth.type === 'oauth' ? this.opts.auth.expiresAt ?? null : null;
        if (expiresAt !== null && expiresAt <= (this.opts.now ?? Date.now)())
            return { connected: false, expiresAt, expiryKnown: true };
        const account = await this.trading('/v2/account');
        return { connected: account['status'] === 'ACTIVE' && account['trading_blocked'] === false && account['account_blocked'] === false, expiresAt, expiryKnown: expiresAt !== null };
    }
    async submitLimitBuy(req) {
        if (this.mode !== 'paper')
            throw new BrokerError('Gate live entries are disabled', 403);
        const order = await this.trading('/v2/orders', { method: 'POST', body: {
                symbol: req.symbol, qty: decimalString(req.qty), side: 'buy', type: 'limit',
                time_in_force: req.timeInForce, extended_hours: false,
                limit_price: decimalString(req.limitPrice, 2), client_order_id: req.clientOrderId,
            } });
        return toOrder(order);
    }
    async listOpenOrders() {
        const rows = (await this.trading('/v2/orders?status=open&limit=500&direction=desc'));
        return rows.map(toOrder);
    }
    async cancelOrder(orderId) {
        await this.trading(`/v2/orders/${encodeURIComponent(orderId)}`, { method: 'DELETE', allow404: true });
    }
}
//# sourceMappingURL=alpaca.js.map