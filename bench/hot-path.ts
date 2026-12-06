/**
 * Reproducible hot-path benchmark for the Galore Gate runtime.
 * Times the per-trade gate, the pure rule engine, MCP HTTP handling, and a multi-rule monitor tick.
 * Run: npx tsx bench/hot-path.ts
 * The timed region is only the operation under test. Clock advances and fixture setup are outside it.
 */
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { canonicalJson, sha256 } from '../src/crypto.js';
import { evaluate } from '../src/engine.js';
import { gateMandateSchema } from '../src/gate.js';
import { createHttpServer } from '../src/http.js';
import { createMcpServer } from '../src/mcp/server.js';
import { etParts } from '../src/sessions.js';
import { SimClock } from '../src/sim.js';
import type { Rule, RuleState } from '../src/types.js';

const START = Date.parse('2026-12-07T18:00:00Z'); // 13:00 ET: regular session, outside the morning-report window

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((total, sample) => total + sample, 0);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]!;
  return {
    n: sorted.length,
    meanMs: round(sum / sorted.length),
    p50Ms: round(at(0.5)),
    p95Ms: round(at(0.95)),
    minMs: round(sorted[0] ?? 0),
    maxMs: round(sorted.at(-1) ?? 0),
  };
}

function round(n: number) {
  return Math.round(n * 1000) / 1000;
}

async function time(n: number, fn: (i: number) => Promise<void> | void, warmup = 5) {
  for (let i = 0; i < warmup; i++) await fn(-1);
  const samples: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    await fn(i);
    samples.push(performance.now() - t0);
  }
  return stats(samples);
}

function gateApp() {
  const clock = new SimClock(START);
  const app = createApp({
    env: {},
    now: clock.now,
    params: { ...DEFAULT_PARAMS, triggerJitterMaxPct: 0, hardFloorMaxStartDelayMs: 0, slicePauseMinMs: 0, slicePauseMaxMs: 0 },
    notifier: {},
  });
  const account = app.store.createAccount({ name: 'bench', now: clock.now() });
  const broker = new PaperBroker(clock.now);
  app.overrides.set(account.id, broker);
  for (const symbol of ['AAPL', 'MSFT', 'SPY', 'QQQ']) {
    broker.setAsset(symbol);
    broker.setQuote(symbol, 99.98, 100);
    broker.setClose(symbol, 100);
  }
  const card = {
    agents: ['agent-A'], symbols: ['AAPL', 'MSFT'], maxQty: 10, maxOrderUsd: 5000, maxExposureUsd: 1_000_000,
    maxRiskUsd: 50_000, maxDailyLossUsd: 50_000, maxEntriesPerDay: 100, maxEntriesPerSymbol: 10,
    maxPriceDeviationPct: 1, expiresAt: START + 10 * 86400_000, resizeDown: false, minRetainedPct: 25,
    syntheticProtectionAccepted: true as const, protectionSessions: ['regular', 'overnight', 'pre_market', 'after_hours'] as const,
    costAllowanceUsd: 0, duplicateWindowSeconds: 0, maxPreflightChecksPerMinute: 4, maxPreflightChecksPerDay: 100,
  };
  const draft = app.gate.draft(account.id, card);
  app.gate.sign(account.id, draft.mandateId, draft.cardHash, 'human', 'member');
  return { app, clock, account, broker, mandateId: draft.mandateId };
}

function ruleFixture(i: number): { rule: Rule; state: RuleState } {
  const rule: Rule = {
    id: `rule_${i}`, accountId: 'acct', symbol: 'AAPL', qty: 20, softLine: 99, hardFloor: 98, floorMin: 97,
    sessions: ['regular', 'overnight'], createdAt: START, expiresAt: START + 86400_000, status: 'active',
    mandateId: 'mdt', preset: null, sourceText: null, cardHash: 'abc', broker: 'alpaca-paper',
  };
  const state: RuleState = { ruleId: rule.id, softBreachSince: null, selling: null, sellingSince: null, soldQty: 0, orderSeq: 0, lastObservedAt: START };
  return { rule, state };
}

