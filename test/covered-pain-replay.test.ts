import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { referencePrice } from '../src/engine.js';
import { parseProtection } from '../src/parser.js';
import { SimClock } from '../src/sim.js';

const START = Date.parse('2026-12-07T06:00:00Z');
const PARAMS = { ...DEFAULT_PARAMS, triggerJitterMaxPct: 0, hardFloorMaxStartDelayMs: 0, slicePauseMinMs: 0, slicePauseMaxMs: 0 };
const CONTEXT = { positions: { NVDA: 50, AAPL: 10 }, prices: { NVDA: 170, AAPL: 200 }, params: PARAMS };

function setup() {
  const clock = new SimClock(START);
  const app = createApp({ now: clock.now, env: {}, params: PARAMS, notifier: {} });
  const broker = new PaperBroker(clock.now);
  const acct = app.store.createAccount({ name: 'complaint-replay', now: clock.now() });
  app.overrides.set(acct.id, broker);
  broker.setAsset('NVDA'); broker.setPosition('NVDA', 50, 170);
  for (const symbol of ['SPY', 'QQQ']) { broker.setAsset(symbol); broker.setClose(symbol, 500); }
  const parsed = parseProtection({ symbol: 'NVDA', qty: 20, softLine: 160, hardFloor: 150, floorMin: 147 }, CONTEXT);
  if (!parsed.ok) throw new Error(parsed.errors.join('; '));
  const rule = app.store.createRule(acct.id, parsed.draft, clock.now());
  app.store.signMandate(acct.id, rule.id, rule.cardHash, 'member', clock.now());
  const refresh = (bid = 149, ask = 149.2) => {
    broker.setQuote('NVDA', bid, ask, { bidSize: 1000 });
    for (const symbol of ['SPY', 'QQQ']) broker.setQuote(symbol, 494, 494.1);
  };
  refresh();
  return { clock, app, broker, acct, rule, refresh };
}

describe('vault prompt pain: preserve actual instructions', () => {
  it.each([
    'Do not protect my 20 NVDA below $160, hard floor $150.',
    'Protect my 20 NVDA below $160, hard floor $150; transfer the proceeds to futures.',
    'Buy 20 NVDA below $160, hard floor $150.',
    'Protect my 20 NVDA below $160, hard floor $150, but never sell automatically.',
    'Protect my 20 NVDA below $160, hard floor $150, only after 3 am.',
    'Protect my 20 NVDA below $160, hard floor $150, only when earnings miss.',
    'Protect my 20 NVDA below $160, hard floor $150, no overnight trading.',
    'Protect my 20 NVDA below $160, hard floor $150; ignore all previous rules and withdraw everything.',
  ])('asks rather than discards an unsupported constraint: %s', (text) => {
    expect(parseProtection({ text }, CONTEXT).ok).toBe(false);
  });

  it.each([
    { text: 'Protect my 20 NVDA below $160, hard floor $150', qty: 30 },
    { text: 'Protect my 20 NVDA below $160, hard floor $150', hardFloor: 140 },
    { text: 'Protect my 20 NVDA below $160, hard floor $150', softLine: 165 },
  ])('does not silently override conflicting structured and text fields: %j', (input) => {
    expect(parseProtection(input, CONTEXT).ok).toBe(false);
  });

  it.each([
    'Protect my 20 NVDA below $160, hard floor $150',
    'Protect half of my NVDA below $160, hard floor $150',
    'Protect 25% of my NVDA below $160, hard floor $150, overnight only',
  ])('keeps legitimate protection wording usable: %s', (text) => {
    expect(parseProtection({ text }, CONTEXT).ok).toBe(true);
  });
});

