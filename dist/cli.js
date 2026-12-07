#!/usr/bin/env node
import { homedir } from 'node:os';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApp, localAccount } from './app.js';
import { createHttpServer } from './http.js';
import { createMcpServer } from './mcp/server.js';
import { paperCheck } from './papercheck.js';
import { runAll } from './sim.js';
import { draftKindSchema, discardDraft } from './draft-quota.js';
import { createInterface } from 'node:readline/promises';
process.removeAllListeners('warning'); // node:sqlite's ExperimentalWarning would pollute stdio MCP
const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
};
const err = (m) => { process.stderr.write(`${m}\n`); };
function defaultDb() {
    if (process.env['NIGHT_STOP_DB'])
        return process.env['NIGHT_STOP_DB'];
    const dir = join(homedir(), '.night-stop');
    mkdirSync(dir, { recursive: true });
    return join(dir, 'night-stop.sqlite');
}
async function main() {
    switch (cmd) {
        case 'serve': {
            const app = createApp({ dbPath: defaultDb(), log: err });
            const port = Number(flag('port') ?? process.env['PORT'] ?? 8787);
            const host = process.env['HOST'] || '127.0.0.1'; // Docker/Railway set HOST=:: (private network)
            createHttpServer(app).listen(port, host, () => err(`night-stop MCP on http://${host.includes(':') ? `[${host}]` : host}:${port}/mcp`));
            if (process.env['NIGHT_STOP_NO_MONITOR'] !== '1')
                app.runner.start();
            break;
        }
        case 'monitor': {
            const app = createApp({ dbPath: defaultDb(), log: err });
            await localAccount(app);
            app.runner.start();
            err('night-stop monitor running');
            break;
        }
        case 'stdio': {
            // Local mode for Claude Code / Codex / Cursor on your own machine. Broker from ALPACA_* env vars.
            const app = createApp({ dbPath: defaultDb(), log: err });
            const accountId = await localAccount(app);
            const server = createMcpServer({ store: app.store, runner: app.runner, gate: app.gate, reviews: app.reviews, automations: app.automations, copies: app.copies, accountId, actor: 'local-agent', actorKind: 'agent', brokerFor: app.brokerFor, params: app.params, now: app.now });
            await server.connect(new StdioServerTransport());
            if (process.env['NIGHT_STOP_MONITOR'] === '1')
                app.runner.start();
            break;
        }
        case 'account:create': {
            const app = createApp({ dbPath: defaultDb() });
            const name = flag('name');
            if (!name)
                return err('usage: night-stop account:create --name <name> [--email e] [--phone p] [--tz America/New_York]');
            const tz = flag('tz');
            const a = app.store.createAccount({ name, email: flag('email') ?? null, phone: flag('phone') ?? null, ...(tz !== undefined ? { tz } : {}) });
            const k = app.store.createApiKey(a.id, 'default');
            process.stdout.write(`${JSON.stringify({ account_id: a.id, api_key: k.key, key_id: k.id }, null, 2)}\nStore the API key now; it is not shown again.\n`);
            break;
        }
        case 'key:create': {
            const app = createApp({ dbPath: defaultDb() });
            const acct = flag('account');
            if (!acct)
                return err('usage: night-stop key:create --account <account_id> [--label l]');
            const k = app.store.createApiKey(acct, flag('label') ?? null);
            process.stdout.write(`${JSON.stringify({ api_key: k.key, key_id: k.id }, null, 2)}\n`);
            break;
        }
        case 'key:revoke': {
            const app = createApp({ dbPath: defaultDb() });
            const id = flag('id');
            if (!id)
                return err('usage: night-stop key:revoke --id <key_id>');
            process.stdout.write(app.store.revokeApiKey(id) ? 'revoked\n' : 'not found or already revoked\n');
            break;
        }
        case 'account:alpaca-keys': {
            // Founder/self-host path: attach Alpaca API keys (from env, never argv) to an account, sealed at rest.
            const app = createApp({ dbPath: defaultDb() });
            const acct = flag('account');
            if (!acct || !app.box)
                return err('usage: NIGHT_STOP_MASTER_KEY=... ALPACA_KEY_ID=... ALPACA_SECRET_KEY=... night-stop account:alpaca-keys --account <id> [--live]');
            if (!process.env['ALPACA_KEY_ID'] || !process.env['ALPACA_SECRET_KEY'])
                return err('set ALPACA_KEY_ID and ALPACA_SECRET_KEY');
            const mode = args.includes('--live') ? 'live' : 'paper';
            await app.store.setBroker(acct, mode, app.box.seal(JSON.stringify({ type: 'keys', keyId: process.env['ALPACA_KEY_ID'], secretKey: process.env['ALPACA_SECRET_KEY'] })));
            process.stdout.write(`Alpaca ${mode} keys attached to ${acct}\n`);
            break;
        }
        case 'confirm': {
            // Local mode: the person at this machine confirms a protection their agent prepared.
            const app = createApp({ dbPath: defaultDb() });
            const accountId = await localAccount(app);
            const id = flag('rule');
            const rule = id ? app.store.getRule(id) : undefined;
            if (!rule || rule.accountId !== accountId)
                return err('usage: night-stop confirm --rule <rule_id>');
            app.gate.assertProtectionControl(accountId, rule.id, 'member', 'sign');
            app.store.signMandate(accountId, rule.id, rule.cardHash, 'local-member');
            process.stdout.write(`Confirmed. ${rule.symbol} is protected.\n`);
            break;
        }
        case 'gate:confirm': {
            const app = createApp({ dbPath: defaultDb() });
            const accountId = flag('account') ?? await localAccount(app), mandate = flag('mandate'), hash = flag('card-hash');
            if (!mandate)
                throw new Error('usage: covered-order-gate gate:confirm --mandate <id> [--card-hash <expected-hash>] [--account <id>]');
            const stored = app.gate.mandateView(accountId, mandate, 'local-member', 'agent');
            process.stdout.write(JSON.stringify(stored, null, 2) + '\n');
            if (hash && hash !== stored.cardHash)
                throw new Error('The supplied hash differs from the stored card. Review the actual permissions.');
            if (!process.stdin.isTTY || !process.stdout.isTTY)
                throw new Error('Interactive member review required. Use a trusted terminal or the member get_order_mandate/sign_order_mandate flow.');
            const reviewed = app.gate.mandateView(accountId, mandate, 'local-member', 'member');
            if (reviewed.cardHash !== stored.cardHash)
                throw new Error('The stored card changed during review. Fetch it again before confirmation.');
            if (!reviewed.reviewToken)
                throw new Error('The stored pending card is not signable; check integrity, expiry and broker connection.');
            const prompt = createInterface({ input: process.stdin, output: process.stdout });
            let answer;
            try {
                answer = await prompt.question(`Confirm the stored permissions above by typing SIGN ${mandate}: `);
            }
            finally {
                prompt.close();
            }
            if (answer !== `SIGN ${mandate}`)
                throw new Error('Member did not confirm the stored card');
            process.stdout.write(JSON.stringify(app.gate.confirmMandate(accountId, mandate, reviewed.cardHash, reviewed.reviewToken, 'local-member', 'member')) + '\n');
            break;
        }
        case 'gate:show': {
            const app = createApp({ dbPath: defaultDb() }), account = flag('account') ?? await localAccount(app), mandate = flag('mandate');
            if (!mandate)
                throw new Error('usage: gate:show --mandate <id> [--account <id>]');
            process.stdout.write(JSON.stringify(app.gate.mandateView(account, mandate, 'local-reader', 'agent'), null, 2) + '\n');
            break;
        }
        case 'gate:review-confirm': {
            const app = createApp({ dbPath: defaultDb() });
            const account = flag('account') ?? await localAccount(app), id = flag('review'), hash = flag('card-hash');
            if (!id || !hash)
                throw new Error('usage: gate:review-confirm --review <id> --card-hash <reviewed-hash> [--account <id>]');
            process.stdout.write(JSON.stringify(app.reviews.confirm(account, 'local-member', id, hash, 'member')) + '\n');
            break;
        }
        case 'gate:revoke': {
            const app = createApp({ dbPath: defaultDb() }), accountId = flag('account') ?? await localAccount(app), mandate = flag('mandate');
            if (!mandate)
                throw new Error('usage: gate:revoke --mandate <id> [--account <id>]');
            process.stdout.write(JSON.stringify(await app.gate.revokeMandate(accountId, mandate, 'local-member', 'member')) + '\n');
            break;
        }
        case 'audit:verify': {
            // Recomputes the whole hash chain and prints the head so it can be anchored outside this database.
            const app = createApp({ dbPath: defaultDb() }), broken = app.store.verifyAuditChain(), head = app.store.audit({ limit: 1 })[0];
            process.stdout.write(JSON.stringify({ intact: broken === null, firstBrokenSeq: broken, headSeq: head?.seq ?? 0, headHash: head?.hash ?? 'genesis', checkedAt: new Date().toISOString() }) + '\n');
            if (broken !== null)
                process.exitCode = 2;
            break;
        }
        case 'gate:halt': {
            const app = createApp({ dbPath: defaultDb() });
            const accountId = flag('account') ?? await localAccount(app);
            process.stdout.write(JSON.stringify(await app.gate.halt(accountId)) + '\n');
            break;
        }
        case 'gate:automation-confirm': {
            const app = createApp({ dbPath: defaultDb() });
            const account = flag('account') ?? await localAccount(app), id = flag('automation'), hash = flag('card-hash');
            if (!id || !hash)
                throw new Error('usage: gate:automation-confirm --automation <id> --card-hash <reviewed-hash> [--account <id>]');
            process.stdout.write(JSON.stringify(app.automations.sign(account, id, hash, 'local-member', 'member')) + '\n');
            break;
        }
        case 'gate:copy-confirm': {
            const app = createApp({ dbPath: defaultDb() });
            const account = flag('account') ?? await localAccount(app), id = flag('group'), hash = flag('card-hash');
            if (!id || !hash)
                throw new Error('usage: gate:copy-confirm --group <id> --card-hash <reviewed-hash> --account <participant-account>');
            process.stdout.write(JSON.stringify(app.copies.sign(account, id, hash, 'local-member', 'member')) + '\n');
            break;
        }
        case 'gate:discard-draft': {
            const app = createApp({ dbPath: defaultDb() }), account = flag('account') ?? await localAccount(app), kind = draftKindSchema.parse(flag('kind')), id = flag('draft');
            if (!id)
                throw new Error('usage: gate:discard-draft --kind mandate|review|automation|copy --draft <id> [--account <id>]');
            process.stdout.write(JSON.stringify(discardDraft(app.store, account, kind, id, 'local-member', 'member', app.now())) + '\n');
            break;
        }
        case 'ai-confirm': {
            const app = createApp({ dbPath: defaultDb() });
            const accountId = await localAccount(app);
            const on = args[1] === 'on';
            if (args[1] !== 'on' && args[1] !== 'off')
                return err('usage: night-stop ai-confirm on|off');
            app.store.setAgentSelfConfirm(accountId, on, 'local-member');
            process.stdout.write(`AI confirmation ${on ? 'ON: your agent can confirm protections on its own' : 'OFF: you confirm each protection'}\n`);
            break;
        }
        case 'halt': {
            const app = createApp({ dbPath: defaultDb() });
            const on = args[1] !== 'off';
            app.store.setSetting('platform_halt', on ? '1' : '0');
            app.store.appendAudit({ accountId: null, ruleId: null, kind: on ? 'platform_halt_on' : 'platform_halt_off', data: {} });
            process.stdout.write(`platform halt ${on ? 'ON' : 'OFF'}\n`);
            break;
        }
        case 'sim': {
            for (const r of await runAll()) {
                process.stdout.write(`\n=== ${r.scenario}: ${r.expectation}\nsold ${r.soldQty} | avg ${r.avgPrice?.toFixed(2) ?? '-'} | lowest fill ${r.minFillPrice ?? '-'} | orders ${r.ordersPlaced} | rule ${r.ruleStatus}\n${r.report}\n`);
            }
            break;
        }
        case 'paper-check': {
            const r = await paperCheck({ symbol: flag('symbol') ?? 'SPY', trade: args.includes('--trade'), log: err });
            process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
            break;
        }
        default:
            err('night-stop <serve|monitor|stdio|account:create|key:create|key:revoke|account:alpaca-keys|halt on|off|sim|paper-check [--symbol S] [--trade]|confirm --rule R|ai-confirm on|off>');
            process.exitCode = cmd ? 1 : 0;
    }
}
main().catch((e) => {
    err(String(e?.stack ?? e));
    process.exit(1);
});
//# sourceMappingURL=cli.js.map