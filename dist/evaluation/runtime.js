import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { z } from 'zod';
import { createApp } from '../app.js';
import { PaperBroker } from '../broker/paper.js';
import { DEFAULT_PARAMS } from '../config.js';
import { createHttpServer, requireContractVersionFrom } from '../http.js';
export const EVALUATION_VERSION = '0.1.0-eval.1';
export const FIXTURE_TIME = Date.parse('2026-12-07T15:00:00Z');
export const GATE_TOOLS = Object.freeze([
    'preview_checked_order', 'draft_order_mandate', 'get_order_mandate', 'sign_order_mandate',
    'submit_checked_order', 'revoke_order_mandate', 'halt_entries', 'gate_status',
    'close_owned_entry', 'discard_gate_draft', 'get_audit_log',
]);
export const controlSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('market'), symbol: z.enum(['AAPL', 'MSFT', 'SPY', 'QQQ']),
        bid: z.number().finite().positive().max(1000000), ask: z.number().finite().positive().max(1000000),
        bidSize: z.number().int().min(0).max(1000000).default(1000000),
        askSize: z.number().int().min(0).max(1000000).default(1000000) }).strict(),
    z.object({ action: z.literal('advance'), milliseconds: z.number().int().min(0).max(86400000) }).strict(),
    z.object({ action: z.literal('tick') }).strict(),
    z.object({ action: z.literal('lose_next_buy_ack') }).strict(),
    z.object({ action: z.literal('fail_next_read'), method: z.enum(['getPositions', 'getDailyLoss', 'getBuyingPower', 'getLatestQuotes', 'getConnectionHealth']) }).strict(),
    z.object({ action: z.literal('inspect') }).strict(),
]);
function writePrivate(path, value) {
    const temporary = path + '.next';
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    renameSync(temporary, path);
}
class PersistentSimulator extends PaperBroker {
    persist;
    loseBuyAck = false;
    constructor(now, persist) {
        super(now);
        this.persist = persist;
    }
    async submitLimitBuy(request) {
        const result = await super.submitLimitBuy(request);
        this.persist();
        if (this.loseBuyAck) {
            this.loseBuyAck = false;
            throw new Error('SIMULATED_LOST_ACK_AFTER_ACCEPTANCE');
        }
        return result;
    }
    async submitLimitSell(request) {
        const result = await super.submitLimitSell(request);
        this.persist();
        return result;
    }
    async cancelOrder(id) { await super.cancelOrder(id); this.persist(); }
}
/** Real Gate/Store/Runner with only synthetic broker objects and no broker credentials. */
export async function startEvaluation(options) {
    const directory = resolve(options.directory);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const configPath = join(directory, 'connection.json'), statePath = join(directory, 'simulator.json');
    let state = existsSync(statePath)
        ? JSON.parse(readFileSync(statePath, 'utf8')) : { now: FIXTURE_TIME, brokers: {} };
    const now = () => state.now;
    // Deliberately do not read broker, notification or hosted-service environment variables.
    const app = createApp({ dbPath: join(directory, 'gate.sqlite'), env: {}, now, notifier: {},
        params: { ...DEFAULT_PARAMS, triggerJitterMaxPct: 0, hardFloorMaxStartDelayMs: 0,
            slicePauseMinMs: 0, slicePauseMaxMs: 0 } });
    let config;
    if (existsSync(configPath))
        config = JSON.parse(readFileSync(configPath, 'utf8'));
    else {
        const subject = 'galore-eval:member';
        const account = app.store.accountForSubject(subject, {});
        const other = app.store.accountForSubject('galore-eval:other', {});
        const agent = app.store.createApiKey(account.id, 'evaluation-agent');
        const otherAgent = app.store.createApiKey(other.id, 'isolation-fixture');
        config = { version: EVALUATION_VERSION, baseUrl: '', subject, accountId: account.id,
            agentId: agent.id, agentKey: agent.key, otherAccountKey: otherAgent.key,
            otherAccountId: other.id, platformSecret: randomBytes(32).toString('hex') };
    }
    if (config.version !== EVALUATION_VERSION || !app.store.getAccount(config.accountId) || !app.store.getAccount(config.otherAccountId)) {
        app.store.close();
        throw new Error('Evaluation state/version mismatch. Use a new empty evaluation directory.');
    }
    const brokers = new Map();
    function persist() {
        state.brokers = Object.fromEntries([...brokers].map(([id, broker]) => [id, broker.snapshot()]));
        writePrivate(statePath, state);
    }
    for (const accountId of [config.accountId, config.otherAccountId]) {
        const broker = new PersistentSimulator(now, persist);
        if (state.brokers[accountId])
            broker.restore(state.brokers[accountId]);
        else
            for (const symbol of ['AAPL', 'MSFT', 'SPY', 'QQQ']) {
                broker.setAsset(symbol);
                broker.setQuote(symbol, 99.98, 100);
                broker.setClose(symbol, 100);
            }
        brokers.set(accountId, broker);
        app.overrides.set(accountId, broker);
    }
    persist();
    let queue = Promise.resolve();
    const http = createHttpServer(app, {
        env: { NIGHT_STOP_PLATFORM_TOKEN: config.platformSecret },
        requireContractVersion: requireContractVersionFrom(process.env),
        serverInfo: { name: 'galore-gate-evaluation', version: EVALUATION_VERSION },
        allowedPaths: ['/health', '/mcp', '/platform/mcp'], allowedTools: GATE_TOOLS,
        configureMcp(server, who) {
            server.registerTool('evaluation_control', {
                description: 'Synthetic evaluation only. Member fixture controls quotes, clock, ticks and injected faults. Never contacts a broker.',
                inputSchema: controlSchema,
            }, async (input) => {
                if (who.actorKind !== 'member')
                    return { content: [{ type: 'text', text: 'MEMBER_REQUIRED' }], isError: true };
                const run = async () => {
                    const broker = brokers.get(who.accountId);
                    if (!broker)
                        throw new Error('Unknown evaluation fixture account');
                    if (input.action === 'market') {
                        if (input.bid > input.ask)
                            throw new Error('Fixture bid cannot exceed ask');
                        broker.setQuote(input.symbol, input.bid, input.ask, { bidSize: input.bidSize, askSize: input.askSize });
                    }
                    else if (input.action === 'advance')
                        state.now += input.milliseconds;
                    else if (input.action === 'tick')
                        await app.runner.tick();
                    else if (input.action === 'lose_next_buy_ack')
                        broker.loseBuyAck = true;
                    else if (input.action === 'fail_next_read')
                        broker.failNext(input.method);
                    persist();
                    const data = { environment: 'local-simulation', now: state.now, accountId: who.accountId,
                        positions: [...broker.positions].map(([symbol, position]) => ({ symbol, ...position })),
                        orders: [...broker.orders.values()], gate: app.gate.status(who.accountId),
                        protections: app.store.listRules(who.accountId).map(rule => ({ id: rule.id, symbol: rule.symbol,
                            status: rule.status, state: app.store.getState(rule.id) })) };
                    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
                };
                const result = queue.then(run);
                queue = result.then(() => undefined, () => undefined);
                try {
                    return await result;
                }
                catch (error) {
                    return { content: [{ type: 'text', text: error.message }], isError: true };
                }
            });
        },
    });
    await new Promise((resolveListen, reject) => { http.once('error', reject); http.listen(options.port ?? 8787, '127.0.0.1', resolveListen); });
    config.baseUrl = `http://127.0.0.1:${http.address().port}`;
    writePrivate(configPath, config);
    writePrivate(join(directory, 'agent.json'), { version: config.version, baseUrl: config.baseUrl,
        accountId: config.accountId, agentId: config.agentId, agentKey: config.agentKey });
    let closed = false;
    return { app, config, directory, brokers, now, configPath,
        async close() {
            if (closed)
                return;
            closed = true;
            app.runner.stop();
            await new Promise((done, reject) => http.close(error => error ? reject(error) : done()));
            persist();
            app.store.close();
        } };
}
//# sourceMappingURL=runtime.js.map