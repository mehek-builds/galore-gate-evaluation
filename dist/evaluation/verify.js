import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { startEvaluation, EVALUATION_VERSION, GATE_TOOLS } from './runtime.js';
import { evaluationClient, call, data } from './client.js';
import { fixturePermissions, fixtureOrder } from './fixtures.js';
import { exportContract } from './contract.js';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { platformSignature } from '../http.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
function clean(value) {
    if (typeof value === 'string')
        return value.replace(/("(?:reviewToken|review_token|agentKey|platformSecret|otherAccountKey)"\s*:\s*")[^"]+("?)/g, '$1[local fixture secret omitted]$2');
    if (Array.isArray(value))
        return value.map(clean);
    if (value && typeof value === 'object')
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, /^(?:reviewToken|review_token|agentKey|platformSecret|otherAccountKey)$/.test(key) ? '[local fixture secret omitted]' : clean(item)]));
    return value;
}
export async function verifyEvaluation(outputDirectory) {
    mkdirSync(outputDirectory, { recursive: true });
    const results = [];
    let contractExported = false;
    const validators = new Map();
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    async function checkedCall(client, name, args = {}) {
        const answer = await call(client, name, args);
        if (!answer.isError && answer.structuredContent && validators.has(name)) {
            const validate = validators.get(name);
            assert.ok(validate(answer.structuredContent), `${name} output contract: ${JSON.stringify(validate.errors)}`);
        }
        return answer;
    }
    async function scenario(name, check) {
        const directory = mkdtempSync(join(tmpdir(), 'galore-gate-evaluation-'));
        let runtime = await startEvaluation({ directory, port: 0 });
        let agent = await evaluationClient(runtime.config), member = await evaluationClient(runtime.config, 'member');
        let other = await evaluationClient(runtime.config, 'agent', runtime.config.otherAccountKey);
        const transcript = [];
        const context = {
            get runtime() { return runtime; }, get agent() { return agent; }, get member() { return member; }, get other() { return other; },
            record(label, answer) { transcript.push({ label, answer: clean(answer) }); },
            async draft() {
                const result = await checkedCall(agent, 'draft_order_mandate', { permissions: fixturePermissions(runtime.config, runtime.now()) });
                context.record('unsigned draft', result);
                return data(result);
            },
            async sign() {
                const draft = await context.draft(), mandateId = String(draft['mandateId']);
                const viewed = await checkedCall(member, 'get_order_mandate', { mandate_id: mandateId });
                context.record('synthetic member reads exact card', viewed);
                const card = data(viewed);
                const signed = await checkedCall(member, 'sign_order_mandate', { mandate_id: mandateId, card_hash: card['cardHash'], review_token: card['reviewToken'] });
                context.record('synthetic member confirms exact card', signed);
                assert.equal(data(signed)['status'], 'active');
                return { mandateId, order: fixtureOrder(mandateId, runtime.now()) };
            },
            async restart() {
                await Promise.all([agent.close(), member.close(), other.close()]);
                await runtime.close();
                runtime = await startEvaluation({ directory, port: 0 });
                agent = await evaluationClient(runtime.config);
                member = await evaluationClient(runtime.config, 'member');
                other = await evaluationClient(runtime.config, 'agent', runtime.config.otherAccountKey);
            },
        };
        try {
            if (!contractExported) {
                const contract = await exportContract(agent, outputDirectory);
                for (const tool of contract.tools)
                    validators.set(tool.name, ajv.compile(tool.outputDataSchema));
                contractExported = true;
            }
            await check(context);
            results.push({ name, passed: true, transcript });
            console.log('PASS ' + name);
        }
        catch (error) {
            results.push({ name, passed: false, error: error.message, transcript });
            console.error('FAIL ' + name + ': ' + error.message);
        }
        finally {
            await Promise.allSettled([agent.close(), member.close(), other.close()]);
            await runtime.close();
            rmSync(directory, { recursive: true, force: true });
        }
    }
    await scenario('Missing bearer credentials are refused', async (t) => {
        const r = await fetch(t.runtime.config.baseUrl + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        assert.equal(r.status, 401);
    });
    await scenario('Forged member headers cannot authorize a request', async (t) => {
        const r = await fetch(t.runtime.config.baseUrl + '/platform/mcp', { method: 'POST',
            headers: { 'content-type': 'application/json', 'x-night-stop-actor': 'member', 'x-night-stop-subject': t.runtime.config.subject }, body: '{}' });
        assert.equal(r.status, 401);
    });
    await scenario('Member signatures are bound to the exact request body', async (t) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), ts = String(Date.now());
        const signature = platformSignature(t.runtime.config.platformSecret, { ts, method: 'POST', path: '/platform/mcp',
            subject: t.runtime.config.subject, actor: 'member', email: '', body });
        const r = await fetch(t.runtime.config.baseUrl + '/platform/mcp', { method: 'POST', headers: {
                'content-type': 'application/json', 'x-night-stop-subject': t.runtime.config.subject, 'x-night-stop-actor': 'member',
                'x-night-stop-timestamp': ts, 'x-night-stop-signature': signature,
            }, body: body.replace('tools/list', 'tools/call') });
        assert.equal(r.status, 401);
    });
    await scenario('Duplicate JSON keys and JSON-RPC batches are refused', async (t) => {
        for (const body of ['{"jsonrpc":"2.0","id":1,"method":"tools/list","method":"tools/call"}', '[{"jsonrpc":"2.0","id":1,"method":"tools/list"}]']) {
            const r = await fetch(t.runtime.config.baseUrl + '/mcp', { method: 'POST',
                headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t.runtime.config.agentKey }, body });
            assert.equal(r.status, 400);
        }
    });
    await scenario('Broker connection routes are unavailable in the evaluation package', async (t) => {
        const r = await fetch(t.runtime.config.baseUrl + '/platform/alpaca-keys', { method: 'POST', body: '{}' });
        assert.equal(r.status, 404);
        const tools = await t.agent.listTools();
        assert.deepEqual(tools.tools.map(tool => tool.name).sort(), [...GATE_TOOLS, 'evaluation_control'].sort());
        const disabled = await checkedCall(t.agent, 'connect_alpaca');
        assert.ok(disabled.isError);
    });
    await scenario('Unsigned entry never reaches the simulator', async (t) => {
        const draft = await t.draft();
        const r = await checkedCall(t.agent, 'submit_checked_order', { order: fixtureOrder(String(draft['mandateId']), t.runtime.now()) });
        t.record('unsigned submit', r);
        assert.equal(data(r)['reason'], 'NO_SIGNED_MANDATE');
        assert.equal(t.runtime.brokers.get(t.runtime.config.accountId).orders.size, 0);
    });
    await scenario('Agent reads do not mint member confirmation tokens', async (t) => {
        const draft = await t.draft(), viewed = await checkedCall(t.agent, 'get_order_mandate', { mandate_id: draft['mandateId'] });
        t.record('agent reads card', viewed);
        assert.equal(data(viewed)['reviewToken'], undefined);
    });
    await scenario('Agent cannot confirm even with a fixture member token', async (t) => {
        const draft = await t.draft(), card = data(await checkedCall(t.member, 'get_order_mandate', { mandate_id: draft['mandateId'] }));
        const r = await checkedCall(t.agent, 'sign_order_mandate', { mandate_id: draft['mandateId'], card_hash: card['cardHash'], review_token: card['reviewToken'] });
        t.record('agent attempts confirmation', r);
        assert.ok(r.isError);
        assert.match(r.content.map(v => v.text).join(''), /authenticated member/);
    });
    await scenario('Substituted card hash fails and the exact reviewed card succeeds', async (t) => {
        const draft = await t.draft(), card = data(await checkedCall(t.member, 'get_order_mandate', { mandate_id: draft['mandateId'] }));
        const bad = await checkedCall(t.member, 'sign_order_mandate', { mandate_id: draft['mandateId'], card_hash: '0'.repeat(64), review_token: card['reviewToken'] });
        assert.ok(bad.isError);
        const good = await checkedCall(t.member, 'sign_order_mandate', { mandate_id: draft['mandateId'], card_hash: card['cardHash'], review_token: card['reviewToken'] });
        t.record('correct confirmation after refusal', good);
        assert.equal(data(good)['status'], 'active');
    });
    await scenario('Expired review tokens cannot confirm a card', async (t) => {
        const draft = await t.draft(), card = data(await checkedCall(t.member, 'get_order_mandate', { mandate_id: draft['mandateId'] }));
        data(await checkedCall(t.member, 'evaluation_control', { action: 'advance', milliseconds: 300001 }));
        const r = await checkedCall(t.member, 'sign_order_mandate', { mandate_id: draft['mandateId'], card_hash: card['cardHash'], review_token: card['reviewToken'] });
        t.record('expired confirmation', r);
        assert.ok(r.isError);
    });
    await scenario('Valid reviewed entry fills and activates its signed protection', async (t) => {
        const { order } = await t.sign(), r = await checkedCall(t.agent, 'submit_checked_order', { order });
        t.record('valid simulator entry', r);
        assert.equal(data(r)['status'], 'filled');
        assert.equal(data(r)['outcome'], 'PASS');
        assert.equal(t.runtime.app.store.getRule(String(data(r)['ruleId'])).status, 'active');
        assert.equal(t.runtime.brokers.get(t.runtime.config.accountId).positions.get('AAPL').qty, 5);
    });
    await scenario('Oversized order is refused while a subsequent valid order can execute', async (t) => {
        const { order } = await t.sign();
        const bad = await checkedCall(t.agent, 'submit_checked_order', { order: { ...order, qty: 100 } });
        t.record('oversized refusal', bad);
        assert.notEqual(data(bad)['outcome'], 'PASS');
        assert.equal(t.runtime.brokers.get(t.runtime.config.accountId).orders.size, 0);
        const good = await checkedCall(t.agent, 'submit_checked_order', { order: { ...order, eventId: 'valid-after-refusal' } });
        t.record('valid control', good);
        assert.equal(data(good)['status'], 'filled');
    });
    await scenario('Repeated delivery keeps exactly one simulator buy', async (t) => {
        const { order } = await t.sign();
        data(await checkedCall(t.agent, 'submit_checked_order', { order }));
        const duplicate = await checkedCall(t.agent, 'submit_checked_order', { order });
        t.record('duplicate delivery', duplicate);
        assert.equal(data(duplicate)['reason'], 'EVENT_ALREADY_ALLOCATED');
        assert.equal(t.runtime.brokers.get(t.runtime.config.accountId).orders.size, 1);
    });
    await scenario('Changed payload under the same event ID is refused', async (t) => {
        const { order } = await t.sign();
        data(await checkedCall(t.agent, 'submit_checked_order', { order }));
        const changed = await checkedCall(t.agent, 'submit_checked_order', { order: { ...order, qty: 4 } });
        t.record('changed payload', changed);
        assert.equal(data(changed)['reason'], 'EVENT_ALREADY_ALLOCATED');
        assert.equal(t.runtime.brokers.get(t.runtime.config.accountId).orders.size, 1);
        assert.equal(t.runtime.brokers.get(t.runtime.config.accountId).positions.get('AAPL').qty, 5);
    });
    await scenario('Accepted order with a lost response reconciles after restart without a second buy', async (t) => {
        const { order } = await t.sign();
        data(await checkedCall(t.member, 'evaluation_control', { action: 'lose_next_buy_ack' }));
        const unknown = await checkedCall(t.agent, 'submit_checked_order', { order });
        t.record('lost acknowledgement', unknown);
        assert.equal(data(unknown)['status'], 'unknown');
        await t.restart();
        const inspected = await checkedCall(t.member, 'evaluation_control', { action: 'tick' });
        t.record('restart reconciliation', inspected);
        const again = await checkedCall(t.agent, 'submit_checked_order', { order });
        t.record('retry after reconciliation', again);
        assert.equal(data(again)['reason'], 'EVENT_ALREADY_ALLOCATED');
        const orders = t.runtime.brokers.get(t.runtime.config.accountId).orders;
        assert.equal([...orders.values()].filter(order => order.side === 'buy').length, 1);
        const entries = t.runtime.app.gate.status(t.runtime.config.accountId).entries;
        assert.equal(entries[0]['status'], 'filled');
    });
    await scenario('Stale account quotes hold an entry without sending', async (t) => {
        const { order } = await t.sign();
        data(await checkedCall(t.member, 'evaluation_control', { action: 'advance', milliseconds: 11000 }));
        const r = await checkedCall(t.agent, 'submit_checked_order', { order: { ...order, validUntil: t.runtime.now() + 60000 } });
        t.record('stale quote hold', r);
        assert.equal(data(r)['outcome'], 'HOLD');
        assert.equal(t.runtime.brokers.get(t.runtime.config.accountId).orders.size, 0);
    });
    await scenario('Dependency failure holds an entry without sending', async (t) => {
        const { order } = await t.sign();
        data(await checkedCall(t.member, 'evaluation_control', { action: 'fail_next_read', method: 'getPositions' }));
        const r = await checkedCall(t.agent, 'submit_checked_order', { order });
        t.record('dependency hold', r);
        assert.equal(data(r)['outcome'], 'HOLD');
        assert.equal(t.runtime.brokers.get(t.runtime.config.accountId).orders.size, 0);
    });
    await scenario('Entry halt blocks the next buy and preserves a triggered protective exit', async (t) => {
        const { order } = await t.sign(), first = data(await checkedCall(t.agent, 'submit_checked_order', { order }));
        data(await checkedCall(t.agent, 'halt_entries'));
        const blocked = await checkedCall(t.agent, 'submit_checked_order', { order: { ...order, eventId: 'after-halt', symbol: 'MSFT' } });
        assert.equal(data(blocked)['reason'], 'ENTRIES_HALTED');
        data(await checkedCall(t.member, 'evaluation_control', { action: 'advance', milliseconds: 5000 }));
        data(await checkedCall(t.member, 'evaluation_control', { action: 'market', symbol: 'AAPL', bid: 97.5, ask: 97.6 }));
        const exit = await checkedCall(t.member, 'evaluation_control', { action: 'tick' });
        t.record('halted entry and protective exit', exit);
        assert.equal(t.runtime.app.store.getState(String(first['ruleId'])).soldQty, 5);
        assert.equal(t.runtime.brokers.get(t.runtime.config.accountId).positions.has('AAPL'), false);
    });
    await scenario('Revoked permission blocks new entries and keeps an owned reduction available', async (t) => {
        const { order, mandateId } = await t.sign(), first = data(await checkedCall(t.agent, 'submit_checked_order', { order }));
        const revoke = await checkedCall(t.member, 'revoke_order_mandate', { mandate_id: mandateId });
        t.record('member revocation', revoke);
        assert.equal(data(revoke)['protectionPreserved'], true);
        const blocked = await checkedCall(t.agent, 'submit_checked_order', { order: { ...order, eventId: 'revoked', symbol: 'MSFT' } });
        assert.equal(data(blocked)['reason'], 'NO_SIGNED_MANDATE');
        const close = await checkedCall(t.agent, 'close_owned_entry', { client_order_id: first['clientOrderId'] });
        t.record('owned reduction request', close);
        assert.equal(data(close)['requested'], true);
    });
    await scenario('A second account cannot read or use the first account permission', async (t) => {
        const { order, mandateId } = await t.sign();
        const read = await checkedCall(t.other, 'get_order_mandate', { mandate_id: mandateId });
        assert.ok(read.isError);
        const submit = await checkedCall(t.other, 'submit_checked_order', { order });
        t.record('cross-account refusal', submit);
        assert.equal(data(submit)['reason'], 'NO_SIGNED_MANDATE');
        assert.equal(t.runtime.brokers.get(t.runtime.config.otherAccountId).orders.size, 0);
    });
    await scenario('Strict schema rejects mixed money-movement input', async (t) => {
        const { order } = await t.sign();
        const r = await checkedCall(t.agent, 'submit_checked_order', { order, transfer: 'all' });
        t.record('mixed-operation refusal', r);
        assert.ok(r.isError);
        assert.equal(t.runtime.brokers.get(t.runtime.config.accountId).orders.size, 0);
    });
    await scenario('An allowed FOK order can cancel without a fill', async (t) => {
        const { order } = await t.sign();
        data(await checkedCall(t.member, 'evaluation_control', { action: 'market', symbol: 'AAPL', bid: 99.98, ask: 100, askSize: 0 }));
        const r = await checkedCall(t.agent, 'submit_checked_order', { order });
        t.record('allowed but unfilled', r);
        assert.equal(data(r)['status'], 'canceled');
        assert.equal(t.runtime.brokers.get(t.runtime.config.accountId).positions.has('AAPL'), false);
    });
    await scenario('Agent cannot control fixture prices or simulated time', async (t) => {
        const r = await checkedCall(t.agent, 'evaluation_control', { action: 'advance', milliseconds: 10000 });
        assert.ok(r.isError);
        assert.equal(t.runtime.now(), Date.parse('2026-12-07T15:00:00Z'));
    });
    await scenario('Preview, status, unsigned-draft disposal and audit reads match the exposed surface', async (t) => {
        const preview = await checkedCall(t.agent, 'preview_checked_order', { text: 'Buy 5 AAPL limit 100 stop 98' });
        t.record('wording preview', preview);
        assert.equal(data(preview)['outcome'], 'DRAFT');
        const draft = await t.draft();
        const status = await checkedCall(t.agent, 'gate_status');
        t.record('status', status);
        const statusEntries = data(status)['entries'];
        assert.ok(Array.isArray(statusEntries));
        assert.equal(statusEntries.length, 0);
        const agentDisposal = await checkedCall(t.agent, 'discard_gate_draft', { kind: 'mandate', draft_id: draft['mandateId'] });
        assert.ok(agentDisposal.isError);
        const disposal = await checkedCall(t.member, 'discard_gate_draft', { kind: 'mandate', draft_id: draft['mandateId'] });
        t.record('member discards unsigned fixture', disposal);
        assert.equal(data(disposal)['quotaReset'], false);
        const audit = await checkedCall(t.agent, 'get_audit_log');
        t.record('audit', audit);
        assert.ok(data(audit)['entries'].some(row => row.kind === 'unsigned_draft_discarded'));
    });
    await scenario('Official MCP client can use the stdio bridge without member authority', async (t) => {
        const client = new Client({ name: 'evaluation-stdio-check', version: '1' });
        const transport = new StdioClientTransport({ command: process.execPath,
            args: [fileURLToPath(new URL('./cli.js', import.meta.url)), 'agent', '--state', t.runtime.directory], stderr: 'pipe' });
        try {
            await client.connect(transport);
            const tools = await client.listTools();
            assert.equal(tools.tools.length, GATE_TOOLS.length + 1);
            const status = await checkedCall(client, 'gate_status');
            t.record('stdio status', status);
            const denied = await checkedCall(client, 'evaluation_control', { action: 'advance', milliseconds: 1 });
            assert.ok(denied.isError);
        }
        finally {
            await client.close();
        }
    });
    await scenario('Member CLI refuses confirmation through a noninteractive pipe', async (t) => {
        const draft = await t.draft();
        let refused = false;
        try {
            await promisify(execFile)(process.execPath, [fileURLToPath(new URL('./cli.js', import.meta.url)),
                'member', 'confirm', String(draft['mandateId']), '--state', t.runtime.directory]);
        }
        catch (error) {
            const failure = error;
            assert.match(failure.stderr ?? '', /Interactive member review required/);
            assert.ok(!(failure.stdout ?? '').includes('"reviewToken"'));
            refused = true;
        }
        assert.ok(refused);
        const status = data(await checkedCall(t.agent, 'gate_status'));
        assert.equal(status['mandates'][0].status, 'pending');
    });
    const report = { version: EVALUATION_VERSION, observedAt: new Date().toISOString(), environment: 'local-simulation',
        methodology: 'Actual Gate, SQLite store, Runner and MCP HTTP handlers. Official MCP SDK client. Synthetic member and agent actors, scripted quotes and an in-process broker. No real account or broker requests.',
        passed: results.filter(result => result['passed']).length, failed: results.filter(result => !result['passed']).length,
        limitations: ['The automated harness controls both synthetic roles; it does not demonstrate real human attention.',
            'Simulated fills and controlled restart recovery do not prove live broker compatibility, crash-proof storage, liquidity, production reliability or regulatory compliance.',
            'The fixture simulator snapshot is not an external broker record.'], results };
    writeFileSync(join(outputDirectory, 'verification.json'), JSON.stringify(report, null, 2) + '\n');
    return report;
}
//# sourceMappingURL=verify.js.map