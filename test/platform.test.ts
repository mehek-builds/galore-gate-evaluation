import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { createHttpServer, platformSignature } from '../src/http.js';
import { Store } from '../src/store.js';

const SECRET = 'p'.repeat(48);
const MASTER = 'c'.repeat(64);
const NOW = Date.parse('2026-12-07T06:00:00Z');

type Actor = 'member' | 'agent';

async function start(opts: { secret?: string; alpacaStatus?: number; authFailLimit?: number } = {}) {
  const env = { NIGHT_STOP_PLATFORM_TOKEN: opts.secret ?? SECRET, NIGHT_STOP_MASTER_KEY: MASTER, NIGHT_STOP_CONFIRM_URL: 'https://app.example/#night-stop' };
  const app = createApp({ env, params: DEFAULT_PARAMS, notifier: {}, now: () => NOW });
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fake: typeof fetch = async (url, init) => {
    seen.push({ url: String(url), headers: init?.headers as Record<string, string> });
    const status = opts.alpacaStatus ?? 200;
    return new Response(JSON.stringify(status === 200 ? { account_number: 'PA3TEST', status: 'ACTIVE' } : { message: 'forbidden' }), { status });
  };
  const server = createHttpServer(app, { env, fetchImpl: fake, rateLimit: 1000, authFailLimit: opts.authFailLimit });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** A request signed the way Galore signs it. `tamper` changes something after signing. */
  const signed = async (path: string, subject: string, body: unknown, o: { actor?: Actor | string; email?: string; secret?: string; ts?: number; tamper?: (h: Record<string, string>, b: string) => string } = {}) => {
    const raw = JSON.stringify(body);
    const ts = String(o.ts ?? Date.now());
    const actor = o.actor ?? 'member';
    const email = o.email ?? '';
    const headers: Record<string, string> = {
      'x-night-stop-subject': subject, 'x-night-stop-actor': actor, 'x-night-stop-timestamp': ts,
      'x-night-stop-signature': platformSignature(o.secret ?? SECRET, { ts, method: 'POST', path, subject, actor, email, body: raw }),
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
    };
    if (email) headers['x-night-stop-email'] = email;
    const sent = o.tamper ? o.tamper(headers, raw) : raw;
    const res = await fetch(base + path, { method: 'POST', headers, body: sent });
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> };
  };
  const rpc = (subject: string, method: string, params: unknown = {}, o: Parameters<typeof signed>[3] = {}) =>
    signed('/platform/mcp', subject, { jsonrpc: '2.0', id: 1, method, params }, o);
  const call = (subject: string, name: string, args: unknown = {}, o: Parameters<typeof signed>[3] = {}) => rpc(subject, 'tools/call', { name, arguments: args }, o);
  const keys = (subject: string, body: unknown, o: Parameters<typeof signed>[3] = {}) => signed('/platform/alpaca-keys', subject, body, o);
  return { app, server, base, signed, rpc, call, keys, seen, close: () => server.close() };
}

const GOOD = { keyId: 'PKTESTKEY0000000000000000', secretKey: 'secretsecretsecretsecretsecretsecret1234' };

function giveBroker(t: Awaited<ReturnType<typeof start>>, subject: string) {
  const acct = t.app.store.accountForSubject(subject);
  const broker = new PaperBroker(() => NOW);
  broker.setPosition('NVDA', 20);
  broker.setAsset('NVDA');
  broker.setQuote('NVDA', 169.9, 170.1);
  t.app.overrides.set(acct.id, broker);
  return { acct, broker };
}

