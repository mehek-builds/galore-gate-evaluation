#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { startEvaluation, EVALUATION_VERSION } from './runtime.js';
import { call, data, evaluationClient } from './client.js';
import { fixturePermissions, fixtureOrder } from './fixtures.js';
import { verifyEvaluation } from './verify.js';
import { exportContract } from './contract.js';
const args = process.argv.slice(2), command = args.shift() ?? 'help';
function flag(name, fallback) { const index = args.indexOf('--' + name); return index < 0 ? fallback : args[index + 1] ?? fallback; }
const directory = resolve(flag('state', '.gate-evaluation'));
const print = (value) => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
async function main() {
    if (command === 'serve') {
        const port = Number(flag('port', '8787'));
        if (!Number.isInteger(port) || port < 1 || port > 65535)
            throw new Error('Port must be between 1 and 65535');
        const runtime = await startEvaluation({ directory, port });
        console.log(`Galore Gate ${EVALUATION_VERSION}, LOCAL SIMULATION ONLY`);
        console.log(`MCP: ${runtime.config.baseUrl}/mcp`);
        console.log(`Agent configuration: ${join(directory, 'agent.json')}`);
        console.log('No broker credentials are loaded. Scripted prices and clock; no live or Alpaca orders.');
        let ending = false;
        const stop = async () => { if (ending)
            return; ending = true; await runtime.close(); process.exit(0); };
        process.on('SIGINT', () => void stop());
        process.on('SIGTERM', () => void stop());
        return;
    }
    if (command === 'verify') {
        const report = await verifyEvaluation(resolve(flag('output', 'evaluation-results')));
        print({ passed: report.passed, failed: report.failed, environment: report.environment });
        if (report.failed)
            process.exitCode = 1;
        return;
    }
    if (command === 'agent') {
        // Only the agent file is loaded. The bridge never reads the member signing secret.
        const config = JSON.parse(readFileSync(join(directory, 'agent.json'), 'utf8'));
        const remote = await evaluationClient(config);
        const server = new Server({ name: 'galore-gate-evaluation', version: EVALUATION_VERSION }, { capabilities: { tools: {} } });
        server.setRequestHandler(ListToolsRequestSchema, () => remote.listTools());
        server.setRequestHandler(CallToolRequestSchema, request => remote.callTool(request.params));
        await server.connect(new StdioServerTransport());
        const stop = async () => { await remote.close(); await server.close(); process.exit(0); };
        process.on('SIGINT', () => void stop());
        process.on('SIGTERM', () => void stop());
        return;
    }
    if (['member', 'example', 'contract', 'draft', 'submit'].includes(command)) {
        const config = JSON.parse(readFileSync(join(directory, 'connection.json'), 'utf8'));
        if (command === 'example' || command === 'draft' || command === 'submit') {
            const member = await evaluationClient(config, 'member');
            try {
                const inspection = data(await call(member, 'evaluation_control', { action: 'inspect' }));
                const now = Number(inspection['now']);
                if (command === 'example')
                    print({ permissions: fixturePermissions(config, now),
                        orderAfterMemberConfirmation: fixtureOrder('REPLACE_WITH_CONFIRMED_MANDATE_ID', now),
                        note: 'Illustrative AAPL fixture and scripted prices, not an investment recommendation. These fields create no permission or order.' });
                else {
                    const agent = await evaluationClient(config);
                    try {
                        if (command === 'draft')
                            print(await call(agent, 'draft_order_mandate', { permissions: fixturePermissions(config, now) }));
                        else {
                            const mandateId = flag('mandate', '');
                            if (!mandateId)
                                throw new Error('submit requires --mandate <the exact confirmed fixture mandate>');
                            print(await call(agent, 'submit_checked_order', { order: { ...fixtureOrder(mandateId, now), eventId: flag('event', 'manual-entry-1') } }));
                        }
                    }
                    finally {
                        await agent.close();
                    }
                }
            }
            finally {
                await member.close();
            }
            return;
        }
        if (command === 'contract') {
            const client = await evaluationClient(config);
            try {
                await exportContract(client, resolve(flag('output', 'evaluation-contract')));
            }
            finally {
                await client.close();
            }
            return;
        }
        const member = await evaluationClient(config, 'member');
        try {
            const action = args[0];
            if (action === 'confirm') {
                const id = args[1];
                if (!id)
                    throw new Error('member confirm requires the exact mandate ID');
                const card = data(await call(member, 'get_order_mandate', { mandate_id: id }));
                const { reviewToken: privateToken, ...displayCard } = card;
                void privateToken;
                print(displayCard);
                if (!process.stdin.isTTY || !process.stdout.isTTY)
                    throw new Error('Interactive member review required. No permission was signed.');
                if (typeof card['reviewToken'] !== 'string')
                    throw new Error('This stored card is not currently signable');
                const terminal = createInterface({ input: process.stdin, output: process.stdout });
                let answer;
                try {
                    answer = await terminal.question(`Review the actual card above. Type SIGN ${id} to confirm: `);
                }
                finally {
                    terminal.close();
                }
                if (answer !== `SIGN ${id}`)
                    throw new Error('Member did not confirm the exact card');
                print(await call(member, 'sign_order_mandate', { mandate_id: id, card_hash: card['cardHash'], review_token: card['reviewToken'] }));
            }
            else if (action === 'show') {
                if (!args[1])
                    throw new Error('member show requires a mandate ID');
                const card = data(await call(member, 'get_order_mandate', { mandate_id: args[1] }));
                const { reviewToken: omitted, ...visible } = card;
                void omitted;
                print(visible);
            }
            else if (action === 'revoke') {
                if (!args[1])
                    throw new Error('member revoke requires a mandate ID');
                print(await call(member, 'revoke_order_mandate', { mandate_id: args[1] }));
            }
            else if (action === 'control') {
                if (!args[1])
                    throw new Error('member control requires a JSON object');
                print(await call(member, 'evaluation_control', JSON.parse(args[1])));
            }
            else
                throw new Error('Use member confirm <id>, show <id>, revoke <id>, or control <JSON>');
        }
        finally {
            await member.close();
        }
        return;
    }
    console.log('Galore Gate local evaluation: serve | verify | agent | member | example | draft | submit | contract');
    console.log('Options: --state <local directory>, --port <port>, --output <existing output directory>');
}
main().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
//# sourceMappingURL=cli.js.map