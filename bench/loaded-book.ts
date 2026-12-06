import { createApp } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { createMcpServer } from '../src/mcp/server.js';
import { SimClock } from '../src/sim.js';

const START = Date.parse('2026-12-07T18:00:00Z');
const clock = new SimClock(START);
const app = createApp({ env: {}, now: clock.now, params: { ...DEFAULT_PARAMS, triggerJitterMaxPct: 0, hardFloorMaxStartDelayMs: 0, slicePauseMinMs: 0, slicePauseMaxMs: 0 }, notifier: {} });
const account = app.store.createAccount({ name: 'bench', now: clock.now() });
const broker = new PaperBroker(clock.now);
app.overrides.set(account.id, broker);
const tickers = Array.from({ length: 12 }, (_, i) => `A${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`);
for (const symbol of [...tickers, 'SPY', 'QQQ']) {
  broker.setAsset(symbol);
  broker.setQuote(symbol, 99.98, 100);
  broker.setClose(symbol, 100);
}
const card = {
  agents: ['agent-A'], symbols: tickers, maxQty: 10, maxOrderUsd: 5000, maxExposureUsd: 1_000_000,
  maxRiskUsd: 500_000, maxDailyLossUsd: 500_000, maxEntriesPerDay: 100, maxEntriesPerSymbol: 10,
  maxPriceDeviationPct: 1, expiresAt: START + 10 * 86400_000, resizeDown: false, minRetainedPct: 25,
  syntheticProtectionAccepted: true as const, protectionSessions: ['regular', 'overnight', 'pre_market', 'after_hours'] as const,
  costAllowanceUsd: 0, duplicateWindowSeconds: 0, maxPreflightChecksPerMinute: 4, maxPreflightChecksPerDay: 100,
};
const draft = app.gate.draft(account.id, card);
app.gate.sign(account.id, draft.mandateId, draft.cardHash, 'human', 'member');

const tBlock = performance.now();
for (let i = 0; i < 2000; i++) {
  await app.gate.submit(account.id, 'agent-A', {
    mandateId: draft.mandateId, eventId: `b-${i}`, symbol: 'MSFT', qty: 1, limitPrice: 100,
    softLine: 99, stopPrice: 98, floorMin: 97, validUntil: clock.now() + 60_000,
  });
}
const blockMs = performance.now() - tBlock;

const passSamples: number[] = [];
let passes = 0;
for (const symbol of tickers) {
  for (let n = 0; n < 8; n++) {
    clock.advance(20_000);
    for (const s of [...tickers, 'SPY', 'QQQ']) broker.setQuote(s, 99.98, 100);
    const tOne = performance.now();
    const result = await app.gate.submit(account.id, 'agent-A', {
      mandateId: draft.mandateId, eventId: `${symbol}-${n}`, symbol, qty: 1, limitPrice: 100,
      softLine: 99, stopPrice: 98, floorMin: 97, validUntil: clock.now() + 60_000,
    });
    passSamples.push(performance.now() - tOne);
    if (result.outcome === 'PASS') passes++;
  }
}
const passMs = passSamples.reduce((s, n) => s + n, 0);

const tMcp = performance.now();
for (let i = 0; i < 200; i++) {
  const server = createMcpServer({
    store: app.store, runner: app.runner, gate: app.gate, accountId: account.id, actor: 'agent-A', actorKind: 'agent',
    brokerFor: app.brokerFor, params: app.params, now: clock.now,
  });
  await server.close();
}
const mcpMs = performance.now() - tMcp;
const history: number[] = [];
for (let day = 0; day < 4; day++) {
  clock.advance(86400_000);
  for (const symbol of tickers) {
    for (let n = 0; n < 8; n++) {
      clock.advance(20_000);
      for (const s of [...tickers, 'SPY', 'QQQ']) broker.setQuote(s, 99.98, 100);
      await app.gate.submit(account.id, 'agent-A', {
        mandateId: draft.mandateId, eventId: `d${day}-${symbol}-${n}`, symbol, qty: 1, limitPrice: 100,
        softLine: 99, stopPrice: 98, floorMin: 97, validUntil: clock.now() + 60_000,
      });
    }
  }
}
for (let i = 0; i < 5; i++) {
  clock.advance(20_000);
  for (const s of [...tickers, 'SPY', 'QQQ']) broker.setQuote(s, 99.98, 100);
  const tOne = performance.now();
  const result = await app.gate.submit(account.id, 'agent-A', {
    mandateId: draft.mandateId, eventId: `hist-${i}`, symbol: tickers[i % tickers.length]!, qty: 1, limitPrice: 100,
    softLine: 99, stopPrice: 98, floorMin: 97, validUntil: clock.now() + 60_000,
  });
  history.push(Math.round((performance.now() - tOne) * 100) / 100);
  if (result.outcome !== 'PASS') history.push(-1);
}
console.log(JSON.stringify({ blockMs, passMs, passes, mcpMs, first: passSamples.slice(0, 5).map(n => Math.round(n * 100) / 100), last: passSamples.slice(-5).map(n => Math.round(n * 100) / 100), history }));
app.store.close();
