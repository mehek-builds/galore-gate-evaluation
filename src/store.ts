import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson, newApiKey, newId, sha256 } from './crypto.js';
import type { ProtectableSession, Rule, RuleState, RuleStatus, SellTrigger } from './types.js';
import type { RuleDraft } from './parser.js';

export const ACCOUNT_LOCK_TIMEOUT = 'ACCOUNT_LOCK_TIMEOUT';
export const DEFAULT_ACCOUNT_LOCK_WAIT_MS = 15_000;

function settle<T>(fn: () => T | Promise<T>): Promise<T> {
  try { return Promise.resolve(fn()); }
  catch (error) { return Promise.reject(error); }
}

export interface Account {
  id: string;
  name: string;
  brokerMode: 'paper' | 'live' | 'sim' | null;
  brokerAuth: string | null; 
  email: string | null;
  phone: string | null;
  tz: string;
  createdAt: number;
  
  agentSelfConfirm: boolean;
  deletedAt: number | null;
}

export interface Mandate {
  id: string;
  ruleId: string;
  accountId: string;
  cardJson: string;
  cardHash: string;
  signedAt: number;
  signedBy: string;
}

export interface OrderRow {
  clientOrderId: string;
  ruleId: string;
  mandateId: string;
  accountId: string;
  brokerOrderId: string | null;
  symbol: string;
  qty: number;
  limitPrice: number;
  status: 'submitting' | 'open' | 'filled' | 'canceled' | 'rejected' | 'expired' | 'failed' | 'unknown';
  filledQty: number;
  filledAvgPrice: number | null;
  trigger: SellTrigger;
  createdAt: number;
  updatedAt: number;
}

