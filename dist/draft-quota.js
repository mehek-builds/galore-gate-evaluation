import { z } from 'zod';
import { etParts } from './sessions.js';
export const draftKindSchema = z.enum(['mandate', 'review', 'automation', 'copy']);
const tables = { mandate: ['gate_mandates', 'account_id', 'pending'], review: ['gate_reviews', 'account_id', 'draft'], automation: ['gate_automations', 'account_id', 'pending'], copy: ['gate_copy_groups', 'leader_account', 'pending'] };
/** One account quota across all keys and draft types, allocated with the insert. */
export function withDraftQuota(store, account, now, create) {
    return store.tx(() => {
        store.db.exec('CREATE TABLE IF NOT EXISTS gate_draft_budgets(account_id TEXT PRIMARY KEY,day TEXT NOT NULL,day_count INTEGER NOT NULL,minute_at INTEGER NOT NULL,minute_count INTEGER NOT NULL)');
        const prior = store.db.prepare('SELECT * FROM gate_draft_budgets WHERE account_id=?').get(account), day = etParts(now).date;
        if (prior && now < Number(prior['minute_at']))
            throw new Error('DRAFT_CLOCK_MOVED_BACK');
        const daily = prior?.['day'] === day ? Number(prior['day_count']) : 0, minute = prior && now - Number(prior['minute_at']) < 60000 ? Number(prior['minute_count']) : 0;
        if (daily >= 40)
            throw new Error('DRAFT_DAILY_LIMIT: account maximum 40 new drafts per day across all tools');
        if (minute >= 10)
            throw new Error('DRAFT_RATE_LIMIT: account maximum 10 new drafts per minute across all tools');
        let pending = 0;
        for (const [table, column, status] of Object.values(tables)) {
            if (!store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table))
                continue;
            pending += Number(store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column}=? AND status=?`).get(account, status)?.['n'] ?? 0);
        }
        if (pending >= 100)
            throw new Error('DRAFT_PENDING_LIMIT: discard unsigned drafts or confirm their exact cards before creating more');
        store.db.prepare('INSERT OR REPLACE INTO gate_draft_budgets(account_id,day,day_count,minute_at,minute_count) VALUES(?,?,?,?,?)').run(account, day, daily + 1, minute ? Number(prior['minute_at']) : now, minute + 1);
        return create();
    });
}
export function discardDraft(store, account, rawKind, id, actor, actorKind, now) {
    if (actorKind !== 'member')
        throw new Error('Only an authenticated member may discard an unsigned draft');
    const kind = draftKindSchema.parse(rawKind), [table, column, status] = tables[kind];
    return store.tx(() => {
        const unsignedCopy = kind === 'copy' ? " AND signatures='{}'" : '';
        const changed = store.db.prepare(`DELETE FROM ${table} WHERE id=? AND ${column}=? AND status=?${unsignedCopy}`).run(id, account, status);
        if (!Number(changed.changes))
            throw new Error('Owned unsigned draft required; active or signed records cannot be discarded');
        store.appendAudit({ accountId: account, ruleId: null, kind: 'unsigned_draft_discarded', data: { draftKind: kind, draftId: id, actor }, ts: now });
        return { discarded: true, protectionPreserved: true, quotaReset: false };
    });
}
//# sourceMappingURL=draft-quota.js.map