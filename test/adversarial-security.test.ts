/**
 * Adversarial review tests. Every test here encodes the behaviour Night Stop SHOULD have;
 * a failing test is a confirmed issue. See the review report for severity and fixes.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/app.js';
import { AlpacaBroker } from '../src/broker/alpaca.js';
import { PaperBroker } from '../src/broker/paper.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { createHttpServer } from '../src/http.js';
import { planSlice } from '../src/ladder.js';
import { parseProtection } from '../src/parser.js';
import { SimClock } from '../src/sim.js';
import type { LimitSellRequest } from '../src/types.js';

const START = Date.parse('2026-12-07T06:00:00Z'); // Monday 1:00 a.m. ET, overnight session
const ctx = { positions: { NVDA: 100, AAPL: 50 }, prices: { NVDA: 170, AAPL: 200 } };
const H = (key: string) => ({ authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' });

async function listen(s: Server): Promise<string> {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

type CallResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };

// ---------------------------------------------------------------------------------------------
// Parser: misreads that still validate (the worst case: a signed card the user did not mean)
// ---------------------------------------------------------------------------------------------
describe('parser misreads that still validate', () => {
  it('P1 "20 of my NVDA" must protect 20 shares, not the whole position', () => {
    const r = parseProtection({ text: 'Protect 20 of my NVDA below $160, never sell under $150' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.draft.qty).toBe(20);
  });

  it('P2 "25% of my NVDA" must not silently become ALL shares', () => {
    const r = parseProtection({ text: 'Protect 25% of my NVDA below $160, never sell under $150' }, ctx);
    if (r.ok) expect(r.draft.qty).toBe(25); // 25% of 100; anything but null (= all)
  });

  it('P3 an explicit "hard floor $150" must not be dropped in favour of a later "never sell under $145"', () => {
    const r = parseProtection({ text: 'Protect my 20 NVDA below $160, hard floor $150, never sell under $145' }, ctx);
    if (r.ok) {
      // R7a jitter moves the floor a few cents below $150, never above it and never more than about 0.15%.
      expect(r.draft.hardFloor).toBeLessThan(150);
      expect(r.draft.hardFloor).toBeGreaterThanOrEqual(149.76);
      expect(r.draft.floorMin).toBeGreaterThanOrEqual(145); // "never sell under $145" must hold
    }
  });

  // OPEN PRODUCT QUESTION (raised with the founder): the PRD maps "never sell under $150" to hard floor $150
  // with a lowest acceptable price of $147 (floor minus 2%). That is kept here on purpose, and the card the user
  // signs shows "Lowest acceptable price $147.00" explicitly. If the PRD changes, flip this test to >= 150.
  it('P4 PRD example: "never sell under $150" follows the PRD (floor $150, lowest acceptable $147, shown on the card)', () => {
    const r = parseProtection({ text: 'Protect my 20 NVDA below $160, never sell under $150' }, ctx);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.draft.floorMin).toBe(147); // from the user's $150, not the jittered floor
      expect(r.draft.hardFloor).toBeLessThan(150); // R7a jitter: a few cents below, off the round number
      expect(r.draft.hardFloor).toBeGreaterThanOrEqual(149.76);
    }
  });

  it('P5 "hard floor 15 percent" must not become a $15 hard floor', () => {
    const r = parseProtection({ text: 'Protect my 20 NVDA below $160, hard floor 15 percent' }, ctx);
    if (r.ok) expect(r.draft.hardFloor).toBeGreaterThan(100);
  });

  it('P6 "for 3 months" must not silently become the 30-day default', () => {
    const r = parseProtection({ text: 'Protect my 20 NVDA below $160, never sell under $150 for 3 months' }, ctx);
    if (r.ok) expect(r.draft.expiresInDays).not.toBe(30);
  });

  it('P7 structured symbol must not silently take levels written for a different symbol in text', () => {
    const r = parseProtection({ symbol: 'AAPL', text: 'Protect my 20 NVDA below $160, never sell under $150' }, ctx);
    expect(r.ok).toBe(false);
  });

  it('P8 word fragments must not match held one-letter tickers ("shares" -> S)', () => {
    const r = parseProtection({ text: 'Protect 20 shares of NVDA below $160, never sell under $150' }, { positions: { NVDA: 100, S: 10 }, prices: { NVDA: 170, S: 20 } });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.draft.symbol).toBe('NVDA');
  });
});

// ---------------------------------------------------------------------------------------------
// Kill switch race: a kill during an in-flight order submission leaves a live sell order
// ---------------------------------------------------------------------------------------------
class GatedBroker extends PaperBroker {
  gate: Promise<void> | null = null;
  release: () => void = () => {};
  entered: () => void = () => {};
  enteredP: Promise<void>;
  constructor(now: () => number) {
    super(now);
    this.enteredP = new Promise((r) => (this.entered = r));
    this.gate = new Promise((r) => (this.release = r));
  }
  override async submitLimitSell(req: LimitSellRequest) {
    this.entered();
    await this.gate;
    return super.submitLimitSell(req);
  }
}

describe('kill switch', () => {
  it('K1 kill_protection during an in-flight submit must not leave a live sell order behind', async () => {
    const clock = new SimClock(START);
    const app = createApp({ now: clock.now, env: {}, params: { ...DEFAULT_PARAMS }, notifier: {} });
    const acct = app.store.createAccount({ name: 'k' });
    const broker = new GatedBroker(clock.now);
    broker.setPosition('NVDA', 20);
    broker.setAsset('NVDA');
    broker.setQuote('NVDA', 169.9, 170.1);
    for (const s of ['QQQ', 'SPY']) broker.setQuote(s, 499.9, 500.1);
    app.overrides.set(acct.id, broker);
    const draft = parseProtection({ text: 'Protect my 20 NVDA below $160, never sell under $150' }, { positions: { NVDA: 20 }, prices: { NVDA: 170 } });
    if (!draft.ok) throw new Error('parse');
    const rule = app.store.createRule(acct.id, draft.draft, clock.now());
    app.store.signMandate(acct.id, rule.id, rule.cardHash, 'test', clock.now());

    // Crash through the hard floor; tick until the runner is inside submitLimitSell.
    let inflight: Promise<unknown> | undefined;
    // Up to 12 ticks (60s): the hard floor waits a rule-specific 0-30s start delay before its first slice (R7).
    for (let i = 0; i < 12 && !inflight; i++) {
      broker.setQuote('NVDA', 148, 148.2);
      for (const s of ['QQQ', 'SPY']) broker.setQuote(s, 499.9, 500.1);
      const t = app.runner.tick();
      const r = await Promise.race([t.then(() => 'done'), broker.enteredP.then(() => 'entered')]);
      if (r === 'entered') inflight = t;
      else clock.advance(5_000);
    }
    expect(inflight, 'runner never tried to sell').toBeDefined();

    // Raise the quote so nothing fills, then kill while the order is in flight.
    broker.quotes.set('NVDA', { symbol: 'NVDA', bid: 140, ask: 140.2, bidSize: 1, askSize: 1, t: clock.now() });
    const kill = await app.runner.killRule(acct.id, rule.id, 'user kill');
    broker.release();
    await inflight;
    clock.advance(5_000);
    await app.runner.tick();

    const openAtBroker = [...broker.orders.values()].filter((o) => o.status === 'open');
    // The kill must not claim a clean cancel for an order still on the wire...
    expect(kill.failed).toHaveLength(1);
    expect(app.store.getRule(rule.id)!.status).toBe('killed');
    // ...and the order is cancelled as soon as it lands.
    expect(openAtBroker).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// HTTP / MCP transport
// ---------------------------------------------------------------------------------------------
describe('HTTP transport', () => {
  let app: App;
  let base: string;
  let server: Server;
  let key: string;
  let paper: PaperBroker;

  beforeAll(async () => {
    const clock = new SimClock(START);
    app = createApp({ now: clock.now, env: {}, params: { ...DEFAULT_PARAMS }, notifier: {} });
    const a = app.store.createAccount({ name: 'a' });
    key = app.store.createApiKey(a.id).key;
    paper = new PaperBroker(clock.now);
    paper.setPosition('NVDA', 20);
    paper.setAsset('NVDA');
    paper.setQuote('NVDA', 169.9, 170.1);
    app.overrides.set(a.id, paper);
    server = createHttpServer(app, { env: {}, rateLimit: 2 });
    base = await listen(server);
  });
  afterAll(() => server.close());

  it('H1 a JSON-RPC batch must not let one HTTP request run 100 broker-hitting tool calls past a 2/min rate limit', async () => {
    const batch = Array.from({ length: 100 }, (_, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: 'list_positions', arguments: {} } }));
    const before = paper.calls.length;
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: H(key), body: JSON.stringify(batch) });
    const brokerCalls = paper.calls.length - before;
    // Rate limit is 2 requests/minute; one request should never fan out to 200 broker calls.
    expect({ status: res.status, brokerCalls: brokerCalls <= 4 }).toEqual({ status: res.status, brokerCalls: true });
  });

  it('H2 unauthenticated requests are rate-limited too (no free DB lookups/CPU)', async () => {
    const codes = new Set<number>();
    for (let i = 0; i < 50; i++) {
      const r = await fetch(`${base}/mcp`, { method: 'POST', headers: H(`ns_live_${String(i).padStart(43, 'x')}`), body: '{}' });
      codes.add(r.status);
    }
    expect(codes.has(429)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------------------------
describe('Alpaca OAuth', () => {
  const env = {
    ALPACA_OAUTH_CLIENT_ID: 'cid', ALPACA_OAUTH_CLIENT_SECRET: 'secret', NIGHT_STOP_PUBLIC_URL: 'https://ns.example', NIGHT_STOP_MASTER_KEY: 'b'.repeat(64),
  };
  const fake: typeof fetch = async () => new Response(JSON.stringify({ access_token: 'victim-token' }), { status: 200 });

  async function setup() {
    const oapp = createApp({ env, params: DEFAULT_PARAMS, notifier: {} });
    const s = createHttpServer(oapp, { env, fetchImpl: fake });
    const b = await listen(s);
    return { oapp, s, b };
  }
  async function linkFor(b: string, key: string, mode: 'paper' | 'live' = 'paper') {
    const c = new Client({ name: 't', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${b}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
    const r = (await c.callTool({ name: 'connect_alpaca', arguments: { mode } })) as CallResult;
    return new URL(r.content[0]!.text.match(/https:\/\/app\.alpaca\.markets\S+/)![0]);
  }

  it('O1 completing someone else\'s OAuth link does not connect anything without an explicit confirmation naming the account', async () => {
    const { oapp, s, b } = await setup();
    const attacker = oapp.store.createAccount({ name: 'attacker' });
    const key = oapp.store.createApiKey(attacker.id).key;
    const link = await linkFor(b, key, 'live');
    // Attacker sends the Alpaca consent link to a victim. Victim's browser has no Night Stop cookie/session at all.
    const cb = await fetch(`${b}/oauth/alpaca/callback?code=victim-code&state=${link.searchParams.get('state')}`);
    const page = await cb.text();
    s.close();
    // The victim sees whose Night Stop account would get the connection, and nothing is connected yet.
    expect(page).toMatch(/attacker/);
    expect(page).toMatch(/If that is not your account/);
    expect(oapp.brokerFor(attacker.id)).toBeUndefined();
    expect(oapp.store.getAccount(attacker.id)!.brokerMode).toBeNull();
  });

  it('O2 revoking the API key must invalidate OAuth links it created', async () => {
    const { oapp, s, b } = await setup();
    const acct = oapp.store.createAccount({ name: 'x' });
    const k = oapp.store.createApiKey(acct.id);
    const link = await linkFor(b, k.key);
    oapp.store.revokeApiKey(k.id);
    const cb = await fetch(`${b}/oauth/alpaca/callback?code=c&state=${link.searchParams.get('state')}`);
    s.close();
    expect(cb.status).toBe(400);
  });

  it('O3 switching the connected broker (paper -> live) must not leave mandates signed against the old account active', async () => {
    const { oapp, s, b } = await setup();
    const acct = oapp.store.createAccount({ name: 'm' });
    const k = oapp.store.createApiKey(acct.id);
    oapp.store.setBroker(acct.id, 'paper', oapp.box!.seal(JSON.stringify({ type: 'keys', keyId: 'k', secretKey: 's' })));
    const d = parseProtection({ text: 'Protect all my NVDA below $160, never sell under $150' }, { positions: { NVDA: 20 }, prices: { NVDA: 170 } });
    if (!d.ok) throw new Error('parse');
    const rule = oapp.store.createRule(acct.id, d.draft);
    oapp.store.signMandate(acct.id, rule.id, rule.cardHash, 'test');
    // The signed card does not name the broker account or mode at all.
    const link = await linkFor(b, k.key, 'live');
    const page = await (await fetch(`${b}/oauth/alpaca/callback?code=c&state=${link.searchParams.get('state')}`)).text();
    const nonce = page.match(/name="nonce" value="([^"]+)"/)![1]!;
    const done = await fetch(`${b}/oauth/alpaca/confirm`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `nonce=${nonce}` });
    expect(done.status).toBe(200);
    s.close();
    expect(oapp.store.getAccount(acct.id)!.brokerMode).toBe('live');
    expect(oapp.store.getRule(rule.id)!.status).not.toBe('active');
  });
});

// ---------------------------------------------------------------------------------------------
// Alpaca request correctness
// ---------------------------------------------------------------------------------------------
describe('Alpaca request shape', () => {
  it('A1 tiny fractional remainders must be sent as a decimal qty string, never exponent notation', async () => {
    const plan = planSlice({
      quote: { symbol: 'NVDA', bid: 150, ask: 150.1, bidSize: 100, askSize: 100, t: START },
      floorMin: 140, protectedQty: 10, remainingQty: 0.0000001, fractionalAllowed: true, params: DEFAULT_PARAMS,
    });
    expect(plan.ok).toBe(true);
    let body: Record<string, unknown> = {};
    const f: typeof fetch = async (_u, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ id: 'o1', client_order_id: 'c', symbol: 'NVDA', side: 'sell', qty: '0', status: 'new' }), { status: 200 });
    };
    const b = new AlpacaBroker({ mode: 'paper', auth: { type: 'keys', keyId: 'k', secretKey: 's' }, fetchImpl: f });
    if (plan.ok) await b.submitLimitSell({ symbol: 'NVDA', qty: plan.qty, limitPrice: plan.limitPrice, clientOrderId: 'c', extendedHours: true });
    expect(String(body.qty)).toMatch(/^\d+(\.\d+)?$/);
  });
});
