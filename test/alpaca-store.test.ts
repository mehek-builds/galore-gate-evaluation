import { describe, expect, it } from 'vitest';
import { AlpacaBroker, mapAlpacaStatus } from '../src/broker/alpaca.js';
import { BrokerError } from '../src/broker/types.js';
import { SecretBox, canonicalJson } from '../src/crypto.js';
import { Store } from '../src/store.js';

function mockFetch(routes: Record<string, (init: RequestInit) => [number, unknown]>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) return new Response('{"message":"not found"}', { status: 404 });
    const [status, body] = routes[key]!(init);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  return { f, calls };
}

describe('Alpaca client (request shapes from the Alpaca docs)', () => {
  it('sends an overnight-valid limit sell with key headers', async () => {
    const { f, calls } = mockFetch({
      '/v2/orders': () => [200, { id: 'o1', client_order_id: 'ns-r-1', symbol: 'NVDA', side: 'sell', qty: '20', filled_qty: '0', filled_avg_price: null, limit_price: '147.7', status: 'new', submitted_at: '2026-12-07T06:00:00Z' }],
    });
    const b = new AlpacaBroker({ mode: 'paper', auth: { type: 'keys', keyId: 'K', secretKey: 'S' }, fetchImpl: f });
    const o = await b.submitLimitSell({ symbol: 'NVDA', qty: 20, limitPrice: 147.7, clientOrderId: 'ns-r-1', extendedHours: true });
    expect(calls[0]!.url).toBe('https://paper-api.alpaca.markets/v2/orders');
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h['APCA-API-KEY-ID']).toBe('K');
    expect(h['APCA-API-SECRET-KEY']).toBe('S');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      symbol: 'NVDA', qty: '20', side: 'sell', type: 'limit', time_in_force: 'day', limit_price: '147.7', extended_hours: true, client_order_id: 'ns-r-1',
    });
    expect(o).toMatchObject({ id: 'o1', status: 'open', qty: 20, limitPrice: 147.7 });
  });

  it('uses the live host and OAuth bearer when configured', async () => {
    const { f, calls } = mockFetch({ '/v2/positions': () => [200, [{ symbol: 'NVDA', qty: '20', qty_available: '15', side: 'long', current_price: '170.1', avg_entry_price: '120' }]] });
    const b = new AlpacaBroker({ mode: 'live', auth: { type: 'oauth', accessToken: 'T' }, fetchImpl: f });
    expect(await b.getPositions()).toEqual([{ symbol: 'NVDA', qty: 20, qtyAvailable: 15, side: 'long', currentPrice: 170.1, avgEntryPrice: 120 }]);
    expect(calls[0]!.url).toBe('https://api.alpaca.markets/v2/positions');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer T');
  });

  it('picks the overnight feed overnight and iex/sip in the day', async () => {
    const { f, calls } = mockFetch({ '/v2/stocks/quotes/latest': () => [200, { quotes: { NVDA: { bp: 169.9, ap: 170.1, bs: 3, as: 4, t: '2026-12-07T06:00:00.123456789Z' } } }] });
    const b = new AlpacaBroker({ mode: 'paper', auth: { type: 'keys', keyId: 'K', secretKey: 'S' }, fetchImpl: f });
    const q = await b.getLatestQuotes(['NVDA', 'QQQ'], 'overnight');
    expect(calls[0]!.url).toBe('https://data.alpaca.markets/v2/stocks/quotes/latest?symbols=NVDA%2CQQQ&feed=overnight');
    expect(q.NVDA).toEqual({ symbol: 'NVDA', bid: 169.9, ask: 170.1, bidSize: 3, askSize: 4, t: Date.parse('2026-12-07T06:00:00.123Z') });
    await b.getLatestQuotes(['NVDA'], 'pre_market');
    expect(calls[1]!.url).toMatch(/feed=iex$/);
    const paid = new AlpacaBroker({ mode: 'paper', auth: { type: 'keys', keyId: 'K', secretKey: 'S' }, fetchImpl: f, overnightFeed: 'boats', dayFeed: 'sip' });
    await paid.getLatestQuotes(['NVDA'], 'overnight');
    await paid.getLatestQuotes(['NVDA'], 'after_hours');
    expect(calls[2]!.url).toMatch(/feed=boats$/);
    expect(calls[3]!.url).toMatch(/feed=sip$/);
  });

  it('reads overnight eligibility from asset attributes', async () => {
    const { f } = mockFetch({ '/v2/assets/NVDA': () => [200, { symbol: 'NVDA', tradable: true, fractionable: true, attributes: ['overnight_tradable', 'fractional_eh_enabled'] }] });
    const b = new AlpacaBroker({ mode: 'paper', auth: { type: 'keys', keyId: 'K', secretKey: 'S' }, fetchImpl: f });
    expect(await b.getAsset('NVDA')).toEqual({ symbol: 'NVDA', tradable: true, fractionable: true, overnightTradable: true, overnightHalted: false, fractionalExtendedHours: true });
  });

  it('picks the right daily close by ET date', async () => {
    const { f } = mockFetch({
      '/v2/stocks/bars': () => [200, { bars: { QQQ: [{ t: '2026-12-03T05:00:00Z', c: 498 }, { t: '2026-12-04T05:00:00Z', c: 500 }] } }],
    });
    const b = new AlpacaBroker({ mode: 'paper', auth: { type: 'keys', keyId: 'K', secretKey: 'S' }, fetchImpl: f });
    expect(await b.getRegularCloses(['QQQ'], '2026-12-04')).toEqual({ QQQ: 500 });
    expect(await b.getRegularCloses(['QQQ'], '2026-12-05')).toEqual({});
  });

  it('surfaces errors with status, returns null for unknown orders, tolerates 404 on cancel', async () => {
    const { f } = mockFetch({
      '/v2/orders:by_client_order_id': () => [404, { message: 'order not found' }],
      '/v2/orders/o1': () => [404, { message: 'order not found' }],
      '/v2/positions': () => [403, { message: 'forbidden' }],
    });
    const b = new AlpacaBroker({ mode: 'paper', auth: { type: 'keys', keyId: 'K', secretKey: 'S' }, fetchImpl: f });
    expect(await b.getOrderByClientId('ns-x-1')).toBeNull();
    await expect(b.cancelOrder('o1')).resolves.toBeUndefined();
    await expect(b.getPositions()).rejects.toMatchObject({ name: 'BrokerError', status: 403, message: expect.stringMatching(/forbidden/) });
  });

  it('times out hung requests', async () => {
    const hang: typeof fetch = (_u, init) => new Promise((_r, rej) => init!.signal!.addEventListener('abort', () => rej(new Error('aborted'))));
    const b = new AlpacaBroker({ mode: 'paper', auth: { type: 'keys', keyId: 'K', secretKey: 'S' }, fetchImpl: hang, timeoutMs: 20 });
    await expect(b.getPositions()).rejects.toBeInstanceOf(BrokerError);
  });

  it('maps statuses conservatively', () => {
    expect(mapAlpacaStatus('pending_cancel')).toBe('open');
    expect(mapAlpacaStatus('partially_filled')).toBe('open');
    expect(mapAlpacaStatus('done_for_day')).toBe('expired');
    expect(mapAlpacaStatus('replaced')).toBe('canceled');
    expect(mapAlpacaStatus('something_new')).toBe('open');
  });
});

