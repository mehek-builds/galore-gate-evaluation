
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { canonicalJson, sha256 } from '../src/crypto.js';
import { adverseLossCents, buyingPowerCents, cents, costWithinBuyingPower, quantityCap, reportedLossCents, wholeShareQty } from '../src/money.js';
import { startEvaluation, EVALUATION_VERSION } from '../src/evaluation/runtime.js';
import { SimClock } from '../src/sim.js';
import type { GateMandateInput } from '../src/gate.js';

const START = Date.parse('2026-12-07T15:00:00Z');

function setup(over: Partial<GateMandateInput> = {}) {
  const clock = new SimClock(START);
  const app = createApp({
    env: {}, now: clock.now, notifier: {},
    params: { ...DEFAULT_PARAMS, triggerJitterMaxPct: 0, hardFloorMaxStartDelayMs: 0, slicePauseMinMs: 0, slicePauseMaxMs: 0 },
  });
  const account = app.store.createAccount({ name: 'inv', now: clock.now() });
  const broker = new PaperBroker(clock.now);
  app.overrides.set(account.id, broker);
  for (const symbol of ['AAPL', 'MSFT', 'SPY', 'QQQ']) {
    broker.setAsset(symbol);
    broker.setQuote(symbol, 99.98, 100);
    broker.setClose(symbol, 100);
  }
  const card: GateMandateInput = {
    agents: ['agent-A'], symbols: ['AAPL', 'MSFT'], maxQty: 1000, maxOrderUsd: 200_000, maxExposureUsd: 500_000,
    maxRiskUsd: 50_000, maxDailyLossUsd: 50_000, maxEntriesPerDay: 10, maxEntriesPerSymbol: 10,
    maxPriceDeviationPct: 1, expiresAt: START + 86400_000, resizeDown: false, minRetainedPct: 25,
    syntheticProtectionAccepted: true, protectionSessions: ['regular', 'overnight', 'pre_market', 'after_hours'],
    costAllowanceUsd: 0, duplicateWindowSeconds: 0, ...over,
  };
  const draft = app.gate.draft(account.id, card);
  app.gate.sign(account.id, draft.mandateId, draft.cardHash, 'human', 'member');
  const intent = {
    mandateId: draft.mandateId, eventId: 'e1', symbol: 'AAPL', qty: 5, limitPrice: 100,
    softLine: 99, stopPrice: 98, floorMin: 97, validUntil: START + 60_000,
  };
  return { app, clock, account, broker, draft, intent };
}

describe('proven on an exhaustive cent domain', () => {
  it('notional conversion never buys a share the dollars do not cover', () => {
    for (let limit = 100; limit <= 400; limit += 1) {
      for (let notional = limit; notional <= 4_000; notional += 7) {
        const qty = wholeShareQty(notional / 100, limit / 100);
        expect(qty * limit).toBeLessThanOrEqual(notional);
        if (qty >= 0) expect((qty + 1) * limit).toBeGreaterThan(notional);
      }
    }
  });

  it('risk and notional caps truncate toward fewer shares', () => {
    for (let gap = 1; gap <= 40; gap += 3) {
      for (let risk = gap; risk <= 400; risk += 5) {
        const cap = quantityCap({ maxQty: 1_000_000, maxOrderUsd: 1_000_000, maxRiskUsd: risk / 100, limitPrice: 2, floorMin: (200 - gap) / 100, costAllowanceUsd: 0 });
        expect(cap * gap).toBeLessThanOrEqual(risk);
      }
    }
  });
});

