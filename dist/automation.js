import { z } from 'zod';
import { gateIntentSchema } from './gate.js';
import { referencePrice } from './engine.js';
import { canonicalJson, newId, sha256 } from './crypto.js';
import { sessionAt } from './sessions.js';
import { localOccurrence, localParts } from './zoned-time.js';
import { withDraftQuota } from './draft-quota.js';
const money = z.number().finite().min(1).max(1000000);
const templateSchema = z.object({ symbol: z.string().regex(/^[A-Z]{1,5}(\.[A-Z])?$/), qty: z.number().int().positive().optional(), notionalUsd: money.optional(), limitPrice: money, softLine: money, stopPrice: money, floorMin: money }).strict();
const zone = z.string().refine(s => { try {
    new Intl.DateTimeFormat('en-US', { timeZone: s });
    return true;
}
catch {
    return false;
} }, 'IANA time zone required');
export const automationSchema = z.object({
    template: templateSchema, expiresAt: z.number().int().positive(), maxOccurrences: z.number().int().min(1).max(100),
    condition: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('price_below'), threshold: money, holdMs: z.number().int().min(0).max(86400000) }).strict(),
        z.object({ kind: z.literal('price_above'), threshold: money, holdMs: z.number().int().min(0).max(86400000) }).strict(),
        z.object({ kind: z.literal('at_time'), at: z.number().int().positive(), maxDelayMs: z.number().int().min(1000).max(86400000) }).strict(),
        z.object({ kind: z.literal('daily'), timeZone: zone, minuteOfDay: z.number().int().min(0).max(1439), weekdays: z.array(z.number().int().min(0).max(6)).min(1), fold: z.enum(['first', 'second']), gap: z.literal('skip'), maxDelayMs: z.number().int().min(1000).max(86400000) }).strict(),
    ]),
}).strict();
export class OrderAutomations {
    store;
    gate;
    brokerFor;
    params;
    now;
    constructor(store, gate, brokerFor, params, now = Date.now) {
        this.store = store;
        this.gate = gate;
        this.brokerFor = brokerFor;
        this.params = params;
        this.now = now;
        store.db.exec(`CREATE TABLE IF NOT EXISTS gate_automations(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,agent TEXT NOT NULL,mandate_id TEXT NOT NULL,
   parent_hash TEXT NOT NULL,card TEXT NOT NULL,card_hash TEXT NOT NULL,status TEXT NOT NULL,signed_by TEXT,state TEXT NOT NULL DEFAULT '{}')`);
    }
    draft(account, agent, mandateId, raw) {
        const rule = automationSchema.parse(raw), parent = this.store.db.prepare('SELECT card,card_hash,status FROM gate_mandates WHERE id=? AND account_id=?').get(mandateId, account);
        if (!parent || parent['status'] !== 'active')
            throw new Error('Active account mandate required');
        const permissions = JSON.parse(String(parent['card']));
        if (!permissions.agents.includes(agent))
            throw new Error('Agent is not covered by this mandate');
        if (rule.expiresAt <= this.now() || rule.expiresAt > permissions.expiresAt)
            throw new Error('Automation expiry must fit the signed mandate');
        if (!gateIntentSchema.safeParse({ ...rule.template, mandateId, eventId: 'draft', validUntil: this.now() + 60000 }).success)
            throw new Error('Exact supported entry template required');
        return withDraftQuota(this.store, account, this.now(), () => {
            const id = newId('auto'), card = canonicalJson({ account, agent, mandateId, parentHash: parent['card_hash'], ...rule }), cardHash = sha256(card);
            this.store.db.prepare("INSERT INTO gate_automations(id,account_id,agent,mandate_id,parent_hash,card,card_hash,status) VALUES(?,?,?,?,?,?,?,'pending')").run(id, account, agent, mandateId, String(parent['card_hash']), card, cardHash);
            return { automationId: id, cardHash, card: JSON.parse(card), status: 'pending' };
        });
    }
    sign(account, id, hash, actor, kind) {
        if (kind !== 'member')
            throw new Error('Only a member can sign an automated strategy');
        const row = this.store.db.prepare('SELECT * FROM gate_automations WHERE id=? AND account_id=?').get(id, account);
        if (!row || row['status'] !== 'pending' || row['card_hash'] !== hash || sha256(String(row['card'])) !== hash)
            throw new Error('Exact pending automation card required');
        const parent = this.store.db.prepare('SELECT card_hash FROM gate_mandates WHERE id=? AND account_id=?').get(String(row['mandate_id']), account);
        if (parent?.['card_hash'] !== row['parent_hash'])
            throw new Error('Parent mandate changed');
        const active = this.store.db.prepare("SELECT COUNT(*) AS n FROM gate_automations WHERE account_id=? AND status='active'").get(account);
        if (Number(active['n']) >= 20)
            throw new Error('Account active automation limit reached');
        this.store.db.prepare("UPDATE gate_automations SET status='active',signed_by=? WHERE id=? AND status='pending'").run(actor, id);
        return { automationId: id, status: 'active' };
    }
    list(account) { return this.store.db.prepare('SELECT id,agent,mandate_id,status,card,card_hash,state FROM gate_automations WHERE account_id=?').all(account); }
    stop(account, id, agent, member = false) {
        const row = this.store.db.prepare('SELECT agent FROM gate_automations WHERE id=? AND account_id=?').get(id, account);
        if (!row || (!member && row['agent'] !== agent))
            throw new Error('No such owned automation');
        this.store.db.prepare("UPDATE gate_automations SET status='stopped' WHERE id=?").run(id);
        return { stopped: true, protectionPreserved: true };
    }
    async tick(account) {
        if (this.store.platformHalted())
            return;
        const rows = this.store.db.prepare("SELECT a.* FROM gate_automations a JOIN gate_mandates m ON m.id=a.mandate_id AND m.account_id=a.account_id WHERE a.account_id=? AND a.status='active' AND m.status='active' AND m.halted=0").all(account).filter(row => {
            const parent = this.store.db.prepare('SELECT card FROM gate_mandates WHERE id=?').get(String(row['mandate_id']));
            return JSON.parse(String(parent['card'])).expiresAt > this.now() && (!String(row['agent']).startsWith('key_') || this.store.apiKeyActive(String(row['agent'])));
        });
        // False predicates also use broker capacity. Batch every signed price watcher
        // into one read per account tick; the exit lane already ran before this hook.
        let quotes = {};
        if (sessionAt(this.now()) === 'regular') {
            const symbols = [...new Set(rows.filter(row => Number(JSON.parse(String(row['card'])).expiresAt) > this.now()).map(row => JSON.parse(String(row['card']))).filter(card => card.condition.kind.startsWith('price_')).map(card => String(card.template.symbol)))];
            if (symbols.length) {
                const broker = this.brokerFor(account);
                if (!broker)
                    return;
                quotes = await broker.getLatestQuotes(symbols, 'regular');
            }
        }
        for (const row of rows) {
            try {
                await this.evaluate(account, row, quotes);
            }
            catch (e) {
                this.store.appendAudit({ accountId: account, ruleId: null, kind: 'automation_held', data: { automationId: row['id'], error: e.message }, ts: this.now() });
            }
        }
    }
    async evaluate(account, row, quotes) {
        const now = this.now(), data = JSON.parse(String(row['card'])), rule = automationSchema.parse({ template: data.template, expiresAt: data.expiresAt, maxOccurrences: data.maxOccurrences, condition: data.condition });
        if (sha256(String(row['card'])) !== row['card_hash'])
            throw new Error('Automation card changed');
        if (now >= rule.expiresAt) {
            this.store.db.prepare("UPDATE gate_automations SET status='expired' WHERE id=?").run(String(row['id']));
            return;
        }
        const entries = this.store.db.prepare('SELECT event_id,status FROM gate_entries WHERE account_id=?').all(account);
        const allocated = entries.filter(e => String(e['event_id']).startsWith(`${row['id']}:`));
        if (allocated.length >= rule.maxOccurrences) {
            if (allocated.every(e => ['filled', 'canceled', 'rejected', 'expired'].includes(String(e['status']))))
                this.store.db.prepare("UPDATE gate_automations SET status='allocated' WHERE id=?").run(String(row['id']));
            return;
        }
        if (sessionAt(now) !== 'regular')
            return; // no entry may leak into an unsupported session
        const state = JSON.parse(String(row['state']));
        const c = rule.condition;
        let occurrence, trigger;
        if (c.kind === 'price_below' || c.kind === 'price_above') {
            const q = quotes[rule.template.symbol];
            if (!q || q.symbol !== rule.template.symbol || !('ref' in referencePrice(q, now, this.params))) {
                state.breachSince = null;
                state.lastAt = now;
                this.store.db.prepare('UPDATE gate_automations SET state=? WHERE id=?').run(canonicalJson(state), String(row['id']));
                return;
            }
            const met = c.kind === 'price_below' ? q.ask > 0 && q.ask <= c.threshold : q.bid >= c.threshold;
            if (!met)
                state.breachSince = null;
            else if (state.breachSince == null || state.lastAt === undefined || now - state.lastAt > this.params.quoteFreshnessMs || now < state.lastAt)
                state.breachSince = now;
            state.lastAt = now;
            this.store.db.prepare('UPDATE gate_automations SET state=? WHERE id=?').run(canonicalJson(state), String(row['id']));
            if (!met || state.breachSince == null || now - state.breachSince < c.holdMs)
                return;
            occurrence = String(state.breachSince);
            trigger = { kind: c.kind === 'price_below' ? 'below' : 'above', threshold: c.threshold };
        }
        else if (c.kind === 'at_time') {
            if (now < c.at || now > c.at + c.maxDelayMs)
                return;
            occurrence = String(c.at);
        }
        else {
            const local = localParts(now, c.timeZone), weekday = new Date(`${local.date}T12:00:00Z`).getUTCDay();
            if (!c.weekdays.includes(weekday))
                return;
            const at = localOccurrence(local.date, c.minuteOfDay, c.timeZone, c.fold);
            if (at === null || now < at || now > at + c.maxDelayMs)
                return;
            occurrence = String(at);
        }
        const eventId = `${row['id']}:${occurrence}`;
        const result = await this.gate.submit(account, String(row['agent']), { ...rule.template, mandateId: row['mandate_id'], eventId, validUntil: Math.min(rule.expiresAt, this.now() + 60000), ...(trigger ? { trigger } : {}) }, String(row['id']));
        this.store.appendAudit({ accountId: account, ruleId: null, kind: 'automation_attempt', data: { automationId: row['id'], eventId, ...result }, ts: this.now() });
    }
}
//# sourceMappingURL=automation.js.map