describe('platform mode: signed requests', () => {
  it('is off unless a strong platform secret is configured', async () => {
    const t = await start({ secret: 'short' });
    expect((await t.rpc('galore:u1', 'tools/list', {}, { secret: 'short' })).status).toBe(404);
    t.close();
  });

  it('accepts only a valid, fresh signature over exactly this request', async () => {
    const t = await start();
    expect((await t.rpc('galore:u1', 'tools/list')).status).toBe(200);
    expect((await t.rpc('galore:u1', 'tools/list', {}, { secret: 'x'.repeat(48) })).status).toBe(401);
    expect((await t.rpc('galore:u1', 'tools/list', {}, { ts: Date.now() - 6 * 60_000 })).status).toBe(401);   // replay after 5 min
    expect((await t.rpc('galore:u1', 'tools/list', {}, { ts: Date.now() + 6 * 60_000 })).status).toBe(401);
    // Change the subject, the actor or the body after signing: rejected.
    expect((await t.rpc('galore:u1', 'tools/list', {}, { tamper: (h, b) => ((h['x-night-stop-subject'] = 'galore:victim'), b) })).status).toBe(401);
    expect((await t.rpc('galore:u1', 'tools/list', {}, { actor: 'agent', tamper: (h, b) => ((h['x-night-stop-actor'] = 'member'), b) })).status).toBe(401);
    expect((await t.rpc('galore:u1', 'tools/list', {}, { tamper: (_h, b) => b.replace('tools/list', 'tools/call') })).status).toBe(401);
    // No bearer token path exists any more.
    const bearer = await fetch(`${t.base}/platform/mcp`, { method: 'POST', headers: { authorization: `Bearer ${SECRET}`, 'x-night-stop-subject': 'galore:u1', 'content-type': 'application/json' }, body: '{}' });
    expect(bearer.status).toBe(401);
    t.close();
  });

  it('rejects malformed subjects and actors even when signed', async () => {
    const t = await start();
    expect((await t.rpc('', 'tools/list')).status).toBe(400);
    expect((await t.rpc('galore:bad subject', 'tools/list')).status).toBe(400);
    expect((await t.rpc('galore:u1', 'tools/list', {}, { actor: 'admin' })).status).toBe(400);
    t.close();
  });

  it('failed signatures never lock out correctly signed requests', async () => {
    const t = await start({ authFailLimit: 3 });
    for (let i = 0; i < 10; i++) await t.rpc('galore:u1', 'tools/list', {}, { secret: 'y'.repeat(48) });
    expect((await t.rpc('galore:u1', 'tools/list', {}, { secret: 'y'.repeat(48) })).status).toBe(429);
    expect((await t.rpc('galore:u1', 'tools/list')).status).toBe(200);
    t.close();
  });

  it('one account per subject, isolated', async () => {
    const t = await start();
    expect((await t.rpc('galore:u1', 'tools/list')).body.result.tools.length).toBe(36);
    const { acct: a1 } = giveBroker(t, 'galore:u1');
    expect(a1.id).not.toBe(t.app.store.accountForSubject('galore:u2').id);
    const created = await t.call('galore:u1', 'create_protection', { text: 'Protect my 20 NVDA below $160, never sell under $150' });
    const ruleId = created.body.result.structuredContent.rule_id;
    expect((await t.call('galore:u2', 'kill_protection', { rule_id: ruleId })).body.result.isError).toBe(true);
    expect(t.app.store.getRule(ruleId)!.status).toBe('pending');
    t.close();
  });

  it('records the member email for the morning report', async () => {
    const t = await start();
    await t.rpc('galore:u9', 'tools/list', {}, { email: 'm@example.com' });
    expect(t.app.store.accountForSubject('galore:u9').email).toBe('m@example.com');
    t.close();
  });
});