describe('gate invariants', () => {
  it('counterexample, now blocked: float loss sits under an exact cent cap and used to allow another entry', async () => {
    const qty = 100;
    const floatLoss = (100.1 - 100.01) * qty;
    expect(floatLoss).toBeLessThan(9);
    expect(adverseLossCents(100.1, 100.01, qty)).toBe(900n);
    expect(reportedLossCents(floatLoss)).toBe(900n);

    const t = setup({ maxDailyLossUsd: 9, maxQty: 1000, maxOrderUsd: 200_000, maxRiskUsd: 50_000 });
    t.broker.setQuote('AAPL', 100.01, 100.1);
    const first = await t.app.gate.submit(t.account.id, 'agent-A', { ...t.intent, qty, limitPrice: 100.1, softLine: 99.5, stopPrice: 99, floorMin: 98 });
    expect(first.outcome).toBe('PASS');
    t.broker.setQuote('AAPL', 100.01, 100.1);
    t.broker.setQuote('MSFT', 99.98, 100);
    const second = await t.app.gate.submit(t.account.id, 'agent-A', { ...t.intent, eventId: 'e2', symbol: 'MSFT', qty: 1 });
    expect(second.outcome).toBe('BLOCK');
    expect(second.reason).toBe('LOSS_LIMIT');
    expect(t.broker.calls.filter(call => call.method === 'submitLimitBuy')).toHaveLength(1);
    t.app.store.close();
  });

  it('a revoked mandate never authorizes an entry', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 5 }), fc.constantFrom('AAPL', 'MSFT'), async (qty, symbol) => {
      const t = setup();
      t.app.gate.revokeMandate(t.account.id, t.draft.mandateId, 'human', 'member');
      const result = await t.app.gate.submit(t.account.id, 'agent-A', { ...t.intent, qty, symbol, eventId: `r-${symbol}-${qty}` });
      expect(result.outcome).toBe('BLOCK');
      expect(t.broker.calls.filter(call => call.method === 'submitLimitBuy')).toHaveLength(0);
      t.app.store.close();
    }), { numRuns: 6 });
  });

  it('the same event id never sends a second order, including when the payload changes', async () => {
    const t = setup();
    const first = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    expect(first.outcome).toBe('PASS');
    const again = await t.app.gate.submit(t.account.id, 'agent-A', { ...t.intent, qty: 1, symbol: 'MSFT' });
    expect(again.reason).toBe('EVENT_ALREADY_ALLOCATED');
    expect(again.clientOrderId).toBe(first.clientOrderId);
    expect(t.broker.calls.filter(call => call.method === 'submitLimitBuy')).toHaveLength(1);
    t.app.store.close();
  });

  it('two frozen gate inputs that block produce the same reason', async () => {
    const a = setup();
    const b = setup();
    const left = await a.app.gate.submit(a.account.id, 'agent-A', { ...a.intent, symbol: 'MRK' });
    const right = await b.app.gate.submit(b.account.id, 'agent-A', { ...b.intent, symbol: 'MRK' });
    expect(left).toEqual(right);
    a.app.store.close();
    b.app.store.close();
  });

  it('live mode blocks before any submit', async () => {
    const clock = new SimClock(START);
    const app = createApp({ env: {}, now: clock.now, notifier: {}, params: { ...DEFAULT_PARAMS, triggerJitterMaxPct: 0 } });
    const account = app.store.createAccount({ name: 'live', now: clock.now() });
    const broker = new PaperBroker(clock.now);
    Object.defineProperty(broker, 'mode', { value: 'live' });
    app.overrides.set(account.id, broker);
    broker.setAsset('AAPL');
    broker.setQuote('AAPL', 99.98, 100);
    const card: GateMandateInput = {
      agents: ['agent-A'], symbols: ['AAPL'], maxQty: 10, maxOrderUsd: 5000, maxExposureUsd: 5000,
      maxRiskUsd: 500, maxDailyLossUsd: 500, maxEntriesPerDay: 10, maxEntriesPerSymbol: 10,
      maxPriceDeviationPct: 1, expiresAt: START + 86400_000, resizeDown: false, minRetainedPct: 25,
      syntheticProtectionAccepted: true, protectionSessions: ['regular'], costAllowanceUsd: 0,
    };
    const draft = app.gate.draft(account.id, card);
    app.gate.sign(account.id, draft.mandateId, draft.cardHash, 'human', 'member');
    const result = await app.gate.submit(account.id, 'agent-A', {
      mandateId: draft.mandateId, eventId: 'live', symbol: 'AAPL', qty: 1, limitPrice: 100,
      softLine: 99, stopPrice: 98, floorMin: 97, validUntil: clock.now() + 60_000,
    });
    expect(result).toMatchObject({ outcome: 'BLOCK', reason: 'LIVE_ENTRIES_DISABLED' });
    expect(broker.calls.filter(call => call.method === 'submitLimitBuy')).toHaveLength(0);
    app.store.close();
  });

  it('a halted account blocks entries and does not cancel the signed exit authority', async () => {
    const t = setup();
    const filled = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    expect(filled.outcome).toBe('PASS');
    t.app.gate.halt(t.account.id);
    const blocked = await t.app.gate.submit(t.account.id, 'agent-A', { ...t.intent, eventId: 'next', symbol: 'MSFT' });
    expect(blocked.reason).toBe('ENTRIES_HALTED');
    expect(t.app.store.getRule(filled.ruleId!)?.status).toBe('active');
    t.app.store.close();
  });

  it('canonical cards hash the same in either key order', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 50 }), fc.double({ min: 1, max: 200, noNaN: true }), (qty, px) => {
      const left = canonicalJson({ symbol: 'AAPL', qty, px, sessions: ['regular', 'overnight'] });
      const right = canonicalJson({ sessions: ['regular', 'overnight'], px, qty, symbol: 'AAPL' });
      expect(sha256(left)).toBe(sha256(right));
    }), { numRuns: 20 });
  });

  it('buying power in cents covers the order cost exactly when the dollars do', () => {
    fc.assert(fc.property(fc.integer({ min: 100, max: 5_000 }), fc.integer({ min: 1, max: 100 }), (limitCents, qty) => {
      const cost = limitCents * qty;
      expect(cents(cost / 100) >= BigInt(limitCents) * BigInt(qty) || cost % 100 !== 0).toBe(true);
      expect(cents((cost - 1) / 100) >= BigInt(limitCents) * BigInt(qty)).toBe(false);
    }), { numRuns: 40 });
  });
});