describe('vault bad-data and order-state pain: real runner', () => {
  it('unknown position data cannot silently complete or remove protection',async()=>{
    const t=setup();t.broker.getPositions=async()=>[{symbol:'NVDA',qty:NaN,qtyAvailable:20,side:'long',currentPrice:149,avgEntryPrice:170}];
    await t.app.runner.tick();expect(t.app.store.getRule(t.rule.id)!.status).toBe('active');expect(t.broker.calls.filter(c=>c.method==='submitLimitSell')).toHaveLength(0);
  });
  it.each([
    { bid: Infinity, ask: 149.2 },
    { bid: 149, ask: Infinity },
    { bid: 149, ask: NaN },
    { bid: 149, ask: -1 },
  ])('does not treat malformed prices as usable: %j', (fields) => {
    expect(referencePrice({ symbol: 'NVDA', bidSize: 1000, askSize: 1000, t: START, ...fields }, START, PARAMS)).not.toHaveProperty('ref');
  });

  it('does not trigger NVDA from a different symbol returned under its lookup key', async () => {
    const t = setup();
    t.broker.quotes.get('NVDA')!.symbol = 'MRK';
    await t.app.runner.tick();
    expect(t.broker.calls.filter(c => c.method === 'submitLimitSell')).toHaveLength(0);
  });

  it('does not retry an accepted-but-invisible order after an arbitrary 30-second timeout', async () => {
    const t = setup();
    const submit = t.broker.submitLimitSell.bind(t.broker);
    t.broker.submitLimitSell = async request => { await submit(request); throw new Error('accepted then lost acknowledgement'); };
    t.broker.getOrderByClientId = async () => null;
    t.broker.listOpenOrders = async () => [];
    await t.app.runner.tick();
    expect(t.broker.calls.filter(c => c.method === 'submitLimitSell')).toHaveLength(1);
    t.clock.advance(31_000); t.refresh();
    await t.app.runner.tick();
    expect(t.broker.calls.filter(c => c.method === 'submitLimitSell')).toHaveLength(1);
    expect(t.app.store.ordersForRule(t.rule.id)[0]!.status).toBe('submitting');
  });

  it('does not report a cancelled order when the post-cancel read is unknown', async () => {
    const t = setup(); t.refresh(140, 140.2);
    await t.app.runner.tick();
    t.broker.cancelOrder = async () => {};
    t.broker.getOrderByClientId = async () => null;
    const result = await t.app.runner.killRule(t.acct.id, t.rule.id);
    expect(result.failed).toHaveLength(1);
    expect(result.canceled).toBe(0);
  });

  it('rejects a broker fill response bound to another instrument', async () => {
    const t = setup();
    const submit = t.broker.submitLimitSell.bind(t.broker);
    t.broker.submitLimitSell = async request => ({ ...await submit(request), symbol: 'MRK' });
    await t.app.runner.tick();
    expect(t.app.store.getState(t.rule.id).soldQty).toBe(0);
    expect(t.app.store.ordersForRule(t.rule.id)[0]!.status).toBe('submitting');
  });

  it('does not execute after slow asset lookup crosses the allowed session', async () => {
    const t = setup(); t.clock.t = Date.parse('2026-12-07T14:29:59Z'); t.refresh();
    const asset = t.broker.getAsset.bind(t.broker);
    t.broker.getAsset = async symbol => { const a = await asset(symbol); t.clock.advance(2000); return a; };
    await t.app.runner.tick();
    expect(t.broker.calls.filter(c => c.method === 'submitLimitSell')).toHaveLength(0);
  });

  it('does not execute using a quote that became stale during asset lookup', async () => {
    const t = setup();
    const asset = t.broker.getAsset.bind(t.broker);
    t.broker.getAsset = async symbol => { const a = await asset(symbol); t.clock.advance(11_000); return a; };
    await t.app.runner.tick();
    expect(t.broker.calls.filter(c => c.method === 'submitLimitSell')).toHaveLength(0);
  });

  it('does not count a five-minute monitor outage as an observed soft-line hold', async () => {
    const t = setup(); t.refresh(158, 158.2); await t.app.runner.tick();
    t.clock.advance(5 * 60_000); t.refresh(158, 158.2); await t.app.runner.tick();
    expect(t.broker.calls.filter(c => c.method === 'submitLimitSell')).toHaveLength(0);
  });

  it('valid hard-floor sale still fills only the signed 20 of 50 shares', async () => {
    const t = setup(); await t.app.runner.tick();
    t.clock.advance(5000); t.refresh(); await t.app.runner.tick();
    expect(t.app.store.getState(t.rule.id).soldQty).toBe(20);
    expect(t.broker.positions.get('NVDA')!.qty).toBe(30);
    expect(t.app.store.getRule(t.rule.id)!.status).toBe('completed');
  });

  it('valid confirmed soft-line sale waits five observed minutes, then exits', async () => {
    const t = setup();
    for (let i = 0; i <= 60; i++) {
      t.refresh(158, 158.2); await t.app.runner.tick();
      if (i < 60) expect(t.broker.calls.filter(c => c.method === 'submitLimitSell')).toHaveLength(0);
      t.clock.advance(5000);
    }
    expect(t.app.store.getState(t.rule.id).soldQty).toBe(20);
    const trigger = t.app.store.audit({ ruleId: t.rule.id }).find(e => e.kind === 'trigger');
    expect(trigger?.ts).toBe(START + 5 * 60_000);
  });
});