describe('platform mode: who may confirm', () => {
  it('an agent only prepares; the member confirms', async () => {
    const t = await start();
    giveBroker(t, 'galore:u1');
    const created = await t.call('galore:u1', 'create_protection', { text: 'Protect my 20 NVDA below $160, never sell under $150' }, { actor: 'agent' });
    const { rule_id, card_hash } = created.body.result.structuredContent;
    const bySelf = await t.call('galore:u1', 'sign_mandate', { rule_id, card_hash, user_confirmed: true }, { actor: 'agent' });
    expect(bySelf.body.result.isError).toBeFalsy();
    expect(bySelf.body.result.structuredContent).toMatchObject({ needs_member_confirmation: true, confirm_url: 'https://app.example/#night-stop' });
    expect(t.app.store.getRule(rule_id)!.status).toBe('pending');
    const byMember = await t.call('galore:u1', 'sign_mandate', { rule_id, card_hash, user_confirmed: true }, { actor: 'member' });
    expect(byMember.body.result.isError).toBeFalsy();
    expect(t.app.store.getRule(rule_id)!.status).toBe('active');
    expect(t.app.store.getMandate(t.app.store.getRule(rule_id)!.mandateId!)!.signedBy).toBe('galore:u1:member');
    t.close();
  });

  it('only the member can turn on AI confirmation, and then the agent may confirm', async () => {
    const t = await start();
    giveBroker(t, 'galore:u1');
    const denied = await t.call('galore:u1', 'set_ai_confirmation', { enabled: true }, { actor: 'agent' });
    expect(denied.body.result.isError).toBe(true);
    expect(t.app.store.accountForSubject('galore:u1').agentSelfConfirm).toBe(false);
    expect((await t.call('galore:u1', 'set_ai_confirmation', { enabled: true }, { actor: 'member' })).body.result.isError).toBeFalsy();
    const status = await t.call('galore:u1', 'get_status', {}, { actor: 'agent' });
    expect(status.body.result.structuredContent.ai_can_confirm).toBe(true);
    // Host pages read the real rule parameters instead of hard-coding them.
    expect(status.body.result.structuredContent.rule_params).toMatchObject({
      hold_minutes: DEFAULT_PARAMS.holdWindowMs / 60_000, stock_specific_hold_minutes: DEFAULT_PARAMS.stockSpecificHoldMs / 60_000,
      index_drop_pct: DEFAULT_PARAMS.indexDropPct, floor_gap_pct: DEFAULT_PARAMS.floorGapPct, presets: { balanced: { softPct: 8 } },
    });
    const created = await t.call('galore:u1', 'create_protection', { symbol: 'NVDA', preset: 'balanced' }, { actor: 'agent' });
    const { rule_id, card_hash } = created.body.result.structuredContent;
    await t.call('galore:u1', 'sign_mandate', { rule_id, card_hash, user_confirmed: true }, { actor: 'agent' });
    expect(t.app.store.getRule(rule_id)!.status).toBe('active');
    t.close();
  });

  it('only the member can connect a broker', async () => {
    const t = await start();
    expect((await t.keys('galore:u1', GOOD, { actor: 'agent' })).status).toBe(403);
    expect(t.seen).toHaveLength(0);
    t.close();
  });
});

