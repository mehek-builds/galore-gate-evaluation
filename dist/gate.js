import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { canonicalJson, newId, sha256 } from './crypto.js';
import { referencePrice } from './engine.js';
import { adverseLossCents, buyingPowerCents, cents, quantityCap, reportedLossCents, wholeShareQty } from './money.js';
import { limitDecisionSelected } from './decision.js';
import { etParts, sessionAt } from './sessions.js';
import { localParts, localOccurrence } from './zoned-time.js';
import { withDraftQuota } from './draft-quota.js';
import { ACCOUNT_LOCK_TIMEOUT } from './store.js';
const price = z.number().finite().min(1).max(1_000_000).refine(n => Number.isSafeInteger(Math.round(n * 100)) && Math.abs(n * 100 - Math.round(n * 100)) < 1e-7, 'whole cents required');
const symbol = z.string().regex(/^[A-Z]{1,5}(\.[A-Z])?$/);
const id = z.string().min(1).max(100).regex(/^[A-Za-z0-9:_-]+$/);
export const gateMandateSchema = z.object({
    agents: z.array(id).min(1).max(20), symbols: z.array(symbol).min(1).max(100),
    maxQty: z.number().int().positive().max(1_000_000), maxOrderUsd: price, maxExposureUsd: price,
    maxRiskUsd: price, maxDailyLossUsd: price, maxEntriesPerDay: z.number().int().min(1).max(100),
    maxEntriesPerSymbol: z.number().int().min(1).max(10), maxPriceDeviationPct: z.number().min(0).max(5),
    expiresAt: z.number().int().positive(), resizeDown: z.boolean(), minRetainedPct: z.number().min(1).max(100),
    syntheticProtectionAccepted: z.literal(true),
    protectionDisclosure: z.literal('Synthetic exits need the service, fresh quotes and a working broker; gaps can exceed planned loss.').default('Synthetic exits need the service, fresh quotes and a working broker; gaps can exceed planned loss.'),
    lossBasis: z.literal('Conservative account equity loss; recent credits cannot mask losses; ambiguous cash activity holds entries.').default('Conservative account equity loss; recent credits cannot mask losses; ambiguous cash activity holds entries.'),
    costAllowanceUsd: z.number().finite().min(0).max(100).refine(n => Math.abs(n * 100 - Math.round(n * 100)) < 1e-7, 'whole-cent cost allowance required').default(1),
    protectionSessions: z.array(z.enum(['regular', 'overnight', 'pre_market', 'after_hours'])).min(1),
    protectionExpiresInDays: z.number().int().min(1).max(365).default(90),
    signalMode: z.enum(['discretionary', 'signed_automation']).default('discretionary'),
    maxPreflightChecksPerMinute: z.number().int().min(1).max(4).default(4),
    maxPreflightChecksPerDay: z.number().int().min(1).max(100).default(40),
    // Optional and default-free so cards signed before this field keep their hash.
    duplicateWindowSeconds: z.number().int().min(0).max(3600).optional(),
}).strict();
export const gateIntentSchema = z.object({
    mandateId: id, eventId: id, symbol,
    qty: z.number().int().positive().max(1_000_000).optional(), notionalUsd: price.optional(),
    limitPrice: price, softLine: price, stopPrice: price, floorMin: price,
    validUntil: z.number().int().positive(),
    trigger: z.object({ kind: z.enum(['below', 'above']), threshold: price }).strict().optional(),
}).strict().refine(v => (v.qty === undefined) !== (v.notionalUsd === undefined), 'exactly one of qty/notionalUsd required');
export const MAX_ORDER_PAYLOAD_BYTES = 16_384;
export const DUPLICATE_ORDER_WINDOW_MS = 120_000;
const DEFAULT_BROKER_READ_TIMEOUT_MS = 5_000;
export const MAX_REFUSAL_AUDITS_PER_MINUTE = 60;
const DEAD_ENTRY = ['canceled', 'rejected', 'expired'];
function withTimeout(p, ms, code = 'BROKER_READ_TIMEOUT') {
    let timer;
    return Promise.race([p, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(code)), ms); })]).finally(() => clearTimeout(timer));
}
function payloadText(raw) {
    try {
        const text = JSON.stringify(raw);
        return typeof text === 'string' ? text : 'undefined';
    }
    catch {
        return null;
    }
}
export class OrderGate {
    store;
    brokerFor;
    params;
    now;
    decisionBudget = new Map();
    verifiedCards = new Map();
    constructor(store, brokerFor, params, now = Date.now) {
        this.store = store;
        this.brokerFor = brokerFor;
        this.params = params;
        this.now = now;
        store.db.exec(`
      CREATE TABLE IF NOT EXISTS gate_mandates (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, card TEXT NOT NULL, card_hash TEXT NOT NULL,
        status TEXT NOT NULL, broker_binding TEXT NOT NULL, signed_by TEXT, signed_at INTEGER, halted INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS gate_entries (client_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, agent TEXT NOT NULL,
        mandate_id TEXT NOT NULL, event_id TEXT NOT NULL, symbol TEXT NOT NULL, intent TEXT NOT NULL, qty INTEGER NOT NULL,
        status TEXT NOT NULL, filled_qty REAL NOT NULL DEFAULT 0, fill_price REAL, rule_id TEXT NOT NULL,
        created_at INTEGER NOT NULL, day TEXT NOT NULL, error TEXT,
        UNIQUE(account_id,agent,event_id));
      CREATE TABLE IF NOT EXISTS gate_preflights(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,agent TEXT NOT NULL,event_id TEXT NOT NULL,
        intent_hash TEXT NOT NULL,status TEXT NOT NULL,created_at INTEGER NOT NULL,day TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS gate_preflight_account ON gate_preflights(account_id,created_at);
      CREATE TABLE IF NOT EXISTS gate_exit_requests(rule_id TEXT PRIMARY KEY,target_sold REAL NOT NULL,requested_at INTEGER NOT NULL,source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS gate_incidents(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,rule_id TEXT,kind TEXT NOT NULL,details TEXT NOT NULL,opened_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,resolved_at INTEGER,delivery TEXT NOT NULL DEFAULT '{}');
      CREATE TABLE IF NOT EXISTS gate_connections(account_id TEXT PRIMARY KEY,checked_at INTEGER NOT NULL,session TEXT NOT NULL,connected INTEGER NOT NULL,expires_at INTEGER,expiry_known INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS gate_exit_checks(rule_id TEXT PRIMARY KEY,order_seq INTEGER NOT NULL,started_at INTEGER NOT NULL,confirmed_at INTEGER,broker_remaining REAL);
      CREATE TABLE IF NOT EXISTS gate_draft_budgets(account_id TEXT PRIMARY KEY,day TEXT NOT NULL,day_count INTEGER NOT NULL,minute_at INTEGER NOT NULL,minute_count INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS gate_incident_active ON gate_incidents(account_id,rule_id,kind) WHERE resolved_at IS NULL;
      CREATE TABLE IF NOT EXISTS gate_member_views(account_id TEXT NOT NULL,mandate_id TEXT NOT NULL,actor TEXT NOT NULL,card_hash TEXT NOT NULL,token_hash TEXT NOT NULL,expires_at INTEGER NOT NULL,PRIMARY KEY(account_id,mandate_id,actor));
      CREATE TABLE IF NOT EXISTS gate_automations(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,agent TEXT NOT NULL,mandate_id TEXT NOT NULL,parent_hash TEXT NOT NULL,card TEXT NOT NULL,card_hash TEXT NOT NULL,status TEXT NOT NULL,signed_by TEXT,state TEXT NOT NULL DEFAULT '{}');
      CREATE TABLE IF NOT EXISTS gate_reviews(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,agent TEXT NOT NULL,mandate_id TEXT NOT NULL,original_text TEXT NOT NULL,fields TEXT NOT NULL,status TEXT NOT NULL,expires_at INTEGER NOT NULL,card_hash TEXT NOT NULL,signed_by TEXT,result TEXT);
      CREATE TABLE IF NOT EXISTS gate_refusal_rollups(account_id TEXT NOT NULL, minute INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(account_id, minute));
    `);
    }
    audit(accountId, kind, data) {
        this.store.appendAudit({ accountId, ruleId: null, kind, data, ts: this.now() });
    }
    persistAudit(accountId, kind, data, attempts = 3) {
        for (let i = 0; i < attempts; i++) {
            try {
                this.audit(accountId, kind, data);
                return true;
            }
            catch (e) {
                if (i === attempts - 1)
                    console.error(`${kind} audit append failed`, e.message);
            }
        }
        return false;
    }
    noteRefusal(accountId, minute) {
        for (let i = 0; i < 3; i++) {
            try {
                this.store.db.prepare(`INSERT INTO gate_refusal_rollups(account_id,minute,count) VALUES(?,?,1)
          ON CONFLICT(account_id,minute) DO UPDATE SET count=count+1`).run(accountId, minute);
                return true;
            }
            catch (e) {
                if (i === 2)
                    console.error('refusal rollup failed', e.message);
            }
        }
        return false;
    }
    readCard(accountId, binding, cardJson, cardHash) {
        const key = `${cardHash}\n${accountId}\n${binding}\n${cardJson}`;
        const cached = this.verifiedCards.get(key);
        if (cached)
            return cached;
        const card = gateMandateSchema.parse(JSON.parse(cardJson));
        if (sha256(canonicalJson({ accountId, binding, ...card })) !== cardHash)
            throw new Error('MANDATE_CONTENT_MISMATCH');
        if (this.verifiedCards.size > 500)
            this.verifiedCards.clear();
        this.verifiedCards.set(key, card);
        return card;
    }
    binding(accountId) {
        const a = this.store.getAccount(accountId), b = this.brokerFor(accountId);
        return canonicalJson({ mode: b?.mode, auth: a?.brokerAuth, recordedMode: a?.brokerMode });
    }
    draft(accountId, raw) {
        return withDraftQuota(this.store, accountId, this.now(), () => {
            const card = gateMandateSchema.parse(raw);
            if (!this.store.getAccount(accountId))
                throw new Error('unknown account');
            if (card.expiresAt <= this.now() || card.expiresAt > this.now() + 90 * 86400_000)
                throw new Error('mandate expiry outside 90-day window');
            if (!card.protectionSessions.includes('regular'))
                throw new Error('regular-session protection is required for entries');
            const mandateId = newId('gate'), binding = this.binding(accountId);
            const content = canonicalJson({ accountId, binding, ...card }), cardHash = sha256(content);
            this.store.db.prepare("INSERT INTO gate_mandates(id,account_id,card,card_hash,status,broker_binding) VALUES(?,?,?,?,'pending',?)")
                .run(mandateId, accountId, canonicalJson(card), cardHash, binding);
            this.audit(accountId, 'gate_mandate_drafted', { mandateId, cardHash, card });
            return { mandateId, cardHash, card, status: 'pending' };
        });
    }
    sign(accountId, mandateId, cardHash, actor, actorKind) {
        if (actorKind !== 'member')
            throw new Error('Only an authenticated member may sign entry permissions');
        const row = this.store.db.prepare('SELECT * FROM gate_mandates WHERE id=? AND account_id=?').get(mandateId, accountId);
        if (!row || row['status'] !== 'pending' || row['card_hash'] !== cardHash)
            throw new Error('pending exact mandate/card required');
        if (row['broker_binding'] !== this.binding(accountId))
            throw new Error('broker connection changed');
        const card = this.readCard(accountId, String(row['broker_binding']), String(row['card']), String(row['card_hash']));
        if (card.expiresAt <= this.now())
            throw new Error('mandate expired');
        this.store.db.prepare("UPDATE gate_mandates SET status='active',signed_by=?,signed_at=? WHERE id=? AND status='pending'").run(actor, this.now(), mandateId);
        this.audit(accountId, 'gate_mandate_signed', { mandateId, actor, cardHash });
        return { mandateId, status: 'active' };
    }
    mandateView(accountId, mandateId, actor, kind) {
        return this.store.tx(() => {
            const row = this.store.db.prepare('SELECT * FROM gate_mandates WHERE id=? AND account_id=?').get(mandateId, accountId);
            if (!row)
                throw new Error('No such account mandate');
            const card = JSON.parse(String(row['card'])), account = this.store.getAccount(accountId);
            const integrityValid = sha256(canonicalJson({ accountId, binding: String(row['broker_binding']), ...gateMandateSchema.parse(card) })) === row['card_hash'];
            const matchesCurrent = row['broker_binding'] === this.binding(accountId);
            let reviewToken, reviewExpiresAt;
            if (kind === 'member' && row['status'] === 'pending' && integrityValid && matchesCurrent && Number(card.expiresAt) > this.now()) {
                reviewToken = randomBytes(24).toString('base64url');
                reviewExpiresAt = Math.min(this.now() + 5 * 60000, Number(card.expiresAt));
                this.store.db.prepare('INSERT OR REPLACE INTO gate_member_views(account_id,mandate_id,actor,card_hash,token_hash,expires_at) VALUES(?,?,?,?,?,?)').run(accountId, mandateId, actor, String(row['card_hash']), sha256(reviewToken), reviewExpiresAt);
            }
            return { mandateId, status: String(row['status']), card, cardHash: String(row['card_hash']), integrityValid, account: { id: accountId, name: account.name, brokerMode: account.brokerMode }, brokerConnection: { matchesCurrent, fingerprint: sha256(String(row['broker_binding'])) }, ...(reviewToken ? { reviewToken, reviewExpiresAt } : {}), reviewInstruction: 'Display this stored card directly in the trusted member interface before confirmation. Agent-provided descriptions are not the permission card.' };
        });
    }
    confirmMandate(accountId, mandateId, cardHash, reviewToken, actor, kind) {
        if (kind !== 'member')
            throw new Error('Only an authenticated member can confirm the stored mandate card');
        return this.store.tx(() => {
            const view = this.store.db.prepare('SELECT * FROM gate_member_views WHERE account_id=? AND mandate_id=? AND actor=? AND card_hash=? AND token_hash=?').get(accountId, mandateId, actor, cardHash, sha256(reviewToken));
            if (!view || Number(view['expires_at']) <= this.now())
                throw new Error('MEMBER_CARD_READ_REQUIRED: fetch the stored card in this member session before confirming');
            const result = this.sign(accountId, mandateId, cardHash, actor, kind);
            this.store.db.prepare('DELETE FROM gate_member_views WHERE account_id=? AND mandate_id=? AND actor=?').run(accountId, mandateId, actor);
            this.audit(accountId, 'gate_member_card_confirmed', { mandateId, cardHash, actor });
            return result;
        });
    }
    revokeMandate(accountId, mandateId, actor, actorKind) {
        if (actorKind !== 'member')
            throw new Error('Only an authenticated member may revoke entry permissions');
        return this.restrict(accountId, () => this.store.tx(() => {
            const changed = Number(this.store.db.prepare("UPDATE gate_mandates SET status='revoked' WHERE id=? AND account_id=? AND status IN ('pending','active')").run(mandateId, accountId).changes);
            if (!changed)
                throw new Error('No pending or active mandate with that id on this account');
            const automationsStopped = Number(this.store.db.prepare("UPDATE gate_automations SET status='stopped' WHERE account_id=? AND mandate_id=? AND status IN ('pending','active')").run(accountId, mandateId).changes);
            this.audit(accountId, 'gate_mandate_revoked', { mandateId, actor, automationsStopped, protection: 'existing signed Night Stop exits remain active' });
            return { mandateId, status: 'revoked', protectionPreserved: true };
        }));
    }
    halt(accountId) {
        return this.restrict(accountId, () => this.haltNow(accountId));
    }
    /**
     * Revoke and halt only take authority away, so they never wait forever behind a slow brokerage send.
     * If the account lock is not granted in time they apply anyway and say a send was in flight: that send
     * passed its final permission check before this change and may still complete.
     */
    async restrict(accountId, fn) {
        try {
            return await this.store.withAccount(accountId, fn);
        }
        catch (e) {
            if (!(e instanceof Error) || e.message !== ACCOUNT_LOCK_TIMEOUT)
                throw e;
            const applied = { ...fn(), sendInFlight: true };
            this.persistAudit(accountId, 'gate_restricted_while_send_in_flight', { waitedMs: this.store.lockWaitMs, result: applied });
            return applied;
        }
    }
    haltNow(accountId) {
        this.store.db.prepare('UPDATE gate_mandates SET halted=1 WHERE account_id=?').run(accountId);
        this.audit(accountId, 'gate_entries_halted', { protection: 'existing signed Night Stop exits remain active' });
        return { halted: true, protectionPreserved: true };
    }
    status(accountId) {
        return { draftLimits: { perMinute: 10, perDay: 40, pending: 100, budget: this.store.db.prepare('SELECT day,day_count,minute_at,minute_count FROM gate_draft_budgets WHERE account_id=?').get(accountId) }, mandates: this.store.db.prepare("SELECT id,status,halted,signed_at,card,card_hash FROM gate_mandates WHERE account_id=? ORDER BY (status='pending') DESC,rowid DESC LIMIT 100").all(accountId).map(row => ({ ...row, card: JSON.parse(String(row['card'])) })),
            entries: this.store.db.prepare('SELECT client_id,symbol,qty,status,filled_qty,rule_id,error FROM gate_entries WHERE account_id=? ORDER BY created_at').all(accountId),
            incidents: this.store.db.prepare('SELECT * FROM gate_incidents WHERE account_id=? ORDER BY opened_at').all(accountId), connection: this.store.db.prepare('SELECT * FROM gate_connections WHERE account_id=?').get(accountId), exitChecks: this.store.db.prepare('SELECT c.* FROM gate_exit_checks c JOIN rules r ON r.id=c.rule_id WHERE r.account_id=?').all(accountId) };
    }
    assertProtectionControl(accountId, ruleId, actorKind, operation) {
        const row = ruleId
            ? this.store.db.prepare('SELECT client_id FROM gate_entries WHERE account_id=? AND rule_id=?').get(accountId, ruleId)
            : this.store.db.prepare("SELECT e.client_id FROM gate_entries e JOIN rules r ON r.id=e.rule_id WHERE e.account_id=? AND r.status IN ('active','pending') LIMIT 1").get(accountId);
        if (row && (operation === 'sign' || actorKind !== 'member'))
            throw new Error('Gate-managed protection requires its confirmed fill handoff or an authenticated member; agents cannot disable it');
    }
    permission(accountId, agent, intent, automationId) {
        const row = this.store.db.prepare('SELECT * FROM gate_mandates WHERE id=? AND account_id=?').get(intent.mandateId, accountId);
        if (!row || row['status'] !== 'active' || !row['signed_by'])
            throw new Error('NO_SIGNED_MANDATE');
        const card = this.readCard(accountId, String(row['broker_binding']), String(row['card']), String(row['card_hash']));
        if (row['halted'] || this.store.platformHalted())
            throw new Error('ENTRIES_HALTED');
        if (row['broker_binding'] !== this.binding(accountId))
            throw new Error('BROKER_BINDING_CHANGED');
        if (card.expiresAt <= this.now() || intent.validUntil <= this.now() || intent.validUntil > this.now() + 60_000)
            throw new Error('EXPIRED_OR_UNBOUNDED_INTENT');
        if (!card.agents.includes(agent))
            throw new Error('AGENT_NOT_ALLOWED');
        if (agent.startsWith('key_') && !this.store.apiKeyActive(agent))
            throw new Error('AGENT_REVOKED');
        if (!card.symbols.includes(intent.symbol))
            throw new Error('SYMBOL_NOT_ALLOWED');
        if (card.signalMode === 'signed_automation' || automationId) {
            if (!automationId)
                throw new Error('SIGNED_AUTOMATION_REQUIRED');
            const row = this.store.db.prepare("SELECT * FROM gate_automations WHERE id=? AND account_id=? AND agent=? AND mandate_id=? AND status='active'").get(automationId, accountId, agent, intent.mandateId);
            if (!row || !row['signed_by'] || sha256(String(row['card'])) !== row['card_hash'])
                throw new Error('AUTOMATION_AUTHORITY_INVALID');
            const signed = JSON.parse(String(row['card']));
            if (signed.parentHash !== String(this.store.db.prepare('SELECT card_hash FROM gate_mandates WHERE id=?').get(intent.mandateId)?.['card_hash']) || signed.expiresAt <= this.now())
                throw new Error('AUTOMATION_EXPIRED_OR_PARENT_CHANGED');
            const { mandateId, eventId, validUntil, trigger, ...template } = intent;
            if (canonicalJson(template) !== canonicalJson(signed.template) || !eventId.startsWith(`${automationId}:`))
                throw new Error('AUTOMATION_INTENT_CHANGED');
            const allocated = this.store.db.prepare('SELECT event_id FROM gate_entries WHERE account_id=?').all(accountId).filter(r => String(r['event_id']).startsWith(`${automationId}:`) && r['event_id'] !== intent.eventId).length;
            if (allocated >= signed.maxOccurrences)
                throw new Error('AUTOMATION_OCCURRENCE_CAP');
            if (signed.condition.kind === 'at_time' && (this.now() < signed.condition.at || this.now() > signed.condition.at + signed.condition.maxDelayMs))
                throw new Error('AUTOMATION_WINDOW_CLOSED');
            if (signed.condition.kind === 'daily') {
                const c = signed.condition, local = localParts(this.now(), c.timeZone), at = localOccurrence(local.date, c.minuteOfDay, c.timeZone, c.fold);
                if (at === null || !c.weekdays.includes(new Date(`${local.date}T12:00:00Z`).getUTCDay()) || this.now() < at || this.now() > at + c.maxDelayMs || eventId !== `${automationId}:${at}`)
                    throw new Error('AUTOMATION_WINDOW_CLOSED');
            }
            if (signed.condition.kind === 'price_below' || signed.condition.kind === 'price_above') {
                const state = JSON.parse(String(row['state']));
                if (!trigger || trigger.kind !== (signed.condition.kind === 'price_below' ? 'below' : 'above') || trigger.threshold !== signed.condition.threshold || state.breachSince == null || eventId !== `${automationId}:${state.breachSince}` || this.now() - state.breachSince < signed.condition.holdMs || this.now() - state.lastAt > this.params.quoteFreshnessMs)
                    throw new Error('AUTOMATION_TRIGGER_UNVERIFIED');
            }
        }
        if (sessionAt(this.now()) !== 'regular')
            throw new Error('ENTRY_SESSION_UNSUPPORTED');
        const broker = this.brokerFor(accountId);
        if (!broker || broker.mode === 'live')
            throw new Error('LIVE_ENTRIES_DISABLED');
        if (!broker.submitLimitBuy || !broker.getBuyingPower || !broker.getDailyLoss)
            throw new Error('ENTRY_ADAPTER_UNSUPPORTED');
        if (!(intent.floorMin <= intent.stopPrice && intent.stopPrice < intent.softLine && intent.softLine < intent.limitPrice))
            throw new Error('PROTECTION_LEVELS_INVALID');
        return { card, broker };
    }
    duplicateOf(entries, intent, qty, card, automationId, states) {
        const windowMs = (card.duplicateWindowSeconds ?? DUPLICATE_ORDER_WINDOW_MS / 1000) * 1000;
        if (automationId || windowMs === 0 || this.memberConfirmedReview(intent.eventId))
            return undefined;
        const now = this.now(), limit = cents(intent.limitPrice);
        const book = states ?? this.store.getStates(entries.map(entry => String(entry['rule_id'])));
        return entries.find(e => e['symbol'] === intent.symbol && e['event_id'] !== intent.eventId && Number(e['qty']) === qty
            && now - Number(e['created_at']) < windowMs
            && !['submitting', 'open', 'unknown', ...DEAD_ENTRY].includes(String(e['status']))
            && Number(e['filled_qty']) - (book.get(String(e['rule_id']))?.soldQty ?? 0) > 0
            && cents(JSON.parse(String(e['intent'])).limitPrice) === limit);
    }
    memberConfirmedReview(eventId) {
        return !!this.store.db.prepare("SELECT 1 FROM gate_reviews WHERE id=? AND signed_by IS NOT NULL AND status IN ('confirmed','consumed')").get(eventId);
    }
    preflight(accountId, agent, intent, card) {
        return this.store.tx(() => {
            const now = this.now(), hash = sha256(canonicalJson({ ...intent, validUntil: undefined }));
            const prior = this.store.db.prepare('SELECT * FROM gate_preflights WHERE account_id=? AND agent=? AND event_id=? ORDER BY created_at DESC LIMIT 1').get(accountId, agent, intent.eventId);
            if (prior && prior['intent_hash'] !== hash)
                return { outcome: 'BLOCK', reason: 'EVENT_INTENT_CHANGED' };
            const rows = this.store.db.prepare('SELECT status,created_at,day FROM gate_preflights WHERE account_id=? AND created_at>=?').all(accountId, now - 2 * 86400_000);
            if (rows.some(row => row['status'] === 'busy' && now - Number(row['created_at']) < 180000))
                return { outcome: 'HOLD', reason: 'ENTRY_PREFLIGHT_BUSY' };
            if (rows.filter(row => now - Number(row['created_at']) < 60000).length >= (card.maxPreflightChecksPerMinute ?? 4))
                return { outcome: 'HOLD', reason: 'ENTRY_PREFLIGHT_RATE_LIMIT' };
            const day = etParts(now).date;
            if (rows.filter(row => row['day'] === day).length >= (card.maxPreflightChecksPerDay ?? 40))
                return { outcome: 'HOLD', reason: 'ENTRY_PREFLIGHT_DAILY_LIMIT' };
            const id = newId('preflight');
            this.store.db.prepare("INSERT INTO gate_preflights(id,account_id,agent,event_id,intent_hash,status,created_at,day) VALUES(?,?,?,?,?,'busy',?,?)").run(id, accountId, agent, intent.eventId, hash, now, day);
            return { id };
        });
    }
    async submit(accountId, agent, raw, automationId) {
        const started = performance.now(), text = payloadText(raw);
        /** Set once this call starts the brokerage request, so an evidence gap is reported on every sent outcome, including an error after the send. */
        const attempt = { sent: false };
        let result;
        if (text === null)
            result = { outcome: 'BLOCK', reason: 'INVALID_OR_UNSUPPORTED_ORDER' };
        else if (Buffer.byteLength(text) > MAX_ORDER_PAYLOAD_BYTES)
            result = { outcome: 'BLOCK', reason: 'ORDER_PAYLOAD_TOO_LARGE' };
        else {
            try {
                result = await this.decide(accountId, agent, raw, automationId, attempt);
            }
            catch (e) {
                console.error('gate decision failed', e.message);
                const p = gateIntentSchema.safeParse(raw);
                const row = p.success ? this.store.db.prepare('SELECT client_id,status,rule_id,qty FROM gate_entries WHERE account_id=? AND agent=? AND event_id=?').get(accountId, agent, p.data.eventId) : undefined;
                result = row ? { outcome: 'HOLD', reason: 'GATE_INTERNAL_ERROR', status: String(row['status']), clientOrderId: String(row['client_id']), ruleId: String(row['rule_id']), qty: Number(row['qty']) }
                    : { outcome: 'HOLD', reason: 'GATE_INTERNAL_ERROR' };
            }
        }
        const minute = Math.floor(this.now() / 60_000), budget = this.decisionBudget.get(accountId);
        const counter = budget && budget.minute === minute ? budget : { minute, written: 0, suppressed: budget?.suppressed ?? 0 };
        this.decisionBudget.set(accountId, counter);
        const decisionAudit = () => {
            const suppressedBefore = counter.suppressed;
            counter.suppressed = 0;
            const parsed = text !== null && Buffer.byteLength(text) <= MAX_ORDER_PAYLOAD_BYTES ? gateIntentSchema.safeParse(raw) : undefined;
            const known = parsed?.success ? { mandateId: parsed.data.mandateId, eventId: parsed.data.eventId, symbol: parsed.data.symbol } : {};
            return this.persistAudit(accountId, 'gate_order_decision', { outcome: result.outcome, reason: result.reason, agent, ...known, automationId: automationId ?? null,
                qty: result.qty ?? null, clientOrderId: result.clientOrderId ?? null, payloadHash: sha256(text ?? ''), payloadBytes: text === null ? null : Buffer.byteLength(text),
                latencyMs: Math.round((performance.now() - started) * 10) / 10, suppressedBefore });
        };
        if (!attempt.sent && !result.clientOrderId && result.outcome !== 'PASS' && result.outcome !== 'REPAIR' && counter.written >= MAX_REFUSAL_AUDITS_PER_MINUTE) {
            counter.suppressed++;
            if (!this.noteRefusal(accountId, minute))
                return { ...result, outcome: 'HOLD', reason: 'EVIDENCE_NOT_RECORDED' };
            return result;
        }
        counter.written++;
        const recorded = decisionAudit();
        if (!recorded) {
            this.noteRefusal(accountId, minute);
            if (result.outcome === 'PASS' || result.outcome === 'REPAIR' || attempt.sent)
                return { ...result, outcome: 'HOLD', reason: 'EVIDENCE_NOT_RECORDED' };
        }
        return result;
    }
    async decide(accountId, agent, raw, automationId, attempt) {
        const parsed = gateIntentSchema.safeParse(raw);
        if (!parsed.success)
            return { outcome: 'BLOCK', reason: 'INVALID_OR_UNSUPPORTED_ORDER' };
        const intent = parsed.data;
        let card, broker;
        try {
            ({ card, broker } = this.permission(accountId, agent, intent, automationId));
        }
        catch (e) {
            return { outcome: 'BLOCK', reason: e.message };
        }
        const existing = this.store.db.prepare('SELECT * FROM gate_entries WHERE account_id=? AND agent=? AND event_id=?').get(accountId, agent, intent.eventId);
        if (existing)
            return { outcome: 'HOLD', reason: 'EVENT_ALREADY_ALLOCATED', clientOrderId: String(existing['client_id']), status: String(existing['status']) };
        let qty = intent.qty ?? wholeShareQty(intent.notionalUsd, intent.limitPrice);
        const originalQty = qty;
        const plannedRiskPerShare = cents(intent.limitPrice) - cents(intent.floorMin) + cents(card.costAllowanceUsd ?? 1);
        const cap = quantityCap({ maxQty: card.maxQty, maxOrderUsd: card.maxOrderUsd, maxRiskUsd: card.maxRiskUsd, limitPrice: intent.limitPrice, floorMin: intent.floorMin, costAllowanceUsd: card.costAllowanceUsd ?? 1 });
        const sized = limitDecisionSelected({
            qty, cap, resizeDown: card.resizeDown, minRetainedPct: card.minRetainedPct,
            lossCents: 0n, reportedLossCents: 0n, lossCapCents: cents(card.maxDailyLossUsd),
            buyingCents: 100000000000n, orderCostCents: 0n,
            exposureCents: 0n, addedExposureCents: 0n, exposureCapCents: cents(card.maxExposureUsd),
        });
        if (sized.outcome !== 'ALLOW')
            return { outcome: sized.outcome, reason: sized.reason };
        qty = sized.qty;
        if (this.duplicateOf(this.store.db.prepare('SELECT * FROM gate_entries WHERE account_id=? AND created_at>=?').all(accountId, this.now() - 3600_000), intent, qty, card, automationId))
            return { outcome: 'HOLD', reason: 'DUPLICATE_ORDER_SUSPECTED' };
        const preflight = this.preflight(accountId, agent, intent, card);
        if (!('id' in preflight))
            return preflight;
        try {
            let quote, positions, buyingPower, dailyLoss, connectionExpiresAt = null;
            try {
                if (!broker.getConnectionHealth)
                    throw new Error('CONNECTION_HEALTH_UNAVAILABLE');
                const t = this.params.brokerReadTimeoutMs ?? DEFAULT_BROKER_READ_TIMEOUT_MS;
                const [h, pos, bp, loss, ast] = await Promise.allSettled([withTimeout(broker.getConnectionHealth(), t), withTimeout(broker.getPositions(), t),
                    withTimeout(broker.getBuyingPower(), t), withTimeout(broker.getDailyLoss(), t), withTimeout(broker.getAsset(intent.symbol), t)]);
                if (h.status === 'rejected')
                    throw h.reason;
                const health = h.value;
                if (!health.connected || (health.expiresAt !== null && (!Number.isFinite(health.expiresAt) || health.expiresAt <= this.now())))
                    throw new Error('BROKER_DISCONNECTED_OR_EXPIRED');
                connectionExpiresAt = health.expiresAt;
                for (const r of [pos, bp, loss, ast])
                    if (r.status === 'rejected')
                        throw r.reason;
                positions = pos.value;
                buyingPower = bp.value;
                dailyLoss = loss.value;
                const asset = ast.value;
                const quotes = await withTimeout(broker.getLatestQuotes([...new Set([intent.symbol, ...positions.map(p => p.symbol)])], 'regular'), t);
                quote = quotes[intent.symbol];
                if (!Number.isFinite(dailyLoss) || dailyLoss < 0)
                    throw new Error('LOSS_STATE_UNKNOWN');
                if (asset.symbol !== intent.symbol || !asset.tradable)
                    throw new Error('INSTRUMENT_UNTRADABLE');
                if (!quote || quote.symbol !== intent.symbol || !('ref' in referencePrice(quote, this.now(), this.params)) || quote.ask <= 0)
                    throw new Error('QUOTE_INVALID');
                if ((quote.ask - quote.bid) / ((quote.ask + quote.bid) / 2) * 100 > this.params.spreadLimitPct)
                    throw new Error('THIN_MARKET');
                if (intent.stopPrice >= quote.bid || intent.softLine >= quote.bid)
                    throw new Error('PROTECTION_ALREADY_TRIGGERED');
                if (intent.trigger && !(intent.trigger.kind === 'below' ? quote.ask <= intent.trigger.threshold : quote.bid >= intent.trigger.threshold))
                    throw new Error('TRIGGER_FALSE');
                if (Math.abs(intent.limitPrice - quote.ask) / quote.ask * 100 > card.maxPriceDeviationPct)
                    throw new Error('PRICE_BAND');
                const held = positions.find(p => p.symbol === intent.symbol && p.qty > 0);
                if (held) {
                    const lots = this.store.db.prepare('SELECT filled_qty,rule_id FROM gate_entries WHERE account_id=? AND symbol=?').all(accountId, intent.symbol);
                    const owned = lots.reduce((sum, lot) => sum + Math.max(0, Number(lot['filled_qty']) - this.store.getState(String(lot['rule_id'])).soldQty), 0);
                    if (held.side !== 'long' || Math.abs(owned - held.qty) > 1e-9)
                        throw new Error('EXISTING_POSITION_REQUIRES_OWNERSHIP_REVIEW');
                }
                const buying = limitDecisionSelected({
                    qty, cap: qty, resizeDown: false, minRetainedPct: 0,
                    lossCents: 0n, reportedLossCents: 0n, lossCapCents: 1n,
                    buyingCents: Number.isFinite(buyingPower) && buyingPower >= 0 ? buyingPowerCents(buyingPower) : -1n, orderCostCents: cents(intent.limitPrice) * BigInt(qty),
                    exposureCents: 0n, addedExposureCents: 0n, exposureCapCents: 1n,
                });
                if (buying.outcome !== 'ALLOW')
                    throw new Error(buying.reason);
                for (const p of positions)
                    if (p.avgEntryPrice == null || p.currentPrice == null || !Number.isFinite(p.qty) || p.qty < 0 || !Number.isFinite(p.currentPrice) || !Number.isFinite(p.avgEntryPrice) || !quotes[p.symbol] || !('ref' in referencePrice(quotes[p.symbol], this.now(), this.params)))
                        throw new Error('EXPOSURE_UNKNOWN');
            }
            catch (e) {
                return { outcome: 'HOLD', reason: e.message };
            }
            let clientId, ruleId;
            try {
                this.store.tx(() => {
                    ({ card } = this.permission(accountId, agent, intent, automationId));
                    if (connectionExpiresAt !== null && connectionExpiresAt <= this.now())
                        throw new Error('BROKER_EXPIRED_AT_SEND');
                    if (!('ref' in referencePrice(quote, this.now(), this.params)))
                        throw new Error('QUOTE_STALE_AT_SEND');
                    const entries = this.store.db.prepare('SELECT * FROM gate_entries WHERE account_id=?').all(accountId);
                    const states = this.store.getStates(entries.map(entry => String(entry['rule_id'])));
                    const sellsByRule = this.store.sellsByRule(accountId);
                    if (entries.some(e => e['agent'] === agent && e['event_id'] === intent.eventId))
                        throw new Error('EVENT_ALREADY_ALLOCATED');
                    if (entries.some(e => ['submitting', 'open', 'unknown'].includes(String(e['status']))))
                        throw new Error('PRIOR_SUBMISSION_UNRESOLVED');
                    if (this.duplicateOf(entries, intent, qty, card, automationId, states))
                        throw new Error('DUPLICATE_ORDER_SUSPECTED');
                    const today = etParts(this.now()).date;
                    if (entries.filter(e => e['day'] === today).length >= card.maxEntriesPerDay)
                        throw new Error('DAILY_ENTRY_CAP');
                    if (entries.filter(e => e['day'] === today && e['symbol'] === intent.symbol).length >= card.maxEntriesPerSymbol)
                        throw new Error('SYMBOL_ENTRY_CAP');
                    let realizedLoss = 0n;
                    for (const entry of entries) {
                        const st = states.get(String(entry['rule_id'])) ?? this.store.getState(String(entry['rule_id']));
                        const sells = sellsByRule.get(String(entry['rule_id'])) ?? [];
                        for (const sell of sells)
                            if (sell.filledQty > 0 && etParts(sell.updatedAt).date === today) {
                                if (entry['fill_price'] == null || sell.filledAvgPrice == null)
                                    throw new Error('LOSS_STATE_UNKNOWN');
                                realizedLoss += adverseLossCents(Number(entry['fill_price']), sell.filledAvgPrice, sell.filledQty);
                            }
                        if (st.soldQty > Number(entry['filled_qty']))
                            throw new Error('OWNERSHIP_MISMATCH');
                    }
                    let unrealizedLoss = 0n;
                    for (const p of positions) {
                        if (p.avgEntryPrice == null || p.currentPrice == null || !Number.isFinite(p.avgEntryPrice) || !Number.isFinite(p.currentPrice))
                            throw new Error('EXPOSURE_UNKNOWN');
                        unrealizedLoss += adverseLossCents(p.avgEntryPrice, p.currentPrice, p.qty);
                    }
                    const lossCap = cents(card.maxDailyLossUsd);
                    const snapshotExposure = positions.reduce((sum, p) => sum + cents(p.currentPrice ?? Number.NaN) * BigInt(Math.ceil(p.qty)), 0n);
                    const allocatedExposure = entries.reduce((sum, e) => {
                        const acquired = Math.max(0, Number(e['filled_qty']) - (states.get(String(e['rule_id']))?.soldQty ?? 0));
                        const original = JSON.parse(String(e['intent']));
                        return sum + cents(original.limitPrice) * BigInt(Math.ceil(acquired));
                    }, 0n);
                    const exposure = snapshotExposure > allocatedExposure ? snapshotExposure : allocatedExposure;
                    const risk = limitDecisionSelected({
                        qty, cap: qty, resizeDown: false, minRetainedPct: 0,
                        lossCents: realizedLoss + unrealizedLoss, reportedLossCents: reportedLossCents(dailyLoss), lossCapCents: lossCap,
                        buyingCents: 1n, orderCostCents: 0n,
                        exposureCents: exposure, addedExposureCents: cents(intent.limitPrice) * BigInt(qty), exposureCapCents: cents(card.maxExposureUsd),
                    });
                    if (risk.outcome !== 'ALLOW')
                        throw new Error(risk.reason);
                    const child = this.store.createRule(accountId, { symbol: intent.symbol, qty, softLine: intent.softLine, hardFloor: intent.stopPrice, floorMin: intent.floorMin,
                        sessions: card.protectionSessions, expiresInDays: card.protectionExpiresInDays ?? 90, preset: null, sourceText: `Gate ${intent.mandateId} event ${intent.eventId}` }, this.now(), true);
                    ruleId = child.id;
                    clientId = `cog-${newId('order')}`;
                    this.store.db.prepare("INSERT INTO gate_entries(client_id,account_id,agent,mandate_id,event_id,symbol,intent,qty,status,rule_id,created_at,day) VALUES(?,?,?,?,?,?,?,?,'submitting',?,?,?)")
                        .run(clientId, accountId, agent, intent.mandateId, intent.eventId, intent.symbol, canonicalJson({ ...intent, qty }), qty, ruleId, this.now(), today);
                });
            }
            catch (e) {
                const reason = e.message;
                return { outcome: reason === 'DUPLICATE_ORDER_SUSPECTED' ? 'HOLD' : 'BLOCK', reason };
            }
            const request = { symbol: intent.symbol, qty, limitPrice: intent.limitPrice, clientOrderId: clientId, timeInForce: 'fok' };
            try {
                return await this.store.withAccount(accountId, async () => {
                    try {
                        const final = this.permission(accountId, agent, intent, automationId).card;
                        if (request.symbol !== intent.symbol || request.qty > final.maxQty || cents(request.limitPrice) * BigInt(request.qty) > cents(final.maxOrderUsd) ||
                            plannedRiskPerShare * BigInt(request.qty) > cents(final.maxRiskUsd))
                            throw new Error('SEND_CHECKER_DISAGREEMENT');
                    }
                    catch (e) {
                        const reason = e.message;
                        this.store.tx(() => {
                            this.store.db.prepare("UPDATE gate_entries SET status='rejected',error=? WHERE client_id=?").run(reason, clientId);
                            this.store.endRule(ruleId, 'killed', 'entry rejected before broker send', this.now());
                            this.audit(accountId, 'gate_entry_rejected_before_send', { clientId: clientId, reason });
                        });
                        return { outcome: 'BLOCK', reason, status: 'rejected', clientOrderId: clientId, ruleId: ruleId, qty };
                    }
                    const approved = this.persistAudit(accountId, 'gate_order_approved', {
                        phase: 'before_send', outcome: 'approved', agent, mandateId: intent.mandateId, eventId: intent.eventId,
                        symbol: intent.symbol, qty, clientOrderId: clientId,
                    });
                    if (!approved) {
                        this.store.tx(() => {
                            this.store.db.prepare("UPDATE gate_entries SET status='rejected',error=? WHERE client_id=?").run('EVIDENCE_NOT_RECORDED', clientId);
                            this.store.endRule(ruleId, 'killed', 'entry rejected before broker send', this.now());
                        });
                        return { outcome: 'HOLD', reason: 'EVIDENCE_NOT_RECORDED', status: 'rejected', clientOrderId: clientId, ruleId: ruleId, qty };
                    }
                    attempt.sent = true;
                    try {
                        const order = await broker.submitLimitBuy(request);
                        this.observe(accountId, clientId, order);
                    }
                    catch (e) {
                        const status = e.status;
                        if (status && [400, 401, 403, 422].includes(status)) {
                            this.store.db.prepare("UPDATE gate_entries SET status='rejected',error=? WHERE client_id=?").run(e.message, clientId);
                            this.store.endRule(ruleId, 'killed', 'entry definitively rejected', this.now());
                        }
                        else
                            this.store.db.prepare("UPDATE gate_entries SET status='unknown',error=? WHERE client_id=?").run(e.message, clientId);
                    }
                    const row = this.store.db.prepare('SELECT status FROM gate_entries WHERE client_id=?').get(clientId);
                    const recorded = this.persistAudit(accountId, 'gate_entry_result', { clientId: clientId, originalQty, qty, status: row['status'], request });
                    const outcome = row['status'] === 'filled' ? (qty < originalQty ? 'REPAIR' : 'PASS') : 'HOLD';
                    const sent = recorded
                        ? { outcome, reason: String(row['status']), status: String(row['status']), clientOrderId: clientId, ruleId: ruleId, qty }
                        : { outcome: 'HOLD', reason: 'EVIDENCE_NOT_RECORDED', status: String(row['status']), clientOrderId: clientId, ruleId: ruleId, qty };
                    return sent;
                });
            }
            catch (e) {
                if (!(e instanceof Error) || e.message !== ACCOUNT_LOCK_TIMEOUT)
                    throw e;
                this.store.tx(() => {
                    this.store.db.prepare("UPDATE gate_entries SET status='rejected',error=? WHERE client_id=? AND status='submitting'").run(ACCOUNT_LOCK_TIMEOUT, clientId);
                    this.store.endRule(ruleId, 'killed', 'entry rejected before broker send', this.now());
                    this.audit(accountId, 'gate_entry_rejected_before_send', { clientId: clientId, reason: ACCOUNT_LOCK_TIMEOUT });
                });
                return { outcome: 'HOLD', reason: ACCOUNT_LOCK_TIMEOUT, status: 'rejected', clientOrderId: clientId, ruleId: ruleId, qty };
            }
        }
        finally {
            this.store.db.prepare("UPDATE gate_preflights SET status='done' WHERE id=?").run(preflight.id);
        }
    }
    observe(accountId, clientId, order) {
        this.store.tx(() => {
            const row = this.store.db.prepare('SELECT * FROM gate_entries WHERE client_id=? AND account_id=?').get(clientId, accountId);
            if (!row)
                return;
            if (order.clientOrderId !== clientId || order.symbol !== row['symbol'] || order.side !== 'buy' || order.qty !== Number(row['qty']) ||
                !Number.isFinite(order.filledQty) || order.filledQty < Number(row['filled_qty']) || order.filledQty > Number(row['qty']) ||
                (order.filledQty > 0 && (!Number.isFinite(order.filledAvgPrice) || order.filledAvgPrice <= 0)))
                throw new Error('BROKER_ENTRY_IDENTITY_OR_FILL_MISMATCH');
            this.store.db.prepare('UPDATE gate_entries SET status=?,filled_qty=?,fill_price=? WHERE client_id=?').run(order.status, order.filledQty, order.filledAvgPrice, clientId);
            const rule = this.store.getRule(String(row['rule_id']));
            if (order.filledQty > 0 && rule.status === 'pending')
                this.store.signMandate(accountId, rule.id, rule.cardHash, `signed-gate:${row['mandate_id']}`, this.now());
            if (order.filledQty === 0 && ['canceled', 'rejected', 'expired'].includes(order.status))
                this.store.endRule(rule.id, 'killed', 'entry ended without fill', this.now());
            if (order.filledQty > 0 && order.filledQty < order.qty) {
                this.store.db.prepare("UPDATE gate_entries SET status='unknown',error='FOK_PARTIAL_FILL_PROTOCOL_VIOLATION' WHERE client_id=?").run(clientId);
                this.haltNow(accountId);
            }
            if (order.status === 'filled' && order.filledQty !== order.qty) {
                this.store.db.prepare("UPDATE gate_entries SET status='unknown',error='FILLED_QUANTITY_MISMATCH' WHERE client_id=?").run(clientId);
                this.haltNow(accountId);
            }
        });
    }
    entryAllocationForRule(accountId, ruleId) {
        const row = this.store.db.prepare('SELECT filled_qty,status FROM gate_entries WHERE account_id=? AND rule_id=?').get(accountId, ruleId);
        if (!row)
            return undefined;
        const sold = this.store.getState(ruleId).soldQty, request = this.store.db.prepare('SELECT target_sold,requested_at FROM gate_exit_requests WHERE rule_id=?').get(ruleId);
        return { remaining: Math.max(0, Number(row['filled_qty']) - sold), pending: ['submitting', 'open', 'unknown'].includes(String(row['status'])), requestedRemaining: request ? Math.max(0, Number(request['target_sold']) - sold) : undefined, requestedAt: request ? Number(request['requested_at']) : undefined };
    }
    finishReduction(ruleId) { this.store.db.prepare("UPDATE gate_exit_requests SET source='completed' WHERE rule_id=?").run(ruleId); }
    async reconcile(accountId) {
        const broker = this.brokerFor(accountId);
        if (!broker)
            return;
        const rows = this.store.db.prepare("SELECT client_id FROM gate_entries WHERE account_id=? AND status IN ('submitting','unknown','open')").all(accountId);
        for (const row of rows) {
            try {
                const order = await broker.getOrderByClientId(String(row['client_id']));
                if (order)
                    this.observe(accountId, String(row['client_id']), order);
            }
            catch (e) {
                this.audit(accountId, 'gate_reconcile_unknown', { clientId: row['client_id'], error: e.message });
            }
        }
    }
    requestOwnedExit(accountId, agent, clientId, qty, source = 'agent') {
        const row = this.store.db.prepare('SELECT * FROM gate_entries WHERE client_id=? AND account_id=? AND agent=?').get(clientId, accountId, agent);
        if (!row || row['status'] !== 'filled' || Number(row['filled_qty']) <= 0)
            throw new Error('NO_CONFIRMED_OWNED_ENTRY');
        if (agent.startsWith('key_') && !this.store.apiKeyActive(agent) && !source.startsWith('copy:'))
            throw new Error('AGENT_REVOKED');
        const rule = this.store.getRule(String(row['rule_id']));
        if (!rule || rule.status !== 'active')
            throw new Error('NO_ACTIVE_OWNED_PROTECTION');
        const state = this.store.getState(rule.id);
        const remaining = Number(row['filled_qty']) - state.soldQty;
        if (qty !== undefined && (!Number.isSafeInteger(qty) || qty <= 0 || qty > remaining))
            throw new Error('REDUCTION_EXCEEDS_CONFIRMED_OWNERSHIP');
        if (!(remaining > 0))
            throw new Error('NO_REMAINING_OWNED_SHARES');
        const prior = this.store.db.prepare('SELECT target_sold,requested_at FROM gate_exit_requests WHERE rule_id=?').get(rule.id);
        const unfinished = !!prior && Number(prior['target_sold']) > state.soldQty, requestedAt = unfinished ? Number(prior['requested_at']) : this.now();
        this.store.db.prepare('INSERT OR REPLACE INTO gate_exit_requests(rule_id,target_sold,requested_at,source) VALUES(?,?,?,?)').run(rule.id, Math.max(Number(prior?.['target_sold'] ?? 0), state.soldQty + (qty ?? remaining)), requestedAt, source);
        this.store.saveState({ ...state, selling: state.selling ?? 'user', sellingSince: unfinished || (state.selling && state.selling !== 'user') ? state.sellingSince ?? requestedAt : requestedAt });
        this.audit(accountId, 'gate_owned_exit_requested', { clientId, ruleId: rule.id, agent });
        return { requested: true, ruleId: rule.id, status: 'waiting_for_valid_quote_and_signed_price_floor' };
    }
}
//# sourceMappingURL=gate.js.map