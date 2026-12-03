import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { createHttpServer } from '../src/http.js';
import { SimClock } from '../src/sim.js';

const START = Date.parse('2026-12-07T06:00:00Z');
let app: App;
let server: Server;
let base: string;
let keyA: string;
let keyB: string;
let acctA: string;
let broker: PaperBroker;
const clock = new SimClock(START);

async function client(key: string) {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  return c;
}

type CallResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: args })) as CallResult;

beforeAll(async () => {
  app = createApp({ now: clock.now, env: {}, params: { ...DEFAULT_PARAMS }, notifier: {} });
  const a = app.store.createAccount({ name: 'alice' });
  const b = app.store.createAccount({ name: 'bob' });
  acctA = a.id;
  keyA = app.store.createApiKey(a.id).key;
  keyB = app.store.createApiKey(b.id).key;
  broker = new PaperBroker(clock.now);
  broker.setPosition('NVDA', 20);
  broker.setPosition('AAPL', 10);
  broker.setAsset('NVDA');
  broker.setAsset('AAPL', { overnightTradable: false });
  broker.setQuote('NVDA', 169.9, 170.1);
  broker.setQuote('AAPL', 199.9, 200.1);
  app.overrides.set(a.id, broker);
  server = createHttpServer(app, { env: {}, rateLimit: 1000 });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

describe('HTTP auth', () => {
  it('health is open', async () => {
    expect(await (await fetch(`${base}/health`)).json()).toEqual({ ok: true, service: 'night-stop' });
  });

  it.each([
    ['no header', {}],
    ['wrong scheme', { authorization: `Basic ${'x'.repeat(10)}` }],
    ['malformed key', { authorization: 'Bearer hello' }],
    ['unknown key', { authorization: `Bearer ns_live_${'A'.repeat(43)}` }],
  ])('rejects %s with 401', async (_n, headers) => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: '{}' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('rejects revoked keys', async () => {
    const k = app.store.createApiKey(acctA, 'temp');
    expect((await client(k.key)).getServerVersion()?.name).toBe('night-stop');
    app.store.revokeApiKey(k.id);
    await expect(client(k.key)).rejects.toThrow();
  });

  it('rejects oversized and malformed bodies', async () => {
    const h = { authorization: `Bearer ${keyA}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    expect((await fetch(`${base}/mcp`, { method: 'POST', headers: h, body: 'x'.repeat(300 * 1024) })).status).toBe(413);
    expect((await fetch(`${base}/mcp`, { method: 'POST', headers: h, body: '{nope' })).status).toBe(400);
    expect((await fetch(`${base}/mcp`, { method: 'GET', headers: h })).status).toBe(405);
  });

  it('rate-limits per key', async () => {
    const s = createHttpServer(app, { env: {}, rateLimit: 2 });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/mcp`;
    const h = { authorization: `Bearer ${keyA}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await fetch(url, { method: 'POST', headers: h, body })).status);
    s.close();
    expect(codes[2]).toBe(429);
  });
});

describe('MCP tools', () => {
  it('combined flow over actual MCP HTTP: member signature, checked entry, replay hold and owned close', async()=>{
    const acctA=app.store.createAccount({name:'isolated-combined-mcp'}).id;
    const keyA=app.store.createApiKey(acctA).key;
    const broker=new PaperBroker(clock.now);app.overrides.set(acctA,broker);
    const original=clock.t,originalQuotes=new Map([...broker.quotes].map(([s,q])=>[s,{...q}]));clock.t=Date.parse('2026-12-07T15:00:00Z');
    try{
      broker.setAsset('MSFT');broker.setQuote('MSFT',99.98,100);
      for(const s of ['NVDA','AAPL']){const p=broker.positions.get(s);if(p)broker.setQuote(s,p.avg,p.avg+.02);}
      const c=await client(keyA),agent=app.store.resolveApiKey(keyA)!.keyId;
      const draft=await call(c,'draft_order_mandate',{permissions:{agents:[agent],symbols:['MSFT'],maxQty:5,maxOrderUsd:500,maxExposureUsd:50000,maxRiskUsd:20,maxDailyLossUsd:10000,maxEntriesPerDay:5,maxEntriesPerSymbol:2,maxPriceDeviationPct:1,expiresAt:clock.now()+86400_000,resizeDown:false,minRetainedPct:25,syntheticProtectionAccepted:true,protectionSessions:['regular','overnight']}});
      expect(draft.isError).toBeFalsy();const d=draft.structuredContent as {mandateId:string;cardHash:string};
      expect((await call(c,'sign_order_mandate',{mandate_id:d.mandateId,card_hash:d.cardHash})).isError).toBe(true);
      app.gate.sign(acctA,d.mandateId,d.cardHash,'member-test','member');
      const order={mandateId:d.mandateId,eventId:'mcp-entry',symbol:'MSFT',qty:5,limitPrice:100,softLine:99,stopPrice:98,floorMin:97,validUntil:clock.now()+60000};
      const placed=await call(c,'submit_checked_order',{order});expect(placed.structuredContent?.outcome).toBe('PASS');
      const again=await call(c,'submit_checked_order',{order});expect(again.structuredContent?.reason).toBe('EVENT_ALREADY_ALLOCATED');
      expect((await call(c,'revoke_order_mandate',{mandate_id:d.mandateId})).isError).toBe(true); // an agent key cannot revoke on the member's behalf
      expect((await call(c,'halt_entries')).structuredContent?.protectionPreserved).toBe(true);
      const exit=await call(c,'close_owned_entry',{client_order_id:placed.structuredContent!.clientOrderId});expect(exit.isError).toBeFalsy();
      await app.runner.tick();expect(broker.positions.has('MSFT')).toBe(false);await c.close();
    }finally{clock.t=original;broker.quotes.clear();for(const [s,q] of originalQuotes)broker.quotes.set(s,q);}
  });
  it('lists the tools', async () => {
    const c = await client(keyA);
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'check_eligibility', 'connect_alpaca', 'create_protection', 'get_audit_log', 'get_morning_report', 'get_status',
      'kill_all', 'kill_protection', 'list_positions', 'list_protections', 'preview_protection', 'set_ai_confirmation', 'sign_mandate',
      'draft_order_mandate', 'get_order_mandate','sign_order_mandate', 'submit_checked_order', 'halt_entries', 'revoke_order_mandate', 'gate_status',
      'preview_checked_order', 'close_owned_entry',
      'start_order_review','answer_order_review','get_order_review','confirm_order_review','execute_order_review',
      'draft_order_automation','sign_order_automation','list_order_automations','stop_order_automation',
      'draft_copy_reconciliation','sign_copy_reconciliation','list_copy_reconciliations','stop_copy_reconciliation',
      'discard_gate_draft',
    ].sort());
  });

  it('full flow: preview -> create -> sign -> protected -> kill', async () => {
    const c = await client(keyA);
    const st = await call(c, 'get_status');
    expect(st.structuredContent).toMatchObject({ session: 'overnight', broker: 'paper-sim (sim)', night_stop_can_trade_now: true });

    const pos = await call(c, 'list_positions');
    expect(JSON.stringify(pos.structuredContent)).toMatch(/"AAPL".*"overnight_tradable":"no"/s);

    const prev = await call(c, 'preview_protection', { text: 'Protect my 20 NVDA below $160, never sell under $150' });
    expect(prev.isError).toBeFalsy();
    const card = prev.structuredContent!.card as Record<string, number>;
    expect(card).toMatchObject({ symbol: 'NVDA', shares: 20 });
    // R7a trigger jitter moves each level down by a few cents (at most 0.15%), off round numbers.
    for (const [k, v] of [['soft_line', 160], ['hard_floor', 150]] as const) {
      expect(card[k]).toBeLessThanOrEqual(v);
      expect(card[k]).toBeGreaterThanOrEqual(+(v * (1 - 0.0015)).toFixed(2));
    }
    expect(card.lowest_acceptable_price).toBeLessThanOrEqual(card.hard_floor!);
    expect(app.store.listRules(acctA)).toHaveLength(0);

    const created = await call(c, 'create_protection', { text: 'Protect my 20 NVDA below $160, never sell under $150' });
    const { rule_id, card_hash } = created.structuredContent as { rule_id: string; card_hash: string };
    expect(app.store.getRule(rule_id)!.status).toBe('pending');

    const dup = await call(c, 'create_protection', { symbol: 'NVDA', preset: 'careful' });
    expect(dup.isError).toBe(true);
    expect(dup.content[0]!.text).toMatch(/already has a pending/);

    const badSign = await call(c, 'sign_mandate', { rule_id, card_hash: 'f'.repeat(64), user_confirmed: true });
    expect(badSign.isError).toBe(true);
    const noConfirm = await call(c, 'sign_mandate', { rule_id, card_hash, user_confirmed: false });
    expect(noConfirm.isError).toBe(true);

    // An API key is an agent: by default it only prepares the protection, and the member confirms.
    const prepared = await call(c, 'sign_mandate', { rule_id, card_hash, user_confirmed: true });
    expect(prepared.isError).toBeFalsy();
    expect(prepared.structuredContent).toMatchObject({ needs_member_confirmation: true });
    expect(app.store.getRule(rule_id)!.status).toBe('pending');
    // The agent cannot switch AI confirmation on for itself.
    expect((await call(c, 'set_ai_confirmation', { enabled: true })).isError).toBe(true);
    // Once the member (here: the account admin) allows it, the agent's confirm activates the protection.
    app.store.setAgentSelfConfirm(acctA, true, 'test-member');
    const signed = await call(c, 'sign_mandate', { rule_id, card_hash, user_confirmed: true });
    expect(signed.isError).toBeFalsy();
    expect(app.store.getRule(rule_id)!.status).toBe('active');
    const again = await call(c, 'sign_mandate', { rule_id, card_hash, user_confirmed: true });
    expect(again.isError).toBe(true);

    // The agent cannot widen an active rule: a new rule on the same symbol is refused until this one is killed.
    expect((await call(c, 'create_protection', { symbol: 'NVDA', soft_line: 100, hard_floor: 50 })).isError).toBe(true);

    // Overnight: crash through the floor -> the runner sells via the guarded ladder.
    // R7: a hard-floor sale starts after a rule-specific 0-30 s delay and pauses between slices, so tick for up to 2 minutes.
    for (let i = 0; i < 24 && app.store.getRule(rule_id)!.status === 'active'; i++) {
      broker.setQuote('NVDA', 148, 148.2);
      for (const s of ['QQQ', 'SPY']) broker.setQuote(s, 499.9, 500.1);
      await app.runner.tick();
      clock.advance(5_000);
    }
    const list = await call(c, 'list_protections', { status: 'all' });
    expect(JSON.stringify(list.structuredContent)).toMatch(/"sold_shares":20/);

    const audit = await call(c, 'get_audit_log', { rule_id });
    const kinds = (audit.structuredContent!.entries as { kind: string }[]).map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['rule_created', 'mandate_signed', 'trigger', 'order_placed', 'fill', 'rule_completed']));

    const rep = await call(c, 'get_morning_report');
    expect(rep.content[0]!.text).toMatch(/Fell below your hard floor/);

    const kill = await call(c, 'kill_protection', { rule_id });
    expect(kill.content[0]!.text).toMatch(/already not active/);
  });

  it('accounts are isolated: another key cannot see or kill alice’s rules', async () => {
    const alice = await client(keyA);
    const created = await call(alice, 'create_protection', { symbol: 'AAPL', soft_line: 190, hard_floor: 180 });
    const { rule_id, card_hash } = created.structuredContent as { rule_id: string; card_hash: string };
    const bob = await client(keyB);
    expect((await call(bob, 'list_protections')).structuredContent).toMatchObject({ protections: [] });
    expect((await call(bob, 'sign_mandate', { rule_id, card_hash, user_confirmed: true })).isError).toBe(true);
    expect((await call(bob, 'kill_protection', { rule_id })).isError).toBe(true);
    expect((await call(bob, 'get_audit_log', { rule_id })).isError).toBe(true);
    expect((await call(bob, 'list_positions')).content[0]!.text).toMatch(/No broker connected/);
    expect(app.store.getRule(rule_id)!.status).toBe('pending');
    await call(alice, 'kill_all', { confirm: true });
    expect(app.store.getRule(rule_id)!.status).toBe('killed');
  });

  it('validates inputs', async () => {
    const c = await client(keyA);
    const bad = [
      ['preview_protection', { symbol: 'TOOLONGSYM' }],
      ['preview_protection', { symbol: 'NVDA', soft_line: -5, hard_floor: 1 }],
      ['preview_protection', { symbol: 'NVDA', expires_in_days: 0 }],
      ['preview_protection', { symbol: 'NVDA', sessions: ['regular'] }],
      ['preview_protection', {}],
      ['check_eligibility', { symbol: '../etc' }],
      ['get_morning_report', { date: 'yesterday' }],
      ['kill_all', {}],
    ] as const;
    for (const [name, args] of bad) {
      const r = await call(c, name, args as Record<string, unknown>);
      expect(r.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
  });

  it('connect_alpaca explains how to connect when OAuth is not configured', async () => {
    const bob = await client(keyB);
    const r = await call(bob, 'connect_alpaca', { mode: 'paper' });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/ALPACA_KEY_ID/);
  });
});

describe('Alpaca OAuth callback', () => {
  it('exchanges the code, seals the token, and rejects reused state', async () => {
    const env = {
      ALPACA_OAUTH_CLIENT_ID: 'cid', ALPACA_OAUTH_CLIENT_SECRET: 'secret', NIGHT_STOP_PUBLIC_URL: 'https://ns.example', NIGHT_STOP_MASTER_KEY: 'a'.repeat(64),
    };
    const oapp = createApp({ env, params: DEFAULT_PARAMS, notifier: {} });
    const acct = oapp.store.createAccount({ name: 'o' });
    const key = oapp.store.createApiKey(acct.id).key;
    const seen: string[] = [];
    const fake: typeof fetch = async (url, init) => {
      seen.push(`${url} ${init?.body}`);
      return new Response(JSON.stringify({ access_token: 'tok123', token_type: 'bearer' }), { status: 200 });
    };
    const s = createHttpServer(oapp, { env, fetchImpl: fake });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const b = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const c = new Client({ name: 't', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${b}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
    const r = (await c.callTool({ name: 'connect_alpaca', arguments: { mode: 'paper' } })) as CallResult;
    const link = new URL(r.content[0]!.text.match(/https:\/\/app\.alpaca\.markets\S+/)![0]);
    expect(link.searchParams.get('env')).toBe('paper');
    expect(link.searchParams.get('redirect_uri')).toBe('https://ns.example/oauth/alpaca/callback');
    const state = link.searchParams.get('state')!;
    const cb = await fetch(`${b}/oauth/alpaca/callback?code=xyz&state=${state}`);
    expect(cb.status).toBe(200);
    expect(seen[0]).toMatch(/oauth\/token grant_type=authorization_code&code=xyz&client_id=cid&client_secret=secret/);
    // Not connected until the person confirms the account shown on the page.
    expect(oapp.store.getAccount(acct.id)!.brokerMode).toBeNull();
    const page = await cb.text();
    expect(page).not.toContain('tok123');
    const nonce = page.match(/name="nonce" value="([^"]+)"/)![1]!;
    const confirm = await fetch(`${b}/oauth/alpaca/confirm`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `nonce=${nonce}` });
    expect(confirm.status).toBe(200);
    expect((await fetch(`${b}/oauth/alpaca/confirm`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `nonce=${nonce}` })).status).toBe(400);
    const stored = oapp.store.getAccount(acct.id)!;
    expect(stored.brokerMode).toBe('paper');
    expect(stored.brokerAuth).not.toContain('tok123');
    expect(JSON.parse(oapp.box!.open(stored.brokerAuth!))).toEqual({ type: 'oauth', accessToken: 'tok123' });
    expect(oapp.brokerFor(acct.id)?.mode).toBe('paper');
    expect((await fetch(`${b}/oauth/alpaca/callback?code=xyz&state=${state}`)).status).toBe(400);
    s.close();
  });
});