describe('platform mode: broker keys and deletion', () => {
  it('connect_alpaca points the member at the dashboard instead of an OAuth link', async () => {
    const t = await start();
    const r = await t.call('galore:u1', 'connect_alpaca', { mode: 'paper' });
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toMatch(/Night Stop page of your dashboard/);
    t.close();
  });

  it('connects Alpaca paper keys only after Alpaca accepts them, sealed at rest', async () => {
    const t = await start();
    const r = await t.keys('galore:u1', GOOD);
    expect(r).toMatchObject({ status: 200, body: { connected: true, mode: 'paper', alpacaAccount: 'PA3TEST' } });
    expect(t.seen[0]!.url).toBe('https://paper-api.alpaca.markets/v2/account');
    const acct = t.app.store.accountForSubject('galore:u1');
    expect(acct.brokerMode).toBe('paper');
    expect(acct.brokerAuth).not.toContain(GOOD.secretKey);
    expect(JSON.stringify(t.app.store.audit({ accountId: acct.id }))).not.toContain(GOOD.secretKey);
    t.close();
  });

  it('refuses keys Alpaca rejects and malformed keys', async () => {
    const bad = await start({ alpacaStatus: 401 });
    expect((await bad.keys('galore:u1', GOOD)).status).toBe(400);
    expect(bad.app.store.accountForSubject('galore:u1').brokerMode).toBeNull();
    bad.close();
    const t = await start();
    expect((await t.keys('galore:u1', { keyId: 'x', secretKey: 'y' })).status).toBe(400);
    expect((await t.keys('galore:u1', { keyId: GOOD.keyId })).status).toBe(400);
    expect(t.seen).toHaveLength(0);
    t.close();
  });

  it('reconnecting different keys ends protections signed for the old connection', async () => {
    const t = await start();
    await t.keys('galore:u1', GOOD);
    const acct = t.app.store.accountForSubject('galore:u1');
    const rule = t.app.store.createRule(acct.id, { symbol: 'NVDA', qty: 1, softLine: 160, hardFloor: 150, floorMin: 147, sessions: ['overnight'], expiresInDays: 30, preset: null, sourceText: null });
    expect(rule.broker).toBe('alpaca-paper');
    t.app.store.signMandate(acct.id, rule.id, rule.cardHash, 'galore:u1');
    const r = await t.keys('galore:u1', { ...GOOD, keyId: 'PKOTHERKEY00000000000000' });
    expect(r.body.endedProtections).toBe(1);
    expect(t.app.store.getRule(rule.id)!.status).toBe('killed');
    const rows = (await t.call('galore:u1', 'list_protections', { status: 'all' })).body.result.structuredContent.protections;
    expect(rows.find((r: { rule_id: string }) => r.rule_id === rule.id).ended_at).toBe(new Date(NOW).toISOString());
    t.close();
  });

  it('account deletion stops protections, cancels orders and erases the broker keys (member only)', async () => {
    const t = await start();
    await t.keys('galore:u1', GOOD, { email: 'm@example.com' });
    const { acct, broker } = giveBroker(t, 'galore:u1');
    const rule = t.app.store.createRule(acct.id, { symbol: 'NVDA', qty: 20, softLine: 160, hardFloor: 150, floorMin: 147, sessions: ['overnight'], expiresInDays: 30, preset: null, sourceText: null });
    t.app.store.signMandate(acct.id, rule.id, rule.cardHash, 'galore:u1:member');
    await broker.submitLimitSell({ symbol: 'NVDA', qty: 20, limitPrice: 147, clientOrderId: `ns-${rule.id}-1`, extendedHours: true });
    t.app.store.insertOrder({ clientOrderId: `ns-${rule.id}-1`, ruleId: rule.id, mandateId: rule.mandateId ?? t.app.store.getRule(rule.id)!.mandateId!, accountId: acct.id, symbol: 'NVDA', qty: 20, limitPrice: 147, status: 'open', trigger: 'hard', createdAt: NOW });
    expect((await t.signed('/platform/account/delete', 'galore:u1', {}, { actor: 'agent' })).status).toBe(403);
    const r = await t.signed('/platform/account/delete', 'galore:u1', {});
    expect(r).toMatchObject({ status: 200, body: { deleted: true, uncancelledOrders: [] } });
    const after = t.app.store.getAccount(acct.id)!;
    expect([after.brokerMode, after.brokerAuth, after.email, after.deletedAt]).toEqual([null, null, null, NOW]);
    expect(t.app.store.getRule(rule.id)!.status).toBe('killed');
    expect([...broker.orders.values()].every((o) => o.status !== 'open')).toBe(true);
    expect(t.app.store.verifyAuditChain()).toBeNull();
    t.close();
  });

  it('idempotent migration', () => {
    const s = new Store();
    expect(() => (s as unknown as { migrate: () => void }).migrate()).not.toThrow();
    expect(s.accountForSubject('galore:abc').id).toBe(s.accountForSubject('galore:abc').id);
  });
});
