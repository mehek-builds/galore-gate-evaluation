import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { platformSignature } from '../http.js';
import type { EvaluationConfig } from './runtime.js';

export type AgentConfig = Pick<EvaluationConfig, 'baseUrl' | 'agentKey' | 'agentId' | 'accountId' | 'version'>;

export function assertLocalUrl(baseUrl: string) {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(baseUrl)) throw new Error('Evaluation clients only connect to a local 127.0.0.1 HTTP endpoint');
  const port = Number(new URL(baseUrl).port);
  if (!port || port > 65535) throw new Error('Invalid local evaluation port');
}

export async function evaluationClient(config: AgentConfig | EvaluationConfig, role: 'agent' | 'member' = 'agent', alternateKey?: string) {
  assertLocalUrl(config.baseUrl);
  const client = new Client({ name: `galore-evaluation-${role}`, version: '0.1.0-eval.1' });
  if (role === 'agent') {
    await client.connect(new StreamableHTTPClientTransport(new URL(config.baseUrl + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + (alternateKey ?? config.agentKey) } },
    }));
  } else {
    if (!('platformSecret' in config)) throw new Error('Member credentials are required');
    const signedFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init), url = new URL(request.url);
      if (url.origin !== config.baseUrl || url.pathname !== '/platform/mcp') throw new Error('Member signing destination refused');
      const body = await request.clone().text(), ts = String(Date.now());
      const headers = new Headers(request.headers);
      for (const [name, value] of Object.entries({
        'x-night-stop-subject': config.subject, 'x-night-stop-actor': 'member', 'x-night-stop-email': '',
        'x-night-stop-timestamp': ts,
        'x-night-stop-signature': platformSignature(config.platformSecret, { ts, method: request.method,
          path: url.pathname, subject: config.subject, actor: 'member', email: '', body }),
      })) headers.set(name, value);
      return fetch(new Request(request, { headers }));
    };
    await client.connect(new StreamableHTTPClientTransport(new URL(config.baseUrl + '/platform/mcp'), { fetch: signedFetch }));
  }
  return client;
}

export interface ToolAnswer { isError?: boolean; content: Array<{ type: string; text?: string }>; structuredContent?: Record<string, unknown> }
export async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> {
  return await client.callTool({ name, arguments: args }) as ToolAnswer;
}

export function data(answer: ToolAnswer): Record<string, unknown> {
  if (answer.isError || !answer.structuredContent) throw new Error(answer.content.map(item => item.text ?? '').join('\n') || 'Structured result required');
  return answer.structuredContent;
}
