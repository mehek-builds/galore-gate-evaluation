import { textToHtml } from './notify.js';
import { canonicalJson, newId } from './crypto.js';
import { sessionAt } from './sessions.js';
/** Persistent incidents never turn a failed delivery or an unknown exit into success. */
export class LifecycleWatch {
    store;
    gate;
    brokerFor;
    now;
    notifier;
    deliveryTimeoutMs;
    constructor(store, gate, brokerFor, now = Date.now, notifier = {}, deliveryTimeoutMs = 5000) {
        this.store = store;
        this.gate = gate;
        this.brokerFor = brokerFor;
        this.now = now;
        this.notifier = notifier;
        this.deliveryTimeoutMs = deliveryTimeoutMs;
    }
    async alert(account, rule, kind, details) {
        this.store.tx(() => {
            const existing = this.store.db.prepare('SELECT * FROM gate_incidents WHERE account_id=? AND rule_id IS ? AND kind=? AND resolved_at IS NULL ORDER BY opened_at DESC LIMIT 1').get(account, rule, kind);
            // A recurrence receives a new occurrence ID. Late acknowledgement of an old
            // notification therefore cannot consume the new occurrence's delivery.
            const id = existing ? String(existing['id']) : newId('incident');
            this.store.db.prepare("INSERT INTO gate_incidents(id,account_id,rule_id,kind,details,opened_at,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET details=excluded.details,updated_at=excluded.updated_at")
                .run(id, account, rule, kind, canonicalJson(details), this.now(), this.now());
            if (!existing)
                this.store.appendAudit({ accountId: account, ruleId: rule, kind: 'critical_incident', data: { incidentId: id, kind, ...details }, ts: this.now() });
            const delivery = JSON.parse(String(existing?.['delivery'] ?? '{}'));
            delivery['dashboard'] = 'persisted';
            if (!delivery['status'])
                delivery['status'] = 'queued';
            this.store.db.prepare('UPDATE gate_incidents SET delivery=? WHERE id=?').run(canonicalJson(delivery), id);
        });
    }
    deliveryTimer;
    delivering = false;
    deliveryStopped = true;
    startDeliveryWorker() {
        if (!this.deliveryStopped)
            return;
        this.deliveryStopped = false;
        const run = async () => { try {
            await this.flushDeliveries();
        }
        catch { }
        finally {
            if (!this.deliveryStopped) {
                this.deliveryTimer = setTimeout(run, 1000);
                this.deliveryTimer.unref();
            }
        } };
        this.deliveryTimer = setTimeout(run, 0);
        this.deliveryTimer.unref();
    }
    stopDeliveryWorker() { this.deliveryStopped = true; if (this.deliveryTimer)
        clearTimeout(this.deliveryTimer); this.deliveryTimer = undefined; }
    async bounded(work) {
        const controller = new AbortController();
        let timer;
        try {
            await Promise.race([Promise.resolve().then(() => work(controller.signal)), new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('notification delivery deadline exceeded')); }, this.deliveryTimeoutMs); })]);
        }
        finally {
            if (timer)
                clearTimeout(timer);
            controller.abort();
        }
    }
    /** Runs outside Runner.tick. Each channel has a deadline and each claim is durable. */
    async flushDeliveries() {
        if (this.delivering)
            return;
        this.delivering = true;
        try {
            const rows = this.store.db.prepare("SELECT id FROM gate_incidents WHERE resolved_at IS NULL AND (json_extract(delivery,'$.lastAttempt') IS NULL OR json_extract(delivery,'$.lastAttempt')<=?) ORDER BY opened_at LIMIT 20").all(this.now() - 60000);
            for (const candidate of rows) {
                const claim = this.store.tx(() => {
                    const row = this.store.db.prepare('SELECT * FROM gate_incidents WHERE id=? AND resolved_at IS NULL').get(String(candidate['id']));
                    if (!row)
                        return undefined;
                    const delivery = JSON.parse(String(row['delivery']));
                    if (Number(delivery.lastAttempt ?? 0) > this.now() - 60000)
                        return undefined;
                    delivery.lastAttempt = this.now();
                    delivery.status = 'sending';
                    this.store.db.prepare('UPDATE gate_incidents SET delivery=? WHERE id=?').run(canonicalJson(delivery), String(row['id']));
                    return { row, delivery };
                });
                if (!claim)
                    continue;
                const { row, delivery } = claim, member = this.store.getAccount(String(row['account_id'])), text = `Trading alert: ${row['kind']}. ${row['details']}. Check gate_status for current exposure and delivery status.`;
                if (member?.email && this.notifier.email && delivery.email !== 'sent')
                    try {
                        await this.bounded(signal => this.notifier.email(member.email, 'Trading protection alert', textToHtml(text), text, signal));
                        delivery.email = 'sent';
                    }
                    catch (e) {
                        delivery.email = `failed: ${e.message}`;
                    }
                if (member?.phone && this.notifier.sms && delivery.sms !== 'sent')
                    try {
                        await this.bounded(signal => this.notifier.sms(member.phone, text, signal));
                        delivery.sms = 'sent';
                    }
                    catch (e) {
                        delivery.sms = `failed: ${e.message}`;
                    }
                delivery.dashboard = 'persisted';
                delivery.status = String(delivery.email ?? '').startsWith('failed:') || String(delivery.sms ?? '').startsWith('failed:') ? 'retry_pending' : 'recorded';
                this.store.db.prepare('UPDATE gate_incidents SET delivery=? WHERE id=?').run(canonicalJson(delivery), String(row['id']));
            }
        }
        finally {
            this.delivering = false;
        }
    }
    async connection(account) {
        const now = this.now(), session = sessionAt(now), prior = this.store.db.prepare('SELECT * FROM gate_connections WHERE account_id=?').get(account);
        if (prior && now - Number(prior['checked_at']) < 60000 && prior['session'] === session && prior['connected'] === 1)
            return;
        const broker = this.brokerFor(account);
        if (!broker)
            return;
        let connected = false, expiresAt = null, expiryKnown = false, error;
        try {
            if (!broker.getConnectionHealth)
                throw new Error('Adapter has no connection-health contract');
            const h = await broker.getConnectionHealth();
            connected = h.connected;
            expiresAt = h.expiresAt;
            expiryKnown = h.expiryKnown;
            if (expiresAt !== null && !Number.isFinite(expiresAt)) {
                expiresAt = null;
                connected = false;
                error = 'Invalid broker expiry';
            }
            else if (expiresAt !== null && expiresAt <= now)
                connected = false;
        }
        catch (e) {
            error = e.message;
        }
        this.store.db.prepare('INSERT OR REPLACE INTO gate_connections(account_id,checked_at,session,connected,expires_at,expiry_known) VALUES(?,?,?,?,?,?)').run(account, now, session, connected ? 1 : 0, expiresAt, expiryKnown ? 1 : 0);
        if (!connected)
            await this.alert(account, null, 'broker_disconnected', { error: error ?? 'Broker rejected connection or known expiry reached', session, existingProtection: 'retained; broker availability required' });
        else
            this.store.db.prepare("UPDATE gate_incidents SET resolved_at=? WHERE account_id=? AND kind='broker_disconnected' AND resolved_at IS NULL").run(now, account);
        if (connected && expiresAt !== null && expiresAt - now <= 25 * 3600000)
            await this.alert(account, null, 'broker_connection_expiring', { expiresAt, warningLeadMs: expiresAt - now });
        else if (connected)
            this.store.db.prepare("UPDATE gate_incidents SET resolved_at=? WHERE account_id=? AND kind='broker_connection_expiring' AND resolved_at IS NULL").run(now, account);
    }
    async exits(account) {
        let positions;
        for (const rule of this.store.listRules(account)) {
            const state = this.store.getState(rule.id), orders = this.store.ordersForRule(rule.id), allocation = this.gate.entryAllocationForRule(account, rule.id);
            if (!allocation)
                continue;
            if (allocation.remaining <= 0 || rule.expiresAt - this.now() > 25 * 3600000) {
                this.store.db.prepare("UPDATE gate_incidents SET resolved_at=? WHERE account_id=? AND rule_id=? AND kind IN ('protection_expiring','protection_expired') AND resolved_at IS NULL").run(this.now(), account, rule.id);
            }
            if (allocation.remaining > 0 && rule.expiresAt - this.now() <= 25 * 3600000) {
                const expired = rule.expiresAt <= this.now();
                if (expired)
                    await this.gate.halt(account);
                if (expired)
                    this.store.db.prepare("UPDATE gate_incidents SET resolved_at=? WHERE account_id=? AND rule_id=? AND kind='protection_expiring' AND resolved_at IS NULL").run(this.now(), account, rule.id);
                await this.alert(account, rule.id, expired ? 'protection_expired' : 'protection_expiring', { remainingOwnedQty: allocation.remaining, expiresAt: rule.expiresAt, warningLeadMs: Math.max(0, rule.expiresAt - this.now()), action: 'Member must sign any extension or transition. No automatic liquidation or unsigned policy change.' });
            }
            if (!state.selling && !orders.length)
                continue;
            const failed = orders.filter(o => o.status === 'failed').length;
            const unresolved = orders.filter(o => ['submitting', 'open'].includes(o.status));
            const prior = this.store.db.prepare('SELECT * FROM gate_exit_checks WHERE rule_id=?').get(rule.id);
            if (!state.selling && !unresolved.length && (!orders.length || (prior?.['confirmed_at'] != null && Number(prior['order_seq']) === state.orderSeq)))
                continue;
            const since = state.sellingSince ?? Number(prior?.['started_at'] ?? orders[0]?.createdAt ?? this.now()), requested = (state.selling === 'user' || (!state.selling && orders.at(-1)?.trigger === 'user')) ? allocation.requestedRemaining : allocation.remaining;
            const remaining = requested ?? allocation.remaining;
            if (!prior || Number(prior['order_seq']) !== state.orderSeq)
                this.store.db.prepare('INSERT OR REPLACE INTO gate_exit_checks(rule_id,order_seq,started_at) VALUES(?,?,?)').run(rule.id, state.orderSeq, since);
            if (remaining <= 0 && unresolved.length === 0) {
                try {
                    if (!positions) {
                        const b = this.brokerFor(account);
                        if (!b)
                            throw new Error('Broker unavailable');
                        positions = await b.getPositions();
                    }
                    const actual = positions.find(p => p.symbol === rule.symbol), net = actual?.qty ?? 0;
                    const lots = this.store.db.prepare('SELECT filled_qty,rule_id FROM gate_entries WHERE account_id=? AND symbol=?').all(account, rule.symbol);
                    const expected = lots.reduce((sum, r) => sum + Math.max(0, Number(r['filled_qty']) - this.store.getState(String(r['rule_id'])).soldQty), 0);
                    if (!Number.isFinite(net) || actual?.side === 'short' || Math.abs(net - expected) > 1e-9)
                        throw new Error('Broker inventory has not confirmed the expected reduction');
                    this.store.db.prepare('UPDATE gate_exit_checks SET confirmed_at=?,broker_remaining=? WHERE rule_id=?').run(this.now(), net, rule.id);
                }
                catch (e) {
                    if (this.now() - since >= 10000) {
                        await this.gate.halt(account);
                        await this.alert(account, rule.id, 'exit_incomplete', { remainingOwnedQty: allocation.remaining, confirmationError: e.message, ageMs: this.now() - since });
                    }
                    continue;
                }
                this.store.db.prepare("UPDATE gate_incidents SET resolved_at=? WHERE account_id=? AND rule_id=? AND kind='exit_incomplete' AND resolved_at IS NULL").run(this.now(), account, rule.id);
                continue;
            }
            if (failed >= 2 || this.now() - since >= 10000) {
                // Halt fresh risk, keep the independently signed protection and unknown
                // reservations. A price floor or outage must not be bypassed to claim flat.
                await this.gate.halt(account);
                await this.alert(account, rule.id, 'exit_incomplete', { remainingOwnedQty: allocation.remaining, remainingRequestedQty: remaining, failedAttempts: failed, unresolvedOrders: unresolved.map(o => o.clientOrderId), ageMs: this.now() - since, policy: 'continue guarded protection; do not chase unknown fills or violate the signed floor' });
            }
        }
    }
}
//# sourceMappingURL=lifecycle.js.map