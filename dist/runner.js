import { randomUUID } from 'node:crypto';
import { evaluate, referencePrice } from './engine.js';
import { checkOrder } from './guard.js';
import { ladderPace, limitFor, planSlice, roundQty } from './ladder.js';
import { textToHtml } from './notify.js';
import { buildMorningReport } from './report.js';
import { etParts, isTradable, regularCloseBefore, sessionAt } from './sessions.js';
import { localParts } from './zoned-time.js';
const FAILURE_BACKOFF_MS = 30_000;
const RECENT_FAILED_MS = 15 * 60_000;
function nightKey(ms) {
    const { date, minuteOfDay } = etParts(ms);
    if (minuteOfDay < 16 * 60)
        return date;
    const d = new Date(`${date}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
}
export class Runner {
    deps;
    store;
    params;
    now;
    holder;
    leaseTtlMs;
    lastKind = new Map();
    lastFailure = new Map();
    closeCache = new Map();
    newsHeld = new Map();
    breakerCache = null;
    timer = null;
    running = false;
    constructor(deps) {
        this.deps = deps;
        this.store = deps.store;
        this.params = deps.params;
        this.now = deps.now ?? Date.now;
        this.holder = deps.holder ?? `monitor-${randomUUID()}`;
        this.leaseTtlMs = deps.leaseTtlMs ?? 15_000;
    }
    log(msg) {
        this.deps.log?.(msg);
    }
    audit(accountId, ruleId, kind, data) {
        this.store.appendAudit({ accountId, ruleId, kind, data, ts: this.now() });
    }
    auditOnChange(key, accountId, ruleId, kind, data) {
        const sig = `${kind}:${JSON.stringify(data)}`;
        if (this.lastKind.get(key) === sig)
            return;
        this.lastKind.set(key, sig);
        this.audit(accountId, ruleId, kind, data);
    }
    start() {
        if (this.timer)
            return;
        this.deps.onStart?.();
        const loop = async () => {
            try {
                await this.tick();
            }
            catch (e) {
                this.log(`tick failed: ${e.stack ?? e}`);
            }
            this.timer = setTimeout(loop, this.params.pollIntervalMs);
        };
        this.timer = setTimeout(loop, 0);
    }
    stop() {
        this.deps.onStop?.();
        if (this.timer)
            clearTimeout(this.timer);
        this.timer = null;
    }
    async tick() {
        if (this.running)
            return { ran: false, accounts: 0, decisions: {} };
        this.running = true;
        try {
            const now = this.now();
            if (!this.store.acquireLease('monitor', this.holder, this.leaseTtlMs, now))
                return { ran: false, accounts: 0, decisions: {} };
            const decisions = {};
            this.breakerCache = null;
            const ids = this.store.listAccountIds();
            let cursor = 0;
            const runAccount = async (id) => {
                try {
                    await this.deps.beforeAccount?.(id);
                    Object.assign(decisions, await this.tickAccount(id));
                }
                catch (e) {
                    this.auditOnChange(`acct:${id}:error`, id, null, 'broker_error', { error: e.message });
                }
                try {
                    await this.deps.afterAccount?.(id);
                }
                catch (e) {
                    this.log(`entry automation for ${id} failed: ${e.message}`);
                }
                try {
                    await this.maybeSendMorningReport(id);
                }
                catch (e) {
                    this.log(`report for ${id} failed: ${e.message}`);
                }
            };
            const workers = Math.min(ids.length, Math.max(1, Math.min(8, this.deps.accountConcurrency ?? 4)));
            await Promise.all(Array.from({ length: workers }, async () => { while (cursor < ids.length) {
                const id = ids[cursor++];
                await runAccount(id);
            } }));
            return { ran: true, accounts: ids.length, decisions };
        }
        finally {
            this.running = false;
        }
    }
    async tickAccount(accountId) {
        const decisions = {};
        const now = this.now();
        const session = sessionAt(now);
        const store = this.store;
        const liveRows = store.reconcilableOrders(accountId, now - RECENT_FAILED_MS);
        const rules = store.listRules(accountId, ['active']);
        if (rules.length === 0 && liveRows.length === 0)
            return decisions;
        const broker = this.deps.brokerFor(accountId);
        if (!broker) {
            this.auditOnChange(`acct:${accountId}:broker`, accountId, null, 'broker_error', { error: 'no broker connected' });
            return decisions;
        }
        this.lastKind.delete(`acct:${accountId}:broker`);
        await this.reconcile(accountId, broker, liveRows, now);
        let brokerOpenAll = [];
        try {
            brokerOpenAll = (await broker.listOpenOrders()).filter((o) => o.clientOrderId.startsWith('ns-'));
            this.adoptOrphans(accountId, brokerOpenAll, now);
        }
        catch (e) {
            this.auditOnChange(`acct:${accountId}:open`, accountId, null, 'broker_error', { error: `open orders: ${e.message}` });
        }
        for (const row of store.liveOrders(accountId)) {
            const r = store.getRule(row.ruleId);
            if (!r || r.status !== 'active')
                await this.cancelRow(broker, row, `rule is ${r?.status ?? 'missing'}`);
        }
        if (store.platformHalted()) {
            for (const row of store.liveOrders(accountId))
                await this.cancelRow(broker, row, 'platform halt');
            this.auditOnChange(`acct:${accountId}:halt`, accountId, null, 'platform_halt', {});
            return decisions;
        }
        this.lastKind.delete(`acct:${accountId}:halt`);
        const tradable = isTradable(session, this.params.weekendTradingEnabled) || (session === 'regular' && rules.some(r => r.sessions.includes('regular')));
        let positions = [];
        let quotes = {};
        let brokerOpen = [];
        if (rules.length > 0) {
            try {
                positions = await broker.getPositions();
                if (positions.some(p => !Number.isFinite(p.qty) || !Number.isFinite(p.qtyAvailable) || p.qty < 0 || p.qtyAvailable < 0 || p.qtyAvailable > p.qty + 1e-9))
                    throw new Error('invalid broker position quantities; protection retained while state is unknown');
                brokerOpen = (await broker.listOpenOrders()).filter((o) => o.clientOrderId.startsWith('ns-'));
            }
            catch (e) {
                this.auditOnChange(`acct:${accountId}:positions`, accountId, null, 'broker_error', { error: e.message });
                return decisions;
            }
            this.lastKind.delete(`acct:${accountId}:positions`);
            if (tradable) {
                const symbols = [...new Set([...rules.map((r) => r.symbol), ...this.params.indexSymbols])];
                try {
                    quotes = await broker.getLatestQuotes(symbols, session);
                }
                catch (e) {
                    this.auditOnChange(`acct:${accountId}:quotes`, accountId, null, 'broker_error', { error: `quotes: ${e.message}` });
                }
            }
        }
        const indexCloses = tradable && rules.length ? await this.indexCloses(broker, now) : {};
        const indexQuotes = this.params.indexSymbols.map((s) => quotes[s]).filter(Boolean);
        const slowed = (this.breakerCache ??= this.breakerSymbols(now));
        for (const rule of rules) {
            const state = store.getState(rule.id);
            const ownedRequest = this.deps.entryAllocationForRule?.(accountId, rule.id);
            if (!state.selling && (ownedRequest?.requestedRemaining ?? 0) > 0 && rule.sessions.includes(session)) {
                state.selling = 'user';
                state.sellingSince = ownedRequest?.requestedAt ?? now;
            }
            let newsHold = false;
            if (this.deps.newsHold && state.softBreachSince !== null && !state.selling) {
                if (!this.newsHeld.has(rule.id)) {
                    try {
                        this.newsHeld.set(rule.id, await this.deps.newsHold(rule.symbol, state.softBreachSince));
                    }
                    catch { }
                }
                newsHold = this.newsHeld.get(rule.id) ?? false;
            }
            const { decision, nextState } = evaluate({
                rule, state, now, session, quote: quotes[rule.symbol], indexQuotes, indexRefCloses: indexCloses, newsHold, params: this.params,
            });
            if (nextState.softBreachSince === null)
                this.newsHeld.delete(rule.id);
            decisions[rule.id] = decision.kind;
            store.saveState(nextState);
            if ('ref' in decision)
                store.recordObservation(rule.id, nightKey(now), decision.ref, now);
            const key = `rule:${rule.id}`;
            switch (decision.kind) {
                case 'expire':
                    store.endRule(rule.id, 'expired', 'mandate reached its expiry', now);
                    await this.cancelRuleOrders(accountId, broker, rule.id, 'rule expired');
                    break;
                case 'off_session':
                    this.auditOnChange(key, accountId, rule.id, 'off_session', { session, reason: decision.reason });
                    await this.cancelRuleOrders(accountId, broker, rule.id, `left protected sessions (${session})`);
                    break;
                case 'no_data':
                    this.auditOnChange(key, accountId, rule.id, 'no_data', { reason: decision.reason });
                    break;
                case 'watch':
                    this.auditOnChange(key, accountId, rule.id, 'watching', { note: decision.note.replace(/\d+s/, 'Ns') });
                    break;
                case 'inactive':
                    break;
                case 'sell':
                    this.audit(accountId, rule.id, 'trigger', { trigger: decision.trigger, ref: decision.ref, reason: decision.reason, quote: quotes[rule.symbol], session });
                    this.lastKind.delete(key);
                    this.breakerCache = this.breakerSymbols(now);
                    await this.ladderStep(accountId, broker, rule, nextState, quotes[rule.symbol], positions, brokerOpen, session, now, this.breakerCache.has(rule.symbol));
                    break;
                case 'continue_selling':
                    await this.ladderStep(accountId, broker, rule, nextState, quotes[rule.symbol], positions, brokerOpen, session, now, (this.breakerCache ?? slowed).has(rule.symbol));
                    break;
            }
        }
        return decisions;
    }
    breakerSymbols(now) {
        const p = this.params;
        const out = new Set();
        for (const [symbol, st] of Object.entries(this.store.symbolTriggerStats(now - p.breakerWindowMs))) {
            if (st.rules >= p.breakerMinRules && (st.triggered / st.rules) * 100 >= p.breakerSharePct)
                out.add(symbol);
        }
        return out;
    }
    async indexCloses(broker, now) {
        const date = regularCloseBefore(now);
        const cacheKey = `${broker.name}:${broker.mode}:${date}`;
        const hit = this.closeCache.get(cacheKey);
        if (hit && Object.keys(hit).length === this.params.indexSymbols.length)
            return hit;
        try {
            const closes = await broker.getRegularCloses(this.params.indexSymbols, date);
            this.closeCache.set(cacheKey, closes);
            return closes;
        }
        catch {
            return hit ?? {};
        }
    }
    async getAsset(broker, symbol) {
        return broker.getAsset(symbol);
    }
    async reconcile(accountId, broker, rows, now) {
        for (const row of rows) {
            let bo;
            try {
                bo = await broker.getOrderByClientId(row.clientOrderId);
            }
            catch (e) {
                this.auditOnChange(`order:${row.clientOrderId}:sync`, accountId, row.ruleId, 'broker_error', { error: `order sync: ${e.message}` });
                continue;
            }
            if (!bo) {
                this.auditOnChange(`order:${row.clientOrderId}:missing`, accountId, row.ruleId, 'order_submit_uncertain', { clientOrderId: row.clientOrderId, reason: 'broker order lookup is unresolved; reservation retained' });
                continue;
            }
            this.applyBrokerOrder(accountId, row, bo, now);
        }
    }
    adoptOrphans(accountId, open, now) {
        for (const bo of open) {
            const row = this.store.getOrder(bo.clientOrderId);
            if (row) {
                if (row.status !== 'open' && row.status !== 'submitting')
                    this.applyBrokerOrder(accountId, row, bo, now);
                continue;
            }
            const ruleId = bo.clientOrderId.slice(3, bo.clientOrderId.lastIndexOf('-'));
            const rule = this.store.getRule(ruleId);
            if (!rule || rule.accountId !== accountId || !rule.mandateId)
                continue;
            this.store.insertOrder({
                clientOrderId: bo.clientOrderId, ruleId, mandateId: rule.mandateId, accountId, symbol: bo.symbol, qty: bo.qty,
                limitPrice: bo.limitPrice ?? 0, status: 'submitting', trigger: this.store.getState(ruleId).selling ?? 'hard', createdAt: bo.submittedAt || now,
            });
            const seq = Number(bo.clientOrderId.slice(bo.clientOrderId.lastIndexOf('-') + 1));
            const st = this.store.getState(ruleId);
            if (Number.isFinite(seq) && seq > st.orderSeq)
                this.store.saveState({ ...st, orderSeq: seq });
            this.audit(accountId, ruleId, 'order_adopted', { clientOrderId: bo.clientOrderId, status: bo.rawStatus });
            this.applyBrokerOrder(accountId, this.store.getOrder(bo.clientOrderId), bo, now);
        }
    }
    applyBrokerOrder(accountId, row, bo, now) {
        if (bo.clientOrderId !== row.clientOrderId || bo.symbol !== row.symbol || bo.side !== 'sell' ||
            !Number.isFinite(bo.qty) || bo.qty !== row.qty || !Number.isFinite(bo.filledQty) ||
            bo.filledQty < 0 || bo.filledQty > row.qty + 1e-9 ||
            (bo.filledQty > 0 && (bo.filledAvgPrice === null || !Number.isFinite(bo.filledAvgPrice) || bo.filledAvgPrice <= 0))) {
            this.auditOnChange(`order:${row.clientOrderId}:invalid`, accountId, row.ruleId, 'broker_error', { clientOrderId: row.clientOrderId, error: 'broker order identity or fill data mismatch; reservation retained' });
            return;
        }
        if (bo.filledQty < row.filledQty - 1e-9)
            return;
        const shortFilled = bo.status === 'filled' && bo.filledQty + 1e-9 < row.qty;
        const status = shortFilled ? 'unknown' : bo.status;
        const closed = row.status === 'filled' || row.status === 'canceled' || row.status === 'expired' || row.status === 'rejected' || row.status === 'unknown';
        if (closed && bo.status === 'open')
            return;
        const delta = roundQty(bo.filledQty - row.filledQty);
        if (delta > 0) {
            const state = this.store.getState(row.ruleId);
            state.soldQty = roundQty(state.soldQty + delta);
            this.store.saveState(state);
            const prevNotional = row.filledQty * (row.filledAvgPrice ?? 0);
            const price = bo.filledAvgPrice !== null ? (bo.filledQty * bo.filledAvgPrice - prevNotional) / delta : null;
            this.audit(accountId, row.ruleId, 'fill', { clientOrderId: row.clientOrderId, qty: delta, price: price !== null ? Math.round(price * 1e4) / 1e4 : null, totalFilled: bo.filledQty });
        }
        if (status !== row.status || delta !== 0 || row.brokerOrderId !== bo.id) {
            this.store.updateOrder(row.clientOrderId, { status, brokerOrderId: bo.id, filledQty: bo.filledQty, filledAvgPrice: bo.filledAvgPrice }, now);
            if (status !== 'open' && status !== 'filled') {
                this.audit(accountId, row.ruleId, 'order_closed', { clientOrderId: row.clientOrderId, status: bo.rawStatus, filledQty: bo.filledQty });
            }
        }
        if (shortFilled) {
            this.auditOnChange(`order:${row.clientOrderId}:shortfill`, accountId, row.ruleId, 'broker_error', { clientOrderId: row.clientOrderId, error: 'filled status reported fewer shares than the order; booked fill kept and remainder reserved' });
            this.store.db.prepare('UPDATE gate_mandates SET halted=1 WHERE account_id=?').run(accountId);
            this.audit(accountId, row.ruleId, 'gate_entries_halted', { protection: 'existing signed Night Stop exits remain active' });
        }
    }
    async cancelRow(broker, row, reason) {
        const now = this.now();
        try {
            let bo = row.brokerOrderId ? null : await broker.getOrderByClientId(row.clientOrderId);
            const id = row.brokerOrderId ?? bo?.id;
            if (!id) {
                if (row.status === 'submitting') {
                    this.auditOnChange(`order:${row.clientOrderId}:unresolved`, row.accountId, row.ruleId, 'cancel_pending', { clientOrderId: row.clientOrderId, reason: 'order not yet visible at the broker; will cancel when it appears' });
                    return false;
                }
                return true;
            }
            await broker.cancelOrder(id);
            bo = await broker.getOrderByClientId(row.clientOrderId);
            if (bo)
                this.applyBrokerOrder(row.accountId, this.store.getOrder(row.clientOrderId), bo, now);
            this.audit(row.accountId, row.ruleId, 'order_cancel_requested', { clientOrderId: row.clientOrderId, reason, status: bo?.rawStatus ?? 'unknown' });
            return bo !== null && ['filled', 'canceled', 'rejected', 'expired'].includes(bo.status);
        }
        catch (e) {
            this.audit(row.accountId, row.ruleId, 'cancel_failed', { clientOrderId: row.clientOrderId, error: e.message });
            return false;
        }
    }
    async cancelRuleOrders(accountId, broker, ruleId, reason) {
        let canceled = 0;
        const failed = [];
        for (const row of this.store.liveOrders(accountId).filter((o) => o.ruleId === ruleId)) {
            if (await this.cancelRow(broker, row, reason))
                canceled++;
            else
                failed.push(row.clientOrderId);
        }
        return { canceled, failed };
    }
    async killRule(accountId, ruleId, reason = 'killed by user') {
        const rule = this.store.getRule(ruleId);
        if (!rule || rule.accountId !== accountId)
            throw new Error('No such protection on this account.');
        const killed = this.store.endRule(ruleId, 'killed', reason, this.now());
        const broker = this.deps.brokerFor(accountId);
        if (!broker) {
            const pending = this.store.liveOrders(accountId).filter((o) => o.ruleId === ruleId).map((o) => o.clientOrderId);
            return { killed, canceled: 0, failed: pending };
        }
        return { killed, ...(await this.cancelRuleOrders(accountId, broker, ruleId, reason)) };
    }
    async killAll(accountId, reason = 'kill all by user') {
        const results = {};
        for (const r of this.store.listRules(accountId, ['active', 'pending']))
            results[r.id] = await this.killRule(accountId, r.id, reason);
        const broker = this.deps.brokerFor(accountId);
        if (broker)
            for (const row of this.store.liveOrders(accountId))
                await this.cancelRow(broker, row, reason);
        return results;
    }
    async ladderStep(accountId, broker, rule, state, quote, positions, brokerOpen, session, now, slowed = false) {
        const store = this.store;
        const live = store.liveOrders(accountId).filter((o) => o.ruleId === rule.id);
        let canceledAny = false;
        for (const row of live) {
            if (now - row.createdAt >= this.params.repriceIntervalMs && row.status === 'open') {
                const rpNow = referencePrice(quote, now, this.params);
                if (quote && 'ref' in rpNow && limitFor(quote, rule.floorMin, this.params).limitPrice === row.limitPrice)
                    return;
                const done = await this.cancelRow(broker, row, 're-price');
                if (!done)
                    return;
                canceledAny = true;
            }
            else
                return;
        }
        if (store.liveOrders(accountId).some((o) => o.ruleId === rule.id))
            return;
        if (canceledAny) {
            try {
                positions = await broker.getPositions();
            }
            catch (e) {
                this.auditOnChange(`rule:${rule.id}:positions`, accountId, rule.id, 'broker_error', { error: e.message });
                return;
            }
        }
        if (brokerOpen.some((o) => o.clientOrderId.startsWith(`ns-${rule.id}-`) && o.status === 'open' && !live.some((l) => l.clientOrderId === o.clientOrderId))) {
            this.auditOnChange(`rule:${rule.id}:orphan`, accountId, rule.id, 'order_blocked', { violations: ['broker shows an open order for this rule that Night Stop did not expect'] });
            return;
        }
        const fresh = this.store.getState(rule.id);
        state.soldQty = fresh.soldQty;
        state.orderSeq = Math.max(state.orderSeq, fresh.orderSeq);
        const position = positions.find((p) => p.symbol === rule.symbol && p.side === 'long');
        const posQty = position?.qty ?? 0;
        const allocation = this.deps.entryAllocationForRule?.(accountId, rule.id);
        if (state.selling === 'user' && allocation?.requestedRemaining === 0) {
            this.deps.finishReduction?.(rule.id);
            state.selling = null;
            state.sellingSince = null;
            store.saveState(state);
            if (allocation.remaining > 0)
                return;
        }
        const protectedLeft = Math.min(rule.qty === null ? posQty : roundQty(rule.qty - state.soldQty), allocation?.remaining ?? Infinity, state.selling === 'user' ? (allocation?.requestedRemaining ?? Infinity) : Infinity);
        if (!(protectedLeft > 0) && allocation?.pending)
            return;
        if (!(posQty > 0) || !(roundQty(protectedLeft) > 0)) {
            let reason = state.soldQty > 0 ? `sold ${state.soldQty} shares` : 'position no longer held';
            if (state.soldQty > 0 && !(posQty > 0) && rule.qty !== null && state.soldQty < rule.qty)
                reason += '; the rest of the position is no longer held';
            store.endRule(rule.id, 'completed', reason, now);
            return;
        }
        const remaining = roundQty(Math.min(protectedLeft, position?.qtyAvailable ?? 0));
        if (!(remaining > 0)) {
            this.auditOnChange(`rule:${rule.id}:reserved`, accountId, rule.id, 'order_blocked', { violations: [`all ${posQty} ${rule.symbol} shares are reserved by another open order`] });
            return;
        }
        const rp = referencePrice(quote, now, this.params);
        if (!quote || !('ref' in rp) || quote.symbol !== rule.symbol) {
            this.auditOnChange(`rule:${rule.id}`, accountId, rule.id, 'no_data', { reason: 'ref' in rp ? 'no quote' : rp.reason });
            return;
        }
        const lastFail = this.lastFailure.get(rule.id);
        if (lastFail && now - lastFail < FAILURE_BACKOFF_MS)
            return;
        if (slowed)
            this.auditOnChange(`rule:${rule.id}:breaker`, accountId, rule.id, 'circuit_breaker', { symbol: rule.symbol, note: 'many protections on this stock triggered at once; selling slowly' });
        else
            this.lastKind.delete(`rule:${rule.id}:breaker`);
        const sinceSale = state.sellingSince ?? 0;
        const closed = store
            .ordersForRule(rule.id)
            .filter((o) => o.createdAt >= sinceSale && o.status !== 'open' && o.status !== 'submitting')
            .sort((a, b) => a.updatedAt - b.updatedAt);
        const last = closed[closed.length - 1];
        const pace = ladderPace({
            ruleId: rule.id,
            trigger: state.selling ?? 'hard',
            sellingSince: state.sellingSince,
            lastClosed: last ? { seq: Number(last.clientOrderId.slice(last.clientOrderId.lastIndexOf('-') + 1)), filledQty: last.filledQty, closedAt: last.updatedAt } : undefined,
            now,
            params: this.params,
            slowed,
        });
        if (pace) {
            this.auditOnChange(`rule:${rule.id}:pace`, accountId, rule.id, 'ladder_wait', { reason: pace.reason });
            return;
        }
        this.lastKind.delete(`rule:${rule.id}:pace`);
        let asset;
        try {
            asset = await this.getAsset(broker, rule.symbol);
        }
        catch (e) {
            this.auditOnChange(`rule:${rule.id}:asset`, accountId, rule.id, 'broker_error', { error: `asset: ${e.message}` });
            return;
        }
        if (!asset.tradable || (session === 'overnight' && (!asset.overnightTradable || asset.overnightHalted))) {
            const reason = !asset.tradable ? 'not tradable' : asset.overnightHalted ? 'halted overnight' : 'not eligible for overnight trading';
            this.auditOnChange(`rule:${rule.id}:elig`, accountId, rule.id, 'not_eligible', { reason, session });
            return;
        }
        const plan = planSlice({
            quote,
            floorMin: rule.floorMin,
            protectedQty: rule.qty ?? roundQty(posQty + state.soldQty),
            remainingQty: remaining,
            fractionalAllowed: asset.fractionalExtendedHours,
            params: this.params,
            slowed,
        });
        if (!plan.ok) {
            if (/fractional remainder/.test(plan.reason))
                store.endRule(rule.id, 'completed', plan.reason, now);
            else if (plan.waiting)
                this.auditOnChange(`rule:${rule.id}:plan`, accountId, rule.id, 'ladder_wait', { reason: plan.reason.replace(/[\d.]+ shares/, 'N shares') });
            else
                this.auditOnChange(`rule:${rule.id}:plan`, accountId, rule.id, 'order_blocked', { violations: [plan.reason] });
            return;
        }
        const seq = state.orderSeq + 1;
        const req = {
            symbol: rule.symbol,
            qty: plan.qty,
            limitPrice: plan.limitPrice,
            clientOrderId: `ns-${rule.id}-${seq}`,
            extendedHours: true,
        };
        const mandate = rule.mandateId ? store.getMandate(rule.mandateId) : undefined;
        let sendPosition;
        try {
            sendPosition = (await broker.getPositions()).find(p => p.symbol === rule.symbol && p.side === 'long');
        }
        catch (e) {
            this.auditOnChange(`rule:${rule.id}:final-position`, accountId, rule.id, 'broker_error', { error: e.message });
            return;
        }
        const sendNow = this.now();
        if (!('ref' in referencePrice(quote, sendNow, this.params)))
            return;
        const violations = checkOrder(req, {
            rule: store.getRule(rule.id),
            mandate,
            position: sendPosition,
            openOrdersForRule: brokerOpen.filter((o) => o.clientOrderId.startsWith(`ns-${rule.id}-`) && o.status === 'open' && !live.some((l) => l.clientOrderId === o.clientOrderId)),
            soldQty: state.soldQty,
            acquiredRemaining: (() => { const a = this.deps.entryAllocationForRule?.(accountId, rule.id); return a ? Math.min(a.remaining, state.selling === 'user' ? (a.requestedRemaining ?? Infinity) : Infinity) : undefined; })(),
            session: sessionAt(sendNow),
            weekendTradingEnabled: this.params.weekendTradingEnabled,
            platformHalted: store.platformHalted(),
            now: sendNow,
        });
        if (violations.length) {
            this.auditOnChange(`rule:${rule.id}:guard`, accountId, rule.id, 'order_blocked', { violations, order: req });
            return;
        }
        if (!store.acquireLease('monitor', this.holder, this.leaseTtlMs, this.now()))
            return;
        state.orderSeq = seq;
        store.saveState(state);
        store.insertOrder({
            clientOrderId: req.clientOrderId, ruleId: rule.id, mandateId: mandate.id, accountId, symbol: req.symbol,
            qty: req.qty, limitPrice: req.limitPrice, status: 'submitting', trigger: state.selling ?? 'hard', createdAt: now,
        });
        try {
            const bo = await broker.submitLimitSell(req);
            this.audit(accountId, rule.id, 'order_placed', { ...req, mandateId: mandate.id, thin: plan.thin, atFloorMin: plan.atFloorMin, capped: plan.capped, slowed, bid: quote.bid, ask: quote.ask, session });
            this.applyBrokerOrder(accountId, store.getOrder(req.clientOrderId), bo, now);
            this.lastFailure.delete(rule.id);
            const after = store.getRule(rule.id);
            if (!after || after.status !== 'active')
                await this.cancelRow(broker, store.getOrder(req.clientOrderId), `rule became ${after?.status ?? 'missing'} during submit`);
        }
        catch (e) {
            const status = e.status;
            this.lastFailure.set(rule.id, now);
            if (status !== undefined && status >= 400 && status < 500) {
                store.updateOrder(req.clientOrderId, { status: 'failed' }, now);
                this.audit(accountId, rule.id, 'order_failed', { clientOrderId: req.clientOrderId, error: e.message });
            }
            else {
                this.audit(accountId, rule.id, 'order_submit_uncertain', { clientOrderId: req.clientOrderId, error: e.message });
            }
        }
    }
    async latestPricesForSales(accountId, since, now) {
        const symbols = [...new Set(this.store.listRules(accountId).filter((r) => this.store.ordersForRule(r.id).some((o) => o.filledQty > 0 && o.updatedAt >= since)).map((r) => r.symbol))];
        const broker = symbols.length ? this.deps.brokerFor(accountId) : undefined;
        if (!broker)
            return {};
        try {
            const quotes = await broker.getLatestQuotes(symbols, sessionAt(now));
            const out = {};
            for (const s of symbols) {
                const rp = referencePrice(quotes[s], now, this.params);
                if ('ref' in rp)
                    out[s] = quotes[s].bid;
            }
            return out;
        }
        catch {
            return {};
        }
    }
    async maybeSendMorningReport(accountId, force = false) {
        const account = this.store.getAccount(accountId);
        if (!account)
            return undefined;
        const now = this.now();
        const local = localParts(now, account.tz);
        if (!force && (local.minute < 6 * 60 + 30 || local.minute > 11 * 60))
            return undefined;
        if (!force && this.store.getReport(accountId, local.date))
            return undefined;
        const last = this.store.getReport(accountId);
        const since = last && last.date !== local.date ? last.createdAt : now - 24 * 3_600_000;
        const hasRules = this.store.listRules(accountId).length > 0;
        if (!hasRules)
            return undefined;
        const body = buildMorningReport(this.store, { accountId, since, until: now + 1, latestPrices: await this.latestPricesForSales(accountId, since, now) });
        this.store.saveReport(accountId, local.date, body, now);
        const delivery = {};
        const n = this.deps.notifier;
        if (n?.email && account.email) {
            try {
                await n.email(account.email, `Night Stop: your morning report (${local.date})`, textToHtml(body), body);
                delivery['email'] = 'sent';
            }
            catch (e) {
                delivery['email'] = `failed: ${e.message}`;
            }
        }
        if (n?.sms && account.phone) {
            try {
                await n.sms(account.phone, body);
                delivery['sms'] = 'sent';
            }
            catch (e) {
                delivery['sms'] = `failed: ${e.message}`;
            }
        }
        this.store.setReportDelivery(accountId, local.date, delivery);
        this.audit(accountId, null, 'report_built', { date: local.date, delivery });
        return body;
    }
}
//# sourceMappingURL=runner.js.map