describe('store', () => {
  it('stores only key hashes and resolves/revokes keys', () => {
    const s = new Store();
    const a = s.createAccount({ name: 'a' });
    const k = s.createApiKey(a.id);
    expect(k.key).toMatch(/^ns_live_[A-Za-z0-9_-]{43}$/);
    const raw = JSON.stringify(s.db.prepare('SELECT * FROM api_keys').all());
    expect(raw).not.toContain(k.key);
    expect(s.resolveApiKey(k.key)).toEqual({ keyId: k.id, accountId: a.id });
    expect(s.resolveApiKey(k.key + 'x')).toBeUndefined();
    s.revokeApiKey(k.id);
    expect(s.resolveApiKey(k.key)).toBeUndefined();
  });

  it('audit log is append-only and tamper-evident', () => {
    const s = new Store();
    s.appendAudit({ accountId: null, ruleId: null, kind: 'a', data: { x: 1 } });
    s.appendAudit({ accountId: null, ruleId: null, kind: 'b', data: { y: 2 } });
    expect(s.verifyAuditChain()).toBeNull();
    expect(() => s.db.exec("UPDATE audit SET kind = 'z'")).toThrow(/append-only/);
    expect(() => s.db.exec('DELETE FROM audit')).toThrow(/append-only/);
    s.db.exec('DROP TRIGGER audit_no_update');
    s.db.exec("UPDATE audit SET data = '{\"x\":2}' WHERE seq = 1");
    expect(s.verifyAuditChain()).toBe(1);
  });

  it('mandate binds the exact card', () => {
    const s = new Store();
    const a = s.createAccount({ name: 'a' });
    const r = s.createRule(a.id, { symbol: 'NVDA', qty: 20, softLine: 160, hardFloor: 150, floorMin: 147, sessions: ['overnight'], expiresInDays: 30, preset: null, sourceText: null });
    expect(() => s.signMandate('other', r.id, r.cardHash, 'k')).toThrow(/No such protection/);
    expect(() => s.signMandate(a.id, r.id, 'nope', 'k')).toThrow(/card hash/);
    const m = s.signMandate(a.id, r.id, r.cardHash, 'k');
    expect(JSON.parse(m.cardJson)).toMatchObject({ symbol: 'NVDA', shares: 20, hard_floor: 150, lowest_acceptable_price: 147 });
    expect(() => s.signMandate(a.id, r.id, r.cardHash, 'k')).toThrow(/only a pending/);
  });

  it('seals secrets with AES-GCM and detects tampering', () => {
    const box = new SecretBox('b'.repeat(64));
    const sealed = box.seal('{"k":"v"}');
    expect(box.open(sealed)).toBe('{"k":"v"}');
    const parts = sealed.split('.');
    parts[3] = Buffer.from('tampered').toString('base64');
    expect(() => box.open(parts.join('.'))).toThrow();
    expect(() => new SecretBox('short')).toThrow(/32 bytes/);
  });

  it('canonical JSON is key-order independent', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(canonicalJson({ a: [2, { c: 2, d: 1 }], b: 1 }));
  });

  it('lease is exclusive until it expires', () => {
    const s = new Store();
    expect(s.acquireLease('m', 'a', 1000, 0)).toBe(true);
    expect(s.acquireLease('m', 'b', 1000, 500)).toBe(false);
    expect(s.acquireLease('m', 'a', 1000, 900)).toBe(true);
    expect(s.acquireLease('m', 'b', 1000, 2000)).toBe(true);
  });
});
