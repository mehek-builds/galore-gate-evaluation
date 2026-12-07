import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { EVALUATION_VERSION, startEvaluation } from '../src/evaluation/runtime.js';

it('reopening an evaluation directory checks the contract version', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'galore-version-'));
  const started = await startEvaluation({ directory, port: 0 });
  await started.close();
  const path = join(directory, 'connection.json');
  const config = JSON.parse(readFileSync(path, 'utf8')) as { version: string };
  config.version = '0.0.0-not-this-contract';
  writeFileSync(path, JSON.stringify(config));
  await expect(startEvaluation({ directory, port: 0 })).rejects.toThrow(/version mismatch/);
  rmSync(directory, { recursive: true, force: true });
});

it('an MCP tool call with no contract version is accepted during the transition', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'galore-mcp-version-'));
  const started = await startEvaluation({ directory, port: 0 });
  const response = await fetch(`${started.config.baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${started.config.agentKey}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  expect(response.status).toBe(200);
  expect(started.config.version).toBe(EVALUATION_VERSION);
  await started.close();
  rmSync(directory, { recursive: true, force: true });
});
