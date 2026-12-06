import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { looksLikeApiKey, safeEqualStr } from './crypto.js';
import { createMcpServer } from './mcp/server.js';
import { strictJsonParse } from './strict-json.js';
function send(res, status, body, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
}
function html(res, status, body) {
    res.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'cache-control': 'no-store',
    });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Night Stop</title><body style="font-family:system-ui;max-width:520px;margin:48px auto;padding:0 16px;line-height:1.5">${body}</body>`);
}
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
async function readRaw(req, max) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
        size += c.length;
        if (size > max)
            throw Object.assign(new Error('request body too large'), { status: 413 });
        chunks.push(c);
    }
    return Buffer.concat(chunks).toString('utf8');
}
/**
 * Platform requests are signed, not bearer-authenticated, so the shared secret never travels and a captured request
 * expires in 5 minutes: HMAC-SHA256(secret, ts \n method \n path \n subject \n actor \n email \n sha256(body)), hex.
 */
export function platformSignature(secret, p) {
    const bodyHash = createHash('sha256').update(p.body).digest('hex');
    return createHmac('sha256', secret).update([p.ts, p.method, p.path, p.subject, p.actor, p.email, bodyHash].join('\n')).digest('hex');
}
function verifyPlatformSignature(secret, p) {
    if (!/^\d{10,13}$/.test(p.ts) || !/^[0-9a-f]{64}$/.test(p.sig))
        return false;
    const tsMs = p.ts.length === 13 ? Number(p.ts) : Number(p.ts) * 1000;
    if (Math.abs(p.now - tsMs) > 5 * 60_000)
        return false;
    return safeEqualStr(platformSignature(secret, p), p.sig);
}
async function readJson(req, max) {
    const raw = await readRaw(req, max);
    if (!raw)
        return undefined;
    try {
        return strictJsonParse(raw);
    }
    catch {
        throw Object.assign(new Error('invalid JSON'), { status: 400 });
    }
}
class WindowLimiter {
    limit;
    buckets = new Map();
    constructor(limit) {
        this.limit = limit;
    }
    hit(key) {
        const now = Date.now();
        const b = this.buckets.get(key);
        if (!b || now - b.start >= 60_000) {
            if (this.buckets.size > 50_000)
                this.buckets.clear();
            this.buckets.set(key, { start: now, count: 1 });
            return true;
        }
        b.count++;
        return b.count <= this.limit;
    }
    over(key) {
        const b = this.buckets.get(key);
        return Boolean(b && Date.now() - b.start < 60_000 && b.count >= this.limit);
    }
}
/**
 * HTTP front door. POST /mcp is the Streamable HTTP MCP endpoint, authenticated with
 * `Authorization: Bearer ns_live_...`. Stateless: a fresh MCP server per request, scoped to the key's account.
 */
export function createHttpServer(app, opts = {}) {
    const env = opts.env ?? process.env;
    const fetchImpl = opts.fetchImpl ?? fetch;
    const keyLimiter = new WindowLimiter(opts.rateLimit ?? 120);
    const failLimiter = new WindowLimiter(opts.authFailLimit ?? 30);
    const oauthLimiter = new WindowLimiter(opts.oauthLimit ?? 30);
    const maxBody = opts.maxBodyBytes ?? 256 * 1024;
    const oauthConfigured = Boolean(env.ALPACA_OAUTH_CLIENT_ID && env.ALPACA_OAUTH_CLIENT_SECRET && env.NIGHT_STOP_PUBLIC_URL && app.box);
    const redirectUri = `${env.NIGHT_STOP_PUBLIC_URL ?? ''}/oauth/alpaca/callback`;
    const oauthLink = (accountId, mode, keyId) => {
        if (!oauthConfigured)
            return undefined;
        const state = randomBytes(24).toString('base64url');
        app.store.saveOauthState(state, accountId, mode, keyId, Date.now() + 15 * 60_000);
        const q = new URLSearchParams({
            response_type: 'code', client_id: env.ALPACA_OAUTH_CLIENT_ID, redirect_uri: redirectUri, state, scope: 'account:write trading data', env: mode,
        });
        return `https://app.alpaca.markets/oauth/authorize?${q}`;
    };
    const platformToken = env.NIGHT_STOP_PLATFORM_TOKEN && env.NIGHT_STOP_PLATFORM_TOKEN.length >= 32 ? env.NIGHT_STOP_PLATFORM_TOKEN : undefined;
    const lanes = new Map();
    async function freezeToolList(server) {
        const handlers = server.server._requestHandlers;
        const current = handlers.get('tools/list');
        if (!current)
            return;
        const catalog = await current({ method: 'tools/list', params: {} }, { signal: new AbortController().signal, requestId: 0, sendNotification: async () => { }, sendRequest: async () => ({}) });
        const tools = catalog.tools.map(tool => ({ ...tool }));
        server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
    }
    async function serveMcp(req, res, body, who) {
        const key = [who.accountId, who.actor, who.actorKind ?? 'agent', who.connectHint ?? '', (opts.allowedTools ?? []).join(','), opts.serverInfo?.name ?? '', opts.serverInfo?.version ?? ''].join('\0');
        let lane = lanes.get(key);
        if (!lane) {
            const server = createMcpServer({
                store: app.store, runner: app.runner, gate: app.gate, reviews: app.reviews, automations: app.automations, copies: app.copies, accountId: who.accountId, actor: who.actor, actorKind: who.actorKind ?? 'agent', confirmUrl: env.NIGHT_STOP_CONFIRM_URL || undefined,
                brokerFor: app.brokerFor, params: app.params, oauthLink: who.connectHint ? undefined : oauthLink, connectHint: who.connectHint, now: app.now,
                allowedTools: opts.allowedTools,
                serverInfo: opts.serverInfo,
            });
            opts.configureMcp?.(server, who);
            await freezeToolList(server);
            lane = { server, tail: Promise.resolve() };
            lanes.set(key, lane);
        }
        const current = lane;
        const run = current.tail.then(async () => {
            const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
            await current.server.connect(transport);
            try {
                await transport.handleRequest(req, res, body);
            }
            finally {
                await current.server.close();
            }
        });
        current.tail = run.then(() => undefined, () => undefined);
        try {
            await run;
        }
        catch (error) {
            lanes.delete(key);
            throw error;
        }
    }
    return createServer(async (req, res) => {
        try {
            const url = new URL(req.url ?? '/', 'http://localhost');
            if (opts.allowedPaths && !opts.allowedPaths.includes(url.pathname))
                return send(res, 404, { error: 'not found' });
            const fwd = env.TRUST_PROXY === '1' ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '';
            const ip = fwd || req.socket.remoteAddress || 'unknown';
            if (req.method === 'GET' && url.pathname === '/health')
                return send(res, 200, { ok: true, service: opts.serverInfo?.name ?? 'night-stop' });
            if (url.pathname.startsWith('/oauth/') && !oauthLimiter.hit(ip))
                return send(res, 429, { error: 'Too many requests' });
            if (url.pathname === '/oauth/alpaca/callback' && req.method === 'GET') {
                if (!oauthConfigured)
                    return send(res, 404, { error: 'OAuth not configured' });
                const st = app.store.takeOauthState(url.searchParams.get('state') ?? '');
                const code = url.searchParams.get('code');
                if (!st || !code)
                    return html(res, 400, '<h1>Link expired</h1><p>This connection link is invalid or expired. Ask your agent for a new one.</p>');
                const tokenRes = await fetchImpl('https://api.alpaca.markets/oauth/token', {
                    method: 'POST',
                    headers: { 'content-type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({
                        grant_type: 'authorization_code', code, client_id: env.ALPACA_OAUTH_CLIENT_ID, client_secret: env.ALPACA_OAUTH_CLIENT_SECRET, redirect_uri: redirectUri,
                    }).toString(),
                });
                if (!tokenRes.ok)
                    return html(res, 502, '<h1>Alpaca did not complete the connection</h1><p>Try again from your agent.</p>');
                const tok = (await tokenRes.json());
                if (!tok.access_token)
                    return html(res, 502, '<h1>Alpaca returned no token</h1>');
                // Do not connect yet: the person in this browser must confirm which Night Stop account gets the connection.
                const nonce = randomBytes(24).toString('base64url');
                app.store.savePendingConnection(nonce, {
                    accountId: st.accountId, mode: st.mode, keyId: st.keyId, sealed: app.box.seal(JSON.stringify({ type: 'oauth', accessToken: tok.access_token, ...(Number.isFinite(tok.expires_in) && tok.expires_in > 0 ? { expiresAt: Date.now() + tok.expires_in * 1000 } : {}) })), expiresAt: Date.now() + 10 * 60_000,
                });
                const acct = app.store.getAccount(st.accountId);
                const who = esc(acct.email ? `${acct.name} (${acct.email})` : acct.name);
                return html(res, 200, `<h1>Connect Alpaca ${esc(st.mode)} to Night Stop?</h1><p>This gives the Night Stop account <strong>${who}</strong> permission to read your positions and place sell orders on rules that account signs. It can never withdraw money.</p>` +
                    `<p><strong>If that is not your account, or you did not start this yourself, close this page.</strong></p>` +
                    `<form method="post" action="/oauth/alpaca/confirm"><input type="hidden" name="nonce" value="${esc(nonce)}"><button type="submit" style="font-size:16px;padding:10px 16px">Yes, connect my Alpaca account</button></form>`);
            }
            if (url.pathname === '/oauth/alpaca/confirm' && req.method === 'POST') {
                if (!oauthConfigured)
                    return send(res, 404, { error: 'OAuth not configured' });
                const form = new URLSearchParams(await readRaw(req, 4096));
                const pending = app.store.takePendingConnection(form.get('nonce') ?? '');
                if (!pending)
                    return html(res, 400, '<h1>Link expired</h1><p>Start again from your agent.</p>');
                const ended = app.store.setBroker(pending.accountId, pending.mode, pending.sealed, app.now());
                app.store.appendAudit({ accountId: pending.accountId, ruleId: null, kind: 'broker_connected', data: { broker: 'alpaca', mode: pending.mode, endedRules: ended } });
                return html(res, 200, `<h1>Alpaca connected</h1><p>You can close this tab.${ended.length ? ` ${ended.length} earlier protection(s) ended because the broker changed; sign them again.` : ''}</p>`);
            }
            // ---- Platform mode: a trusted host app (Galore) acts for its signed-in member. ----
            if (url.pathname === '/platform/mcp' || url.pathname === '/platform/alpaca-keys' || url.pathname === '/platform/account/delete') {
                if (!platformToken)
                    return send(res, 404, { error: 'not found' });
                if (req.method !== 'POST')
                    return send(res, 405, { error: 'use POST' }, { allow: 'POST' });
                const raw = await readRaw(req, url.pathname === '/platform/mcp' ? maxBody : 4096);
                const subject = String(req.headers['x-night-stop-subject'] ?? '');
                const actorHeader = String(req.headers['x-night-stop-actor'] ?? '');
                const emailHeader = String(req.headers['x-night-stop-email'] ?? '');
                const verified = verifyPlatformSignature(platformToken, {
                    ts: String(req.headers['x-night-stop-timestamp'] ?? ''), sig: String(req.headers['x-night-stop-signature'] ?? ''),
                    method: req.method ?? '', path: url.pathname, subject, actor: actorHeader, email: emailHeader, body: raw, now: Date.now(),
                });
                if (!verified) {
                    // Only failures count toward the limit, so a correctly signed request is never locked out.
                    if (!failLimiter.hit(ip))
                        return send(res, 429, { error: 'Too many failed attempts' });
                    return send(res, 401, { error: 'invalid platform signature' });
                }
                if (actorHeader !== 'member' && actorHeader !== 'agent')
                    return send(res, 400, { error: 'X-Night-Stop-Actor must be member or agent' });
                const email = /^[^\s@<>]{1,64}@[^\s@<>]{1,190}$/.test(emailHeader) ? emailHeader : null;
                let account;
                try {
                    account = app.store.accountForSubject(subject, { email });
                }
                catch {
                    return send(res, 400, { error: 'invalid X-Night-Stop-Subject' });
                }
                if (!keyLimiter.hit(`platform:${subject}`))
                    return send(res, 429, { error: 'Rate limit exceeded' });
                if (url.pathname === '/platform/alpaca-keys') {
                    if (!app.box)
                        return send(res, 503, { error: 'NIGHT_STOP_MASTER_KEY is not set' });
                    if (actorHeader !== 'member')
                        return send(res, 403, { error: 'Only the member can connect a broker.' });
                    let b;
                    try {
                        b = raw ? strictJsonParse(raw) : undefined;
                    }
                    catch {
                        return send(res, 400, { error: 'invalid JSON' });
                    }
                    const keyId = typeof b?.keyId === 'string' ? b.keyId.trim() : '';
                    const secretKey = typeof b?.secretKey === 'string' ? b.secretKey.trim() : '';
                    if (!/^[A-Za-z0-9]{16,64}$/.test(keyId) || !/^[A-Za-z0-9/+=_-]{20,128}$/.test(secretKey)) {
                        return send(res, 400, { error: 'Paste the Key and Secret from the Paper Trading API Keys panel in Alpaca.' });
                    }
                    // Paper only on this path: the keys must work against Alpaca's paper API. Live needs Sign in with Alpaca.
                    let check;
                    try {
                        check = await fetchImpl('https://paper-api.alpaca.markets/v2/account', {
                            headers: { 'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secretKey, accept: 'application/json' },
                            signal: AbortSignal.timeout(8000),
                        });
                    }
                    catch {
                        return send(res, 502, { error: 'Could not reach Alpaca to check the keys. Try again.' });
                    }
                    if (check.status === 401 || check.status === 403)
                        return send(res, 400, { error: 'Alpaca did not accept these keys. Use the Paper Trading keys (they start with PK).' });
                    if (!check.ok)
                        return send(res, 502, { error: `Alpaca returned ${check.status} while checking the keys.` });
                    const acct = (await check.json().catch(() => ({})));
                    const ended = app.store.setBroker(account.id, 'paper', app.box.seal(JSON.stringify({ type: 'keys', keyId, secretKey })), app.now());
                    app.store.appendAudit({ accountId: account.id, ruleId: null, kind: 'broker_connected', data: { broker: 'alpaca', mode: 'paper', via: 'platform', alpacaAccount: acct.account_number ?? null, endedRules: ended } });
                    return send(res, 200, { connected: true, mode: 'paper', alpacaAccount: acct.account_number ?? null, alpacaStatus: acct.status ?? null, endedProtections: ended.length });
                }
                if (url.pathname === '/platform/account/delete') {
                    if (actorHeader !== 'member')
                        return send(res, 403, { error: 'Only the member can delete their account.' });
                    const r = await app.runner.killAll(account.id, 'account deleted');
                    const failed = Object.values(r).flatMap((x) => x.failed);
                    app.store.markDeleted(account.id, subject, app.now());
                    // Orders that could not be cancelled are reported, so the host can tell the member to cancel them at the broker.
                    return send(res, 200, { deleted: true, uncancelledOrders: failed });
                }
                let body;
                try {
                    body = raw ? strictJsonParse(raw) : undefined;
                }
                catch {
                    return send(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
                }
                if (Array.isArray(body))
                    return send(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'JSON-RPC batches are not supported.' }, id: null });
                return serveMcp(req, res, body, {
                    accountId: account.id, actor: `${subject}:${actorHeader}`, actorKind: actorHeader, connectHint: env.NIGHT_STOP_CONNECT_HINT ?? 'Connect Alpaca from the Night Stop page of your dashboard.',
                });
            }
            if (url.pathname !== '/mcp')
                return send(res, 404, { error: 'not found' });
            const auth = req.headers.authorization ?? '';
            const m = /^Bearer\s+(\S+)$/i.exec(auth);
            const key = m?.[1] ?? '';
            // Failed attempts are limited per client; a valid key is checked first and is never locked out by someone else's failures.
            const resolved = looksLikeApiKey(key) ? app.store.resolveApiKey(key) : undefined;
            if (!resolved) {
                if (!failLimiter.hit(`key:${ip}`))
                    return send(res, 429, { jsonrpc: '2.0', error: { code: -32002, message: 'Too many failed attempts' }, id: null });
                return send(res, 401, { jsonrpc: '2.0', error: { code: -32001, message: 'Missing or invalid API key. Send Authorization: Bearer ns_live_...' }, id: null }, { 'www-authenticate': 'Bearer' });
            }
            if (!keyLimiter.hit(resolved.keyId))
                return send(res, 429, { jsonrpc: '2.0', error: { code: -32002, message: 'Rate limit exceeded' }, id: null });
            if (req.method !== 'POST') {
                return send(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. This server is stateless: use POST.' }, id: null }, { allow: 'POST' });
            }
            const body = await readJson(req, maxBody);
            if (Array.isArray(body)) {
                return send(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'JSON-RPC batches are not supported; send one message per request.' }, id: null });
            }
            return serveMcp(req, res, body, { accountId: resolved.accountId, actor: resolved.keyId });
        }
        catch (e) {
            const status = e.status ?? 500;
            if (!res.headersSent)
                send(res, status, { jsonrpc: '2.0', error: { code: -32603, message: status === 500 ? 'internal error' : e.message }, id: null });
            else
                res.end();
        }
    });
}
//# sourceMappingURL=http.js.map