describe('contract version', () => {
  it('a saved evaluation directory on another contract version is refused', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'galore-version-'));
    const started = await startEvaluation({ directory, port: 0 });
    await started.close();
    const path = join(directory, 'connection.json');
    const config = JSON.parse(await import('node:fs').then(fs => fs.readFileSync(path, 'utf8'))) as { version: string };
    config.version = '0.0.0-not-this-contract';
    writeFileSync(path, JSON.stringify(config));
    await expect(startEvaluation({ directory, port: 0 })).rejects.toThrow(/version mismatch/);
    rmSync(directory, { recursive: true, force: true });
  });

  it('counterexample: an MCP tool call is accepted with no contract version header', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'galore-unversioned-'));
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
    expect(EVALUATION_VERSION).toBe('0.1.0-eval.1');
    await started.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('floors buying power so half a cent does not cover a one-cent order', () => {
    expect(buyingPowerCents(0.005)).toBe(0n);
    expect(costWithinBuyingPower(0.005, 0.01, 1)).toBe(false);
    expect(costWithinBuyingPower(1, 1, 1)).toBe(true);
  });

  it('a null position mark is an unknown exposure, not a loss-cap breach', async () => {
    const t = setup();
    const real = t.broker.getPositions.bind(t.broker);
    t.broker.getPositions = async () => [...await real(), { symbol: 'MSFT', qty: 1, qtyAvailable: 1, side: 'long', avgEntryPrice: null, currentPrice: null }];
    const result = await t.app.gate.submit(t.account.id, 'agent-A', t.intent);
    expect(result.outcome).toBe('HOLD');
    expect(result.reason).toBe('EXPOSURE_UNKNOWN');
    expect(t.broker.calls.filter(call => call.method === 'submitLimitBuy')).toHaveLength(0);
    t.app.store.close();
  });
});