export interface AuditEntry {
  seq: number;
  ts: number;
  accountId: string | null;
  ruleId: string | null;
  kind: string;
  data: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, broker_mode TEXT, broker_auth TEXT,
  email TEXT, phone TEXT, tz TEXT NOT NULL DEFAULT 'America/New_York', created_at INTEGER NOT NULL,
  external_subject TEXT
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), prefix TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE, label TEXT, created_at INTEGER NOT NULL, revoked_at INTEGER, last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS rules (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), symbol TEXT NOT NULL, qty REAL,
  soft_line REAL NOT NULL, hard_floor REAL NOT NULL, floor_min REAL NOT NULL, sessions TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, status TEXT NOT NULL, mandate_id TEXT,
  preset TEXT, source_text TEXT, card_hash TEXT NOT NULL, ended_at INTEGER, end_reason TEXT,
  broker TEXT NOT NULL DEFAULT 'unset'
);
CREATE INDEX IF NOT EXISTS rules_account ON rules(account_id, status);
CREATE TABLE IF NOT EXISTS mandates (
  id TEXT PRIMARY KEY, rule_id TEXT NOT NULL UNIQUE REFERENCES rules(id), account_id TEXT NOT NULL,
  card_json TEXT NOT NULL, card_hash TEXT NOT NULL, signed_at INTEGER NOT NULL, signed_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rule_state (
  rule_id TEXT PRIMARY KEY REFERENCES rules(id), soft_breach_since INTEGER, selling TEXT,
  sold_qty REAL NOT NULL DEFAULT 0, order_seq INTEGER NOT NULL DEFAULT 0,
  night_key TEXT, night_low REAL, night_low_at INTEGER, night_last REAL
);
CREATE TABLE IF NOT EXISTS orders (
  client_order_id TEXT PRIMARY KEY, rule_id TEXT NOT NULL REFERENCES rules(id), mandate_id TEXT NOT NULL REFERENCES mandates(id),
  account_id TEXT NOT NULL, broker_order_id TEXT, symbol TEXT NOT NULL, qty REAL NOT NULL, limit_price REAL NOT NULL,
  status TEXT NOT NULL, filled_qty REAL NOT NULL DEFAULT 0, filled_avg_price REAL, trigger TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS orders_rule ON orders(rule_id, status);
CREATE INDEX IF NOT EXISTS orders_account ON orders(account_id, created_at);
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, account_id TEXT, rule_id TEXT,
  kind TEXT NOT NULL, data TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_account ON audit(account_id, ts);
CREATE INDEX IF NOT EXISTS audit_rule ON audit(rule_id, ts);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TABLE IF NOT EXISTS reports (
  account_id TEXT NOT NULL, report_date TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL,
  delivery TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (account_id, report_date)
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS leases (name TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_states (state TEXT PRIMARY KEY, account_id TEXT NOT NULL, mode TEXT NOT NULL, key_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_pending (nonce TEXT PRIMARY KEY, account_id TEXT NOT NULL, mode TEXT NOT NULL, key_id TEXT NOT NULL, sealed TEXT NOT NULL, expires_at INTEGER NOT NULL);
`;

type Row = Record<string, unknown>;

export function brokerLabel(mode: Account['brokerMode']): string {
  return mode ? `alpaca-${mode}` : 'unset';
}

function toRule(r: Row): Rule {
  return {
    id: String(r['id']),
    accountId: String(r['account_id']),
    symbol: String(r['symbol']),
    qty: r['qty'] === null ? null : Number(r['qty']),
    softLine: Number(r['soft_line']),
    hardFloor: Number(r['hard_floor']),
    floorMin: Number(r['floor_min']),
    sessions: JSON.parse(String(r['sessions'])) as ProtectableSession[],
    createdAt: Number(r['created_at']),
    expiresAt: Number(r['expires_at']),
    status: String(r['status']) as RuleStatus,
    mandateId: r['mandate_id'] ? String(r['mandate_id']) : null,
    preset: (r['preset'] as Rule['preset']) ?? null,
    sourceText: (r['source_text'] as string | null) ?? null,
    cardHash: String(r['card_hash']),
    broker: String(r['broker'] ?? 'unset'),
  };
}

function toOrderRow(r: Row): OrderRow {
  return {
    clientOrderId: String(r['client_order_id']),
    ruleId: String(r['rule_id']),
    mandateId: String(r['mandate_id']),
    accountId: String(r['account_id']),
    brokerOrderId: (r['broker_order_id'] as string | null) ?? null,
    symbol: String(r['symbol']),
    qty: Number(r['qty']),
    limitPrice: Number(r['limit_price']),
    status: String(r['status']) as OrderRow['status'],
    filledQty: Number(r['filled_qty']),
    filledAvgPrice: r['filled_avg_price'] === null ? null : Number(r['filled_avg_price']),
    trigger: String(r['trigger']) as SellTrigger,
    createdAt: Number(r['created_at']),
    updatedAt: Number(r['updated_at']),
  };
}

function rowToState(ruleId: string, r?: Row): RuleState {
  return {
    ruleId,
    lastObservedAt: r?.['last_observed_at'] == null ? null : Number(r['last_observed_at']),
    softBreachSince: r?.['soft_breach_since'] == null ? null : Number(r['soft_breach_since']),
    selling: (r?.['selling'] as SellTrigger | null) ?? null,
    sellingSince: r?.['selling_since'] == null ? null : Number(r['selling_since']),
    soldQty: Number(r?.['sold_qty'] ?? 0),
    orderSeq: Number(r?.['order_seq'] ?? 0),
  };
}

export function ruleCard(rule: Pick<Rule, 'symbol' | 'qty' | 'softLine' | 'hardFloor' | 'floorMin' | 'sessions' | 'expiresAt' | 'accountId' | 'broker'>) {
  return {
    account: rule.accountId,
    broker: rule.broker,
    symbol: rule.symbol,
    shares: rule.qty ?? 'all',
    soft_line: rule.softLine,
    hard_floor: rule.hardFloor,
    lowest_acceptable_price: rule.floorMin,
    sessions: [...rule.sessions].sort(),
    expires_at: new Date(rule.expiresAt).toISOString(),
    order_type: 'limit sell only',
  };
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    const cache = new Map<string, ReturnType<DatabaseSync['prepare']>>();
    const nativePrepare = this.db.prepare.bind(this.db);
    this.db.prepare = ((sql: string) => {
      let statement = cache.get(sql);
      if (!statement) {
        statement = nativePrepare(sql);
        cache.set(sql, statement);
      }
      return statement;
    }) as DatabaseSync['prepare'];
    this.db.exec(SCHEMA);
    this.migrate();
  }

  
  private migrate() {
    const cols = (t: string) => new Set((this.db.prepare(`PRAGMA table_info(${t})`).all() as Row[]).map((r) => String(r['name'])));
    if (!cols('accounts').has('external_subject')) {
      this.db.exec('ALTER TABLE accounts ADD COLUMN external_subject TEXT');
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS accounts_subject ON accounts(external_subject)');
    if (!cols('rules').has('broker')) this.db.exec("ALTER TABLE rules ADD COLUMN broker TEXT NOT NULL DEFAULT 'unset'");
    if (!cols('oauth_states').has('key_id')) this.db.exec("ALTER TABLE oauth_states ADD COLUMN key_id TEXT NOT NULL DEFAULT ''");
    const acctCols = cols('accounts');
    if (!acctCols.has('agent_self_confirm')) this.db.exec('ALTER TABLE accounts ADD COLUMN agent_self_confirm INTEGER NOT NULL DEFAULT 0');
    if (!acctCols.has('deleted_at')) this.db.exec('ALTER TABLE accounts ADD COLUMN deleted_at INTEGER');
    if (!cols('rule_state').has('selling_since')) this.db.exec('ALTER TABLE rule_state ADD COLUMN selling_since INTEGER');
    if (!cols('rule_state').has('last_observed_at')) this.db.exec('ALTER TABLE rule_state ADD COLUMN last_observed_at INTEGER');
  }

  close() {
    this.db.close();
  }

  private txDepth = 0;

  tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.txDepth++;
    try {
      return this.txOuter(fn);
    } finally {
      this.txDepth--;
    }
  }

  private txOuter<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private accountTails = new Map<string, Promise<void>>();
  private heldAccounts = new AsyncLocalStorage<ReadonlyMap<string, { active: boolean }>>();
  /** How long a caller waits for another caller's hold on the same account before failing with ACCOUNT_LOCK_TIMEOUT. */
  lockWaitMs = DEFAULT_ACCOUNT_LOCK_WAIT_MS;

  /**
   * Runs fn while holding this account's lock. Callers on one account run one at a time, in arrival order.
   * The frame is per account and follows the async context: a call made from inside fn for the same account
   * runs at once, a call for another account takes that account's own lock, and an unrelated caller waits.
   * When the lock is free, fn starts before this returns. A waiter that is not granted the lock within
   * waitMs rejects with ACCOUNT_LOCK_TIMEOUT and fn never runs; the queue behind it is unaffected.
   * A hold ends when fn settles: work fn started that runs later (a timer, a promise chain) waits like any other caller.
   */
  withAccount<T>(accountId: string, fn: () => T | Promise<T>, waitMs = this.lockWaitMs): Promise<T> {
    const held = this.heldAccounts.getStore();
    if (held?.get(accountId)?.active) return settle(fn);
    const prev = this.accountTails.get(accountId);
    let release = () => {};
    const mine = new Promise<void>((resolve) => { release = resolve; });
    const tail = prev ? prev.then(() => mine) : mine;
    this.accountTails.set(accountId, tail);
    void tail.then(() => { if (this.accountTails.get(accountId) === tail) this.accountTails.delete(accountId); });
    const hold = { active: true };
    const frame = new Map(held ?? []).set(accountId, hold);
    const run = () => settle(() => this.heldAccounts.run(frame, fn)).finally(() => { hold.active = false; release(); });
    if (!prev) return run();
    return new Promise<T>((resolve, reject) => {
      let expired = false;
      const timer = setTimeout(() => { expired = true; release(); reject(new Error(ACCOUNT_LOCK_TIMEOUT)); }, waitMs);
      timer.unref?.();
      void prev.then(() => {
        if (expired) return;
        clearTimeout(timer);
        return run().then(resolve, reject);
      });
    });
  }

  createAccount(a: { name: string; email?: string | null | undefined; phone?: string | null | undefined; tz?: string | undefined; now?: number | undefined }): Account {
    const id = newId('acct');
    const now = a.now ?? Date.now();
    this.db
      .prepare('INSERT INTO accounts (id, name, email, phone, tz, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, a.name, a.email ?? null, a.phone ?? null, a.tz ?? 'America/New_York', now);
    return this.getAccount(id)!;
  }

  getAccount(id: string): Account | undefined {
    const r = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as Row | undefined;
    if (!r) return undefined;
    return {
      id: String(r['id']),
      name: String(r['name']),
      brokerMode: (r['broker_mode'] as Account['brokerMode']) ?? null,
      brokerAuth: (r['broker_auth'] as string | null) ?? null,
      email: (r['email'] as string | null) ?? null,
      phone: (r['phone'] as string | null) ?? null,
      tz: String(r['tz']),
      createdAt: Number(r['created_at']),
      agentSelfConfirm: Number(r['agent_self_confirm'] ?? 0) === 1,
      deletedAt: r['deleted_at'] === null || r['deleted_at'] === undefined ? null : Number(r['deleted_at']),
    };
  }

  listAccountIds(): string[] {
    return (this.db.prepare('SELECT id FROM accounts').all() as Row[]).map((r) => String(r['id']));
  }

  
  setBroker(accountId: string, mode: Account['brokerMode'], sealedAuth: string | null, now = Date.now()): Promise<string[]> {
    return this.withAccount(accountId, () => this.tx(() => {
      const prev = this.getAccount(accountId);
      if (!prev) throw new Error('no such account');
      const changed = (prev.brokerMode !== null && prev.brokerMode !== mode) || (prev.brokerAuth !== null && prev.brokerAuth !== sealedAuth);
      this.db.prepare('UPDATE accounts SET broker_mode = ?, broker_auth = ? WHERE id = ?').run(mode, sealedAuth, accountId);
      const ended: string[] = [];
      if (changed) {
        for (const r of this.listRules(accountId, ['pending', 'active'])) {
          if (this.endRule(r.id, 'killed', `broker connection changed to ${brokerLabel(mode)}; sign protections again`, now)) ended.push(r.id);
        }
      }
      this.appendAudit({ accountId, ruleId: null, kind: 'broker_set', data: { broker: brokerLabel(mode), endedRules: ended }, ts: now });
      return ended;
    }));
  }

  setAgentSelfConfirm(accountId: string, on: boolean, by: string, now = Date.now()) {
    if (!this.getAccount(accountId)) throw new Error('no such account');
    this.db.prepare('UPDATE accounts SET agent_self_confirm = ? WHERE id = ?').run(on ? 1 : 0, accountId);
    this.appendAudit({ accountId, ruleId: null, kind: on ? 'ai_confirm_on' : 'ai_confirm_off', data: { by }, ts: now });
  }

  
  markDeleted(accountId: string, by: string, now = Date.now()) {
    this.tx(() => {
      for (const r of this.listRules(accountId, ['pending', 'active'])) this.endRule(r.id, 'killed', 'account deleted', now);
      this.db.prepare('UPDATE accounts SET broker_mode = NULL, broker_auth = NULL, email = NULL, phone = NULL, agent_self_confirm = 0, deleted_at = ? WHERE id = ?').run(now, accountId);
      this.db.prepare('UPDATE api_keys SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL').run(now, accountId);
      this.appendAudit({ accountId, ruleId: null, kind: 'account_deleted', data: { by }, ts: now });
    });
  }

  
  endedAt(ruleId: string): number | null {
    const r = this.db.prepare('SELECT ended_at FROM rules WHERE id = ?').get(ruleId) as Row | undefined;
    return r && r['ended_at'] !== null && r['ended_at'] !== undefined ? Number(r['ended_at']) : null;
  }

  apiKeyActive(keyId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM api_keys WHERE id = ? AND revoked_at IS NULL').get(keyId));
  }

  setContact(accountId: string, c: { email?: string | null; phone?: string | null; tz?: string }) {
    const a = this.getAccount(accountId);
    if (!a) throw new Error('no such account');
    this.db
      .prepare('UPDATE accounts SET email = ?, phone = ?, tz = ? WHERE id = ?')
      .run(c.email === undefined ? a.email : c.email, c.phone === undefined ? a.phone : c.phone, c.tz ?? a.tz, accountId);
  }

  
  accountForSubject(subject: string, opts: { email?: string | null; now?: number } = {}): Account {
    if (!/^[a-z][a-z0-9-]{1,30}:[A-Za-z0-9_.@+-]{1,200}$/.test(subject)) throw new Error('invalid platform subject');
    return this.tx(() => {
      const r = this.db.prepare('SELECT id FROM accounts WHERE external_subject = ?').get(subject) as Row | undefined;
      if (r) {
        const a = this.getAccount(String(r['id']))!;
        if (opts.email && opts.email !== a.email) this.setContact(a.id, { email: opts.email });
        return this.getAccount(a.id)!;
      }
      const a = this.createAccount({ name: subject, email: opts.email ?? null, now: opts.now });
      this.db.prepare('UPDATE accounts SET external_subject = ? WHERE id = ?').run(subject, a.id);
      this.appendAudit({ accountId: a.id, ruleId: null, kind: 'account_created', data: { subject }, ts: opts.now });
      return a;
    });
  }

  createApiKey(accountId: string, label: string | null = null, now = Date.now()): { id: string; key: string; prefix: string } {
    if (!this.getAccount(accountId)) throw new Error('no such account');
    const k = newApiKey();
    const id = newId('key');
    this.db
      .prepare('INSERT INTO api_keys (id, account_id, prefix, hash, label, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, accountId, k.prefix, k.hash, label, now);
    return { id, key: k.key, prefix: k.prefix };
  }

  
  resolveApiKey(key: string, now = Date.now()): { keyId: string; accountId: string } | undefined {
    const r = this.db.prepare('SELECT id, account_id FROM api_keys WHERE hash = ? AND revoked_at IS NULL').get(sha256(key)) as Row | undefined;
    if (!r) return undefined;
    this.db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(now, r['id'] as string);
    return { keyId: String(r['id']), accountId: String(r['account_id']) };
  }

  revokeApiKey(keyId: string, now = Date.now()): boolean {
    return Number(this.db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, keyId).changes) > 0;
  }

  
  createRule(accountId: string, draft: RuleDraft, now = Date.now(), gateOwnedSibling = false): Rule {
    return this.tx(() => {
      const clash = this.db
        .prepare("SELECT id, status FROM rules WHERE account_id = ? AND symbol = ? AND status IN ('pending','active')")
        .get(accountId, draft.symbol) as Row | undefined;
      if (clash && !gateOwnedSibling) {
        throw new Error(`${draft.symbol} already has a ${clash['status']} protection (${clash['id']}). Kill it first, then create the new one.`);
      }
      const id = newId('rule');
      const expiresAt = now + draft.expiresInDays * 86_400_000;
      const broker = brokerLabel(this.getAccount(accountId)?.brokerMode ?? null);
      const card = ruleCard({ accountId, broker, symbol: draft.symbol, qty: draft.qty, softLine: draft.softLine, hardFloor: draft.hardFloor, floorMin: draft.floorMin, sessions: draft.sessions, expiresAt });
      const cardHash = sha256(canonicalJson(card));
      this.db
        .prepare(
          `INSERT INTO rules (id, account_id, symbol, qty, soft_line, hard_floor, floor_min, sessions, created_at, expires_at, status, preset, source_text, card_hash, broker)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
        )
        .run(id, accountId, draft.symbol, draft.qty, draft.softLine, draft.hardFloor, draft.floorMin, JSON.stringify(draft.sessions), now, expiresAt, draft.preset, draft.sourceText, cardHash, broker);
      this.db.prepare('INSERT INTO rule_state (rule_id) VALUES (?)').run(id);
      this.appendAudit({ accountId, ruleId: id, kind: 'rule_created', data: { card, cardHash }, ts: now });
      return this.getRule(id)!;
    });
  }

  getRule(id: string): Rule | undefined {
    const r = this.db.prepare('SELECT * FROM rules WHERE id = ?').get(id) as Row | undefined;
    return r ? toRule(r) : undefined;
  }

  listRules(accountId: string, statuses?: RuleStatus[]): Rule[] {
    const rows = this.db.prepare('SELECT * FROM rules WHERE account_id = ? ORDER BY created_at DESC').all(accountId) as Row[];
    const rules = rows.map(toRule);
    return statuses ? rules.filter((r) => statuses.includes(r.status)) : rules;
  }

  
  signMandate(accountId: string, ruleId: string, cardHash: string, signedBy: string, now = Date.now()): Mandate {
    return this.tx(() => {
      const rule = this.getRule(ruleId);
      if (!rule || rule.accountId !== accountId) throw new Error('No such protection on this account.');
      if (rule.status !== 'pending') throw new Error(`Protection is ${rule.status}; only a pending protection can be signed.`);
      if (cardHash !== rule.cardHash) throw new Error('The card hash does not match this protection. Show the user the current card and sign that.');
      if (sha256(canonicalJson(ruleCard(rule))) !== rule.cardHash) throw new Error('The protection fields changed after the card was created.');
      if (now >= rule.expiresAt) throw new Error('This protection card has already expired.');
      const id = newId('mdt');
      const cardJson = canonicalJson(ruleCard(rule));
      this.db
        .prepare('INSERT INTO mandates (id, rule_id, account_id, card_json, card_hash, signed_at, signed_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, ruleId, accountId, cardJson, rule.cardHash, now, signedBy);
      this.db.prepare("UPDATE rules SET status = 'active', mandate_id = ? WHERE id = ?").run(id, ruleId);
      this.appendAudit({ accountId, ruleId, kind: 'mandate_signed', data: { mandateId: id, cardHash: rule.cardHash, signedBy }, ts: now });
      return this.getMandate(id)!;
    });
  }

  getMandate(id: string): Mandate | undefined {
    const r = this.db.prepare('SELECT * FROM mandates WHERE id = ?').get(id) as Row | undefined;
    if (!r) return undefined;
    return {
      id: String(r['id']),
      ruleId: String(r['rule_id']),
      accountId: String(r['account_id']),
      cardJson: String(r['card_json']),
      cardHash: String(r['card_hash']),
      signedAt: Number(r['signed_at']),
      signedBy: String(r['signed_by']),
    };
  }

  endRule(ruleId: string, status: Extract<RuleStatus, 'killed' | 'expired' | 'completed'>, reason: string, now = Date.now()): boolean {
    const rule = this.getRule(ruleId);
    if (!rule || (rule.status !== 'active' && rule.status !== 'pending')) return false;
    this.db.prepare('UPDATE rules SET status = ?, ended_at = ?, end_reason = ? WHERE id = ?').run(status, now, reason, ruleId);
    this.appendAudit({ accountId: rule.accountId, ruleId, kind: `rule_${status}`, data: { reason }, ts: now });
    return true;
  }

  getState(ruleId: string): RuleState {
    const r = this.db.prepare('SELECT * FROM rule_state WHERE rule_id = ?').get(ruleId) as Row | undefined;
    return rowToState(ruleId, r);
  }

  
  getStates(ruleIds: readonly string[]): Map<string, RuleState> {
    const ids = [...new Set(ruleIds)];
    const out = new Map<string, RuleState>();
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const rows = this.db.prepare(`SELECT * FROM rule_state WHERE rule_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as Row[];
      for (const row of rows) out.set(String(row['rule_id']), rowToState(String(row['rule_id']), row));
    }
    for (const id of ids) if (!out.has(id)) out.set(id, rowToState(id));
    return out;
  }

  
  sellsByRule(accountId: string): Map<string, OrderRow[]> {
    const grouped = new Map<string, OrderRow[]>();
    for (const order of (this.db.prepare('SELECT * FROM orders WHERE account_id = ? ORDER BY created_at').all(accountId) as Row[]).map(toOrderRow)) {
      const list = grouped.get(order.ruleId);
      if (list) list.push(order);
      else grouped.set(order.ruleId, [order]);
    }
    return grouped;
  }

  saveState(s: RuleState) {
    this.db
      .prepare('UPDATE rule_state SET soft_breach_since = ?, selling = ?, selling_since = ?, sold_qty = ?, order_seq = ?, last_observed_at = ? WHERE rule_id = ?')
      .run(s.softBreachSince, s.selling, s.sellingSince ?? null, s.soldQty, s.orderSeq, s.lastObservedAt ?? null, s.ruleId);
  }

  
  symbolTriggerStats(since: number): Record<string, { rules: number; triggered: number }> {
    const rows = this.db
      .prepare(
        `SELECT r.symbol AS symbol, COUNT(*) AS rules, SUM(CASE WHEN s.selling_since >= ? THEN 1 ELSE 0 END) AS triggered
         FROM rules r JOIN rule_state s ON s.rule_id = r.id
         WHERE r.status = 'active' OR s.selling_since >= ?
         GROUP BY r.symbol`,
      )
      .all(since, since) as Row[];
    return Object.fromEntries(rows.map((r) => [String(r['symbol']), { rules: Number(r['rules']), triggered: Number(r['triggered'] ?? 0) }]));
  }

  
  aggregateBands(minRules: number, minPerSymbol: number): { available: boolean; activeRules: number; symbols: { symbol: string; rules: number; sharesProtected: number; wholePositionRules: number; floorBand: [number, number] }[] } {
    const rows = this.db.prepare("SELECT symbol, qty, hard_floor FROM rules WHERE status = 'active'").all() as Row[];
    if (rows.length < minRules) return { available: false, activeRules: rows.length, symbols: [] };
    const by = new Map<string, Row[]>();
    for (const r of rows) by.set(String(r['symbol']), [...(by.get(String(r['symbol'])) ?? []), r]);
    const symbols = [];
    for (const [symbol, rs] of [...by.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (rs.length < minPerSymbol) continue;
      const floors = rs.map((r) => Number(r['hard_floor'])).sort((a, b) => a - b);
      const at = (q: number): number => floors[Math.min(floors.length - 1, Math.max(0, Math.round(q * (floors.length - 1))))]!;
      symbols.push({
        symbol,
        rules: rs.length,
        sharesProtected: Math.round(rs.reduce((s, r) => s + (r['qty'] === null ? 0 : Number(r['qty'])), 0) * 1e9) / 1e9,
        wholePositionRules: rs.filter((r) => r['qty'] === null).length,
        floorBand: [Math.floor(at(0.1)), Math.ceil(at(0.9))] as [number, number],
      });
    }
    return { available: true, activeRules: rows.length, symbols };
  }

  
  recordObservation(ruleId: string, nightKey: string, ref: number, ts: number) {
    const r = this.db.prepare('SELECT night_key, night_low FROM rule_state WHERE rule_id = ?').get(ruleId) as Row | undefined;
    if (!r) return;
    if (r['night_key'] !== nightKey || r['night_low'] === null || ref < Number(r['night_low'])) {
      this.db.prepare('UPDATE rule_state SET night_key = ?, night_low = ?, night_low_at = ?, night_last = ? WHERE rule_id = ?').run(nightKey, ref, ts, ref, ruleId);
    } else {
      this.db.prepare('UPDATE rule_state SET night_last = ? WHERE rule_id = ?').run(ref, ruleId);
    }
  }

  getObservation(ruleId: string): { nightKey: string; low: number; lowAt: number; last: number } | undefined {
    const r = this.db.prepare('SELECT night_key, night_low, night_low_at, night_last FROM rule_state WHERE rule_id = ?').get(ruleId) as Row | undefined;
    if (!r || r['night_key'] === null || r['night_low'] === null) return undefined;
    return { nightKey: String(r['night_key']), low: Number(r['night_low']), lowAt: Number(r['night_low_at']), last: Number(r['night_last']) };
  }

  
  insertOrder(o: Omit<OrderRow, 'filledQty' | 'filledAvgPrice' | 'updatedAt' | 'brokerOrderId'>) {
    this.db
      .prepare(
        `INSERT INTO orders (client_order_id, rule_id, mandate_id, account_id, symbol, qty, limit_price, status, trigger, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(o.clientOrderId, o.ruleId, o.mandateId, o.accountId, o.symbol, o.qty, o.limitPrice, o.status, o.trigger, o.createdAt, o.createdAt);
  }

  updateOrder(clientOrderId: string, u: Partial<Pick<OrderRow, 'brokerOrderId' | 'status' | 'filledQty' | 'filledAvgPrice'>>, now = Date.now()) {
    const cur = this.getOrder(clientOrderId);
    if (!cur) throw new Error(`no order ${clientOrderId}`);
    this.db
      .prepare('UPDATE orders SET broker_order_id = ?, status = ?, filled_qty = ?, filled_avg_price = ?, updated_at = ? WHERE client_order_id = ?')
      .run(u.brokerOrderId ?? cur.brokerOrderId, u.status ?? cur.status, u.filledQty ?? cur.filledQty, u.filledAvgPrice === undefined ? cur.filledAvgPrice : u.filledAvgPrice, now, clientOrderId);
  }

  getOrder(clientOrderId: string): OrderRow | undefined {
    const r = this.db.prepare('SELECT * FROM orders WHERE client_order_id = ?').get(clientOrderId) as Row | undefined;
    return r ? toOrderRow(r) : undefined;
  }

  ordersForRule(ruleId: string): OrderRow[] {
    return (this.db.prepare('SELECT * FROM orders WHERE rule_id = ? ORDER BY created_at').all(ruleId) as Row[]).map(toOrderRow);
  }

  
  reconcilableOrders(accountId: string, failedSince: number): OrderRow[] {
    return (
      this.db
        .prepare("SELECT * FROM orders WHERE account_id = ? AND (status IN ('submitting','open') OR (status = 'failed' AND updated_at >= ?)) ORDER BY created_at")
        .all(accountId, failedSince) as Row[]
    ).map(toOrderRow);
  }

  liveOrders(accountId: string): OrderRow[] {
    return (
      this.db.prepare("SELECT * FROM orders WHERE account_id = ? AND status IN ('submitting','open') ORDER BY created_at").all(accountId) as Row[]
    ).map(toOrderRow);
  }

  appendAudit(e: { accountId: string | null; ruleId: string | null; kind: string; data: Record<string, unknown>; ts?: number | undefined }): AuditEntry {
    return this.tx(() => this.appendAuditInner(e));
  }

  private appendAuditInner(e: { accountId: string | null; ruleId: string | null; kind: string; data: Record<string, unknown>; ts?: number | undefined }): AuditEntry {
    const ts = e.ts ?? Date.now();
    const last = this.db.prepare('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1').get() as Row | undefined;
    const prevHash = last ? String(last['hash']) : 'genesis';
    const data = canonicalJson(e.data);
    const hash = sha256(`${prevHash}|${ts}|${e.accountId ?? ''}|${e.ruleId ?? ''}|${e.kind}|${data}`);
    const r = this.db
      .prepare('INSERT INTO audit (ts, account_id, rule_id, kind, data, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(ts, e.accountId, e.ruleId, e.kind, data, prevHash, hash);
    return { seq: Number(r.lastInsertRowid), ts, accountId: e.accountId, ruleId: e.ruleId, kind: e.kind, data: e.data, prevHash, hash };
  }

  audit(filter: { accountId?: string | undefined; ruleId?: string | undefined; since?: number | undefined; until?: number | undefined; limit?: number | undefined } = {}): AuditEntry[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.accountId) (where.push('account_id = ?'), args.push(filter.accountId));
    if (filter.ruleId) (where.push('rule_id = ?'), args.push(filter.ruleId));
    if (filter.since !== undefined) (where.push('ts >= ?'), args.push(filter.since));
    if (filter.until !== undefined) (where.push('ts < ?'), args.push(filter.until));
    const sql = `SELECT * FROM audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq ${filter.limit ? 'DESC LIMIT ?' : 'ASC'}`;
    if (filter.limit) args.push(Math.min(Math.max(1, Math.floor(filter.limit)), 5000));
    const rows = (this.db.prepare(sql).all(...args) as Row[]).map((r) => ({
      seq: Number(r['seq']),
      ts: Number(r['ts']),
      accountId: (r['account_id'] as string | null) ?? null,
      ruleId: (r['rule_id'] as string | null) ?? null,
      kind: String(r['kind']),
      data: JSON.parse(String(r['data'])) as Record<string, unknown>,
      prevHash: String(r['prev_hash']),
      hash: String(r['hash']),
    }));
    return filter.limit ? rows.reverse() : rows;
  }

  
  verifyAuditChain(): number | null {
    let prev = 'genesis';
    
    for (const r of this.db.prepare('SELECT * FROM audit ORDER BY seq').iterate() as Iterable<Row>) {
      const h = sha256(`${prev}|${r['ts']}|${r['account_id'] ?? ''}|${r['rule_id'] ?? ''}|${r['kind']}|${r['data']}`);
      if (r['prev_hash'] !== prev || r['hash'] !== h) return Number(r['seq']);
      prev = String(r['hash']);
    }
    return null;
  }

  
  saveReport(accountId: string, date: string, body: string, now = Date.now()) {
    this.db.prepare('INSERT OR REPLACE INTO reports (account_id, report_date, body, created_at, delivery) VALUES (?, ?, ?, ?, COALESCE((SELECT delivery FROM reports WHERE account_id = ? AND report_date = ?), \'{}\'))').run(accountId, date, body, now, accountId, date);
  }

  getReport(accountId: string, date?: string): { date: string; body: string; createdAt: number; delivery: Record<string, unknown> } | undefined {
    const r = (date
      ? this.db.prepare('SELECT * FROM reports WHERE account_id = ? AND report_date = ?').get(accountId, date)
      : this.db.prepare('SELECT * FROM reports WHERE account_id = ? ORDER BY report_date DESC LIMIT 1').get(accountId)) as Row | undefined;
    return r ? { date: String(r['report_date']), body: String(r['body']), createdAt: Number(r['created_at']), delivery: JSON.parse(String(r['delivery'])) } : undefined;
  }

  setReportDelivery(accountId: string, date: string, delivery: Record<string, unknown>) {
    this.db.prepare('UPDATE reports SET delivery = ? WHERE account_id = ? AND report_date = ?').run(JSON.stringify(delivery), accountId, date);
  }

  getSetting(key: string): string | undefined {
    const r = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as Row | undefined;
    return r ? String(r['value']) : undefined;
  }

  setSetting(key: string, value: string) {
    this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  }

  platformHalted(): boolean {
    return this.getSetting('platform_halt') === '1';
  }

  
  acquireLease(name: string, holder: string, ttlMs: number, now = Date.now()): boolean {
    return this.tx(() => {
      const r = this.db.prepare('SELECT holder, expires_at FROM leases WHERE name = ?').get(name) as Row | undefined;
      if (r && String(r['holder']) !== holder && Number(r['expires_at']) > now) return false;
      this.db.prepare('INSERT OR REPLACE INTO leases (name, holder, expires_at) VALUES (?, ?, ?)').run(name, holder, now + ttlMs);
      return true;
    });
  }

  saveOauthState(state: string, accountId: string, mode: 'paper' | 'live', keyId: string, expiresAt: number) {
    this.db.prepare('INSERT INTO oauth_states (state, account_id, mode, key_id, expires_at) VALUES (?, ?, ?, ?, ?)').run(state, accountId, mode, keyId, expiresAt);
  }

  takeOauthState(state: string, now = Date.now()): { accountId: string; mode: 'paper' | 'live'; keyId: string } | undefined {
    return this.tx(() => {
      const r = this.db.prepare('SELECT * FROM oauth_states WHERE state = ?').get(state) as Row | undefined;
      this.db.prepare('DELETE FROM oauth_states WHERE state = ? OR expires_at < ?').run(state, now);
      if (!r || Number(r['expires_at']) < now || !this.apiKeyActive(String(r['key_id']))) return undefined;
      return { accountId: String(r['account_id']), mode: String(r['mode']) as 'paper' | 'live', keyId: String(r['key_id']) };
    });
  }

  savePendingConnection(nonce: string, p: { accountId: string; mode: 'paper' | 'live'; keyId: string; sealed: string; expiresAt: number }) {
    this.db.prepare('INSERT INTO oauth_pending (nonce, account_id, mode, key_id, sealed, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(nonce, p.accountId, p.mode, p.keyId, p.sealed, p.expiresAt);
  }

  takePendingConnection(nonce: string, now = Date.now()): { accountId: string; mode: 'paper' | 'live'; sealed: string } | undefined {
    return this.tx(() => {
      const r = this.db.prepare('SELECT * FROM oauth_pending WHERE nonce = ?').get(nonce) as Row | undefined;
      this.db.prepare('DELETE FROM oauth_pending WHERE nonce = ? OR expires_at < ?').run(nonce, now);
      if (!r || Number(r['expires_at']) < now || !this.apiKeyActive(String(r['key_id']))) return undefined;
      return { accountId: String(r['account_id']), mode: String(r['mode']) as 'paper' | 'live', sealed: String(r['sealed']) };
    });
  }
}
