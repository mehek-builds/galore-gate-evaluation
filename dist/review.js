import { z } from 'zod';
import { canonicalJson, newId, sha256 } from './crypto.js';
import { gateIntentSchema } from './gate.js';
import { previewEntryPrompt } from './prompt.js';
import { withDraftQuota } from './draft-quota.js';
export const reviewAnswersSchema = z.object({
    symbol: z.string().regex(/^[A-Z]{1,5}(\.[A-Z])?$/).optional(),
    qty: z.number().int().positive().optional(), notionalUsd: z.number().finite().positive().optional(),
    limitPrice: z.number().finite().positive().optional(), softLine: z.number().finite().positive().optional(),
    stopPrice: z.number().finite().positive().optional(), floorMin: z.number().finite().positive().optional(),
    interpretation: z.string().min(1).max(2000).optional(),
    executionMode: z.literal('immediate_single_order').optional(),
    conditionDisposition: z.enum(['no_condition', 'user_confirmed_condition_now']).optional(),
}).strict();
export class OrderReviews {
    store;
    gate;
    now;
    constructor(store, gate, now = Date.now) {
        this.store = store;
        this.gate = gate;
        this.now = now;
        store.db.exec(`CREATE TABLE IF NOT EXISTS gate_reviews(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,agent TEXT NOT NULL,mandate_id TEXT NOT NULL,
   original_text TEXT NOT NULL,fields TEXT NOT NULL,status TEXT NOT NULL,expires_at INTEGER NOT NULL,card_hash TEXT NOT NULL,
   signed_by TEXT,result TEXT)`);
    }
    row(account, agent, id, member = false) {
        const row = this.store.db.prepare('SELECT * FROM gate_reviews WHERE id=? AND account_id=?').get(id, account);
        if (!row || (!member && row['agent'] !== agent))
            throw new Error('No such order review for this actor');
        return row;
    }
    card(row) {
        const parent = this.store.db.prepare('SELECT card_hash,card,status FROM gate_mandates WHERE id=? AND account_id=?').get(String(row['mandate_id']), String(row['account_id']));
        if (!parent)
            throw new Error('No such account mandate');
        const fields = JSON.parse(String(row['fields']));
        const missing = [];
        for (const key of ['symbol', 'limitPrice', 'softLine', 'stopPrice', 'floorMin'])
            if (fields[key] === undefined)
                missing.push(key);
        if ((fields.qty === undefined) === (fields.notionalUsd === undefined))
            missing.push('exactly one of shares or dollar notional');
        if (!fields.interpretation)
            missing.push('plain-language interpretation including every condition in the original request');
        if (!fields.executionMode)
            missing.push('explicit immediate one-order execution mode');
        if (!fields.conditionDisposition)
            missing.push('whether the member confirms any original condition is satisfied now');
        const { interpretation, executionMode, conditionDisposition, ...order } = fields;
        const parsed = gateIntentSchema.safeParse({ ...order, mandateId: row['mandate_id'], eventId: row['id'], validUntil: this.now() + 60000 });
        if (!parsed.success && !missing.length)
            missing.push('valid supported order fields');
        const card = { reviewId: row['id'], account: row['account_id'], agent: row['agent'], mandateId: row['mandate_id'], mandateHash: parent['card_hash'],
            originalRequest: row['original_text'], interpretation: interpretation ?? null, executionMode: executionMode ?? null, conditionDisposition: conditionDisposition ?? null, fields: order, permissions: JSON.parse(String(parent['card'])),
            reviewExpiresAt: row['expires_at'], sendTtlMs: 60000, singleTargetEventId: row['id'],
            note: 'This review authorizes one immediate order after member confirmation. It does not automate future time, news or earnings conditions. The member must confirm a condition is already satisfied or use a separately signed automated rule. Every send still passes all Gate checks.' };
        return { card, cardHash: sha256(canonicalJson(card)), missing, ready: missing.length === 0, parentStatus: parent['status'] };
    }
    create(account, agent, mandateId, text) {
        if (text.length > 1000 || !text.trim())
            throw new Error('A request of 1 to 1000 characters is required');
        if (/\b(?:withdraw|transfer|sweep)\b/i.test(text))
            throw new Error('Money movement is not an order-review operation');
        const preview = previewEntryPrompt(text);
        if (preview.outcome === 'READ_ONLY')
            return { outcome: 'READ_ONLY', reason: preview.reason };
        return withDraftQuota(this.store, account, this.now(), () => {
            const row = { id: newId('review'), account_id: account, agent, mandate_id: mandateId, original_text: text, fields: canonicalJson(preview.fields ?? {}), status: 'draft', expires_at: this.now() + 30 * 60000 };
            const view = this.card(row);
            this.store.db.prepare("INSERT INTO gate_reviews(id,account_id,agent,mandate_id,original_text,fields,status,expires_at,card_hash) VALUES(?,?,?,?,?,?,'draft',?,?)")
                .run(String(row['id']), account, agent, mandateId, text, String(row['fields']), Number(row['expires_at']), view.cardHash);
            return { reviewId: row['id'], status: 'draft', ...view };
        });
    }
    get(account, agent, id, member = false) { const row = this.row(account, agent, id, member); return { status: row['status'], ...this.card(row), result: row['result'] ? JSON.parse(String(row['result'])) : null }; }
    answer(account, agent, id, raw) {
        const row = this.row(account, agent, id);
        if (row['status'] !== 'draft' || Number(row['expires_at']) <= this.now())
            throw new Error('Review is signed, consumed or expired');
        const answers = reviewAnswersSchema.parse(raw), old = JSON.parse(String(row['fields']));
        // Choosing dollar units removes a prior share answer and vice versa.
        if (answers.qty !== undefined)
            delete old.notionalUsd;
        if (answers.notionalUsd !== undefined)
            delete old.qty;
        row['fields'] = canonicalJson({ ...old, ...answers });
        const view = this.card(row);
        this.store.db.prepare("UPDATE gate_reviews SET fields=?,card_hash=? WHERE id=? AND status='draft'").run(String(row['fields']), view.cardHash, id);
        return { reviewId: id, status: 'draft', ...view };
    }
    confirm(account, actor, id, hash, kind) {
        if (kind !== 'member')
            throw new Error('Only an authenticated member may confirm an order interpretation');
        const row = this.row(account, actor, id, true), view = this.card(row);
        if (row['status'] !== 'draft' || Number(row['expires_at']) <= this.now() || !view.ready || view.cardHash !== hash || row['card_hash'] !== hash)
            throw new Error('An unexpired exact ready review card is required');
        if (view.parentStatus !== 'active')
            throw new Error('The parent entry permission is not active');
        const result = this.store.db.prepare("UPDATE gate_reviews SET status='confirmed',signed_by=? WHERE id=? AND status='draft' AND card_hash=?").run(actor, id, hash);
        if (Number(result.changes) !== 1)
            throw new Error('Review changed during confirmation');
        this.store.appendAudit({ accountId: account, ruleId: null, kind: 'order_interpretation_confirmed', data: { reviewId: id, hash, actor }, ts: this.now() });
        return { reviewId: id, status: 'confirmed' };
    }
    async execute(account, agent, id) {
        const row = this.row(account, agent, id), view = this.card(row);
        if (!['confirmed', 'consumed'].includes(String(row['status'])) || !row['signed_by'] || Number(row['expires_at']) <= this.now() || view.cardHash !== row['card_hash'])
            throw new Error('Exact member-confirmed current review required');
        const fields = JSON.parse(String(row['fields']));
        delete fields.interpretation;
        delete fields.executionMode;
        delete fields.conditionDisposition;
        this.store.db.prepare("UPDATE gate_reviews SET status='consumed' WHERE id=? AND status='confirmed'").run(id);
        // Replays carry the same server-owned event id. The Gate's durable unique
        // allocation permits at most one target, including retries after a crash.
        const result = await this.gate.submit(account, agent, { ...fields, mandateId: row['mandate_id'], eventId: id, validUntil: Math.min(Number(row['expires_at']), this.now() + 60000) });
        this.store.db.prepare('UPDATE gate_reviews SET result=? WHERE id=?').run(canonicalJson(result), id);
        return { reviewId: id, ...result };
    }
}
//# sourceMappingURL=review.js.map