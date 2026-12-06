import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EVALUATION_VERSION } from './runtime.js';
const string = { type: 'string' }, number = { type: 'number' }, integer = { type: 'integer' }, boolean = { type: 'boolean' };
const nullable = (schema) => ({ anyOf: [schema, { type: 'null' }] });
const array = (items) => ({ type: 'array', items });
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const open = { type: 'object', additionalProperties: true };
const json = {};
export async function exportContract(client, outputDirectory) {
    const catalog = await client.listTools();
    const permissions = (catalog.tools.find(tool => tool.name === 'draft_order_mandate').inputSchema.properties['permissions']);
    const result = object({ outcome: { enum: ['BLOCK', 'HOLD', 'PASS', 'REPAIR'] }, reason: string,
        clientOrderId: string, status: string, ruleId: string, qty: number }, ['outcome', 'reason']);
    const gateStatus = object({
        draftLimits: object({ perMinute: integer, perDay: integer, pending: integer,
            budget: object({ day: string, day_count: integer, minute_at: integer, minute_count: integer }) }, ['perMinute', 'perDay', 'pending']),
        mandates: array(object({ id: string, status: string, halted: integer, signed_at: nullable(integer), card: permissions, card_hash: string })),
        entries: array(object({ client_id: string, symbol: string, qty: number, status: string, filled_qty: number, rule_id: string, error: nullable(string) })),
        incidents: array(open), connection: open, exitChecks: array(open),
    }, ['draftLimits', 'mandates', 'entries', 'incidents', 'exitChecks']);
    const outputs = {
        preview_checked_order: object({ outcome: { enum: ['DRAFT', 'CLARIFY', 'READ_ONLY'] }, reason: string,
            fields: object({ symbol: string, qty: integer, notionalUsd: number, limitPrice: number, stopPrice: number }, ['symbol', 'limitPrice', 'stopPrice']) }, ['outcome', 'reason']),
        draft_order_mandate: object({ mandateId: string, cardHash: string, card: permissions, status: { const: 'pending' } }),
        get_order_mandate: object({ mandateId: string, status: string, card: permissions, cardHash: string, integrityValid: boolean,
            account: object({ id: string, name: string, brokerMode: nullable(string) }),
            brokerConnection: object({ matchesCurrent: boolean, fingerprint: string }), reviewInstruction: string,
            reviewToken: string, reviewExpiresAt: integer }, ['mandateId', 'status', 'card', 'cardHash', 'integrityValid', 'account', 'brokerConnection', 'reviewInstruction']),
        sign_order_mandate: object({ mandateId: string, status: { const: 'active' } }),
        submit_checked_order: result,
        revoke_order_mandate: object({ mandateId: string, status: { const: 'revoked' }, protectionPreserved: { const: true } }),
        halt_entries: object({ halted: { const: true }, protectionPreserved: { const: true } }),
        gate_status: gateStatus,
        close_owned_entry: object({ requested: { const: true }, ruleId: string, status: { const: 'waiting_for_valid_quote_and_signed_price_floor' } }),
        discard_gate_draft: object({ discarded: { const: true }, protectionPreserved: { const: true }, quotaReset: { const: false } }),
        get_audit_log: object({ entries: array(object({ at: string, rule_id: nullable(string), kind: string, data: json })) }),
        evaluation_control: object({ environment: { const: 'local-simulation' }, now: integer, accountId: string,
            positions: array(object({ symbol: string, qty: number, avg: number })), orders: array(open), gate: gateStatus,
            protections: array(object({ id: string, symbol: string, status: string, state: open })) }),
    };
    const memberOnly = ['sign_order_mandate', 'revoke_order_mandate', 'discard_gate_draft', 'evaluation_control'];
    const contract = {
        contractVersion: EVALUATION_VERSION, sourceRuntime: 'covered-order-gate 15f10c5066fb381c0033246c81e200cf0c569ee7',
        serverInfo: client.getServerVersion(),
        scope: 'Complete supported public local-evaluation transport and tool surface. Eleven real Gate tools plus one synthetic fixture-control tool. No hosted or live-broker endpoint is promised.',
        baseUrl: 'http://127.0.0.1:8787', protocol: 'MCP Streamable HTTP, stateless POST, JSON-RPC 2.0',
        requestHeaders: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        routes: [
            { method: 'GET', path: '/health', authentication: 'none', response: { ok: true, service: 'galore-gate-evaluation' } },
            { method: 'POST', path: '/mcp', authentication: 'Authorization: Bearer <local evaluation agent API key>', role: 'agent' },
            { method: 'POST', path: '/platform/mcp', authentication: 'HMAC-SHA256 signed trusted-member request; details in INTEGRATION.md', role: 'member or agent as signed by the trusted host' },
        ],
        allOtherPaths: '404, including broker connection and OAuth paths',
        units: { money: 'USD numbers in whole cents; no strings, nonfinite values or fractional cents', quantity: 'positive whole shares', timestamps: 'integer Unix epoch milliseconds', quoteTime: 'scripted evaluation clock' },
        semanticConstraints: [
            'Exactly one of qty and notionalUsd is required on an entry. Notional converts downward to whole shares.',
            'floorMin <= stopPrice < softLine < limitPrice. Prices are between 1 and 1000000 USD and must be whole cents.',
            'An intent must expire after the current evaluation time and no later than 60000 milliseconds ahead.',
            'Entry permission expiry is after the evaluation time and within 90 days; regular protection is required.',
            'Permissions must bind the authenticated agent ID and the actual account. Review tokens are single-use, actor-bound and valid for at most five minutes of evaluation time.',
            'JSON Schema does not encode every arithmetic or cross-field condition. The included source and semantic constraints are normative as well as each generated input schema.',
            'Only regular-session whole-share FOK limit buys enter this path. A PASS is a check result; inspect status and reconcile the broker outcome.',
        ],
        tools: catalog.tools.map(tool => ({ ...tool, role: memberOnly.includes(tool.name) ? 'member' : 'agent or member, subject to account and signed agent scope', outputDataSchema: outputs[tool.name] })),
        resultEnvelope: object({ content: array(object({ type: { const: 'text' }, text: string })), isError: boolean, structuredContent: open }, ['content']),
        errorHandling: {
            http: { '400': 'Malformed JSON, duplicate JSON keys or JSON-RPC batch; malformed member actor', '401': 'Missing/invalid bearer or member signature', '404': 'Path outside the public evaluation surface', '405': 'Wrong method', '413': 'Body exceeds 262144 bytes', '429': 'Request/authentication rate limit', '500': 'Unexpected internal failure' },
            tool: 'An isError=true result has explanatory text and no successful structured result. Treat it as failed, never as an order fill.',
            decision: 'BLOCK or HOLD is not a transport error. PASS or REPAIR still requires status inspection. Unknown/open is unresolved; do not retry with a new event ID.',
            extensibility: 'Incident records, connection diagnostics, simulated broker records and engine state are explicitly extensible objects. Do not depend on undocumented fields.',
        },
        quotas: { requestsPerMinutePerKey: 120, failedAuthenticationPerMinutePerIp: 30, draftsPerMinute: 10, draftsPerDay: 40, pendingDraftsPerAccount: 100, preflightPerMinuteDefault: 4, preflightPerDayDefault: 40, maxBodyBytes: 262144, maxOrderPayloadBytes: 16384 },
    };
    writeFileSync(join(outputDirectory, 'integration-contract.json'), JSON.stringify(contract, null, 2) + '\n');
    writeFileSync(join(outputDirectory, 'tools.json'), JSON.stringify(catalog, null, 2) + '\n');
    return contract;
}
//# sourceMappingURL=contract.js.map