async function main() {
  const blocked = gateApp();
  const block = await time(400, async () => {
    const result = await blocked.app.gate.submit(blocked.account.id, 'agent-A', {
      mandateId: blocked.mandateId, eventId: 'nope', symbol: 'MRK', qty: 1, limitPrice: 100,
      softLine: 99, stopPrice: 98, floorMin: 97, validUntil: blocked.clock.now() + 60_000,
    });
    if (result.reason !== 'SYMBOL_NOT_ALLOWED') throw new Error(result.reason);
  });

  const paced = gateApp();
  const passPacedSamples: number[] = [];
  await paced.app.gate.submit(paced.account.id, 'agent-A', {
    mandateId: paced.mandateId, eventId: 'warm', symbol: 'AAPL', qty: 1, limitPrice: 100,
    softLine: 99, stopPrice: 98, floorMin: 97, validUntil: paced.clock.now() + 60_000,
  });
  paced.clock.advance(20_000);
  for (const symbol of ['AAPL', 'MSFT', 'SPY', 'QQQ']) paced.broker.setQuote(symbol, 99.98, 100);
  for (let i = 0; i < 16; i++) {
    const symbol = i % 2 === 0 ? 'AAPL' : 'MSFT';
    const t0 = performance.now();
    const result = await paced.app.gate.submit(paced.account.id, 'agent-A', {
      mandateId: paced.mandateId, eventId: `paced-${i}`, symbol, qty: 1, limitPrice: 100,
      softLine: 99, stopPrice: 98, floorMin: 97, validUntil: paced.clock.now() + 60_000,
    });
    passPacedSamples.push(performance.now() - t0);
    if (result.outcome !== 'PASS') throw new Error(`${result.outcome} ${result.reason}`);
    paced.clock.advance(20_000);
    for (const symbol of ['AAPL', 'MSFT', 'SPY', 'QQQ']) paced.broker.setQuote(symbol, 99.98, 100);
  }

  const engineInput = ruleFixture(0);
  const quote = { symbol: 'AAPL', bid: 100, ask: 100.02, bidSize: 1000, askSize: 1000, t: START };
  const engine = await time(20_000, () => {
    evaluate({
      rule: engineInput.rule, state: engineInput.state, now: START, session: 'regular', quote,
      indexQuotes: [], indexRefCloses: {}, params: DEFAULT_PARAMS,
    });
  }, 1000);

  const card = gateMandateSchema.parse({
    agents: ['agent-A'], symbols: ['AAPL'], maxQty: 10, maxOrderUsd: 1000, maxExposureUsd: 2000,
    maxRiskUsd: 30, maxDailyLossUsd: 100, maxEntriesPerDay: 10, maxEntriesPerSymbol: 2,
    maxPriceDeviationPct: 1, expiresAt: START + 86400_000, resizeDown: false, minRetainedPct: 25,
    syntheticProtectionAccepted: true, protectionSessions: ['regular'],
  });
  const hash = await time(2_000, () => {
    sha256(canonicalJson({ accountId: 'acct', binding: 'paper', ...card }));
  }, 100);
  const sessionParts = await time(5_000, () => {
    etParts(START);
  }, 200);

  const mcpBuild = gateApp();
  const construct = await time(30, () => {
    const server = createMcpServer({
      store: mcpBuild.app.store, runner: mcpBuild.app.runner, gate: mcpBuild.app.gate,
      accountId: mcpBuild.account.id, actor: 'agent-A', actorKind: 'agent',
      brokerFor: mcpBuild.app.brokerFor, params: mcpBuild.app.params, now: mcpBuild.clock.now,
    });
    return server.close();
  }, 2);

  const http = createHttpServer(mcpBuild.app, { env: {}, rateLimit: 100_000, authFailLimit: 100_000 });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const key = mcpBuild.app.store.createApiKey(mcpBuild.account.id).key;
  const client = new Client({ name: 'bench', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  const listed = await time(20, async () => {
    await client.listTools();
  }, 1);
  const status = await time(20, async () => {
    await client.callTool({ name: 'gate_status', arguments: {} });
  }, 1);
  await client.close();
  http.close();

  const monitor = gateApp();
  for (let i = 0; i < 40; i++) {
    const draft = monitor.app.store.createRule(monitor.account.id, {
      symbol: 'AAPL', qty: 10, softLine: 90, hardFloor: 80, floorMin: 70,
      sessions: ['regular', 'overnight'], expiresInDays: 30, preset: null, sourceText: 'bench',
    }, monitor.clock.now(), true);
    monitor.app.store.signMandate(monitor.account.id, draft.id, draft.cardHash, 'human', monitor.clock.now());
  }
  const tick = await time(15, async () => {
    const result = await monitor.app.runner.tick();
    if (!result.ran || result.accounts < 1) throw new Error('tick did not run');
  }, 2);

  const report = {
    measuredAt: new Date().toISOString(),
    node: process.version,
    note: 'Milliseconds per operation. passPaced advances the evaluation clock outside the timer so each sample is a full PASS under the 4-per-minute preflight cap.',
    blockSymbol: block,
    passPaced: stats(passPacedSamples),
    evaluate: engine,
    mandateHash: hash,
    etParts: sessionParts,
    constructMcpServer: construct,
    mcpListTools: listed,
    mcpGateStatus: status,
    runnerTick40Rules: tick,
  };
  console.log(JSON.stringify(report, null, 2));
  blocked.app.store.close();
  paced.app.store.close();
  mcpBuild.app.store.close();
  monitor.app.store.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
