import { createApp, type App } from './app.js';
import { PaperBroker } from './broker/paper.js';
import { DEFAULT_PARAMS } from './config.js';
import { parseProtection } from './parser.js';

/**
 * Paper-trading simulator: a scripted night replayed against the in-process paper broker
 * with a fake clock, driving the real runner, guard and ladder end to end.
 */
export class SimClock {
  constructor(public t: number) {}
  now = () => this.t;
  advance(ms: number) {
    this.t += ms;
  }
}

/** A path step: at minute offset `at`, set the quote. */
export interface PathPoint {
  at: number;
  bid: number;
  ask: number;
  bidSize?: number;
}

export interface Scenario {
  name: string;
  expectation: string;
  start: string; // ISO time
  symbol: string;
  shares: number;
  rule: string;
  /** Previous regular close for the stock and indexes. */
  close: number;
  path: PathPoint[];
  /** Index quotes as % move from close over time (applied to QQQ and SPY). */
  indexPath?: { at: number; movePct: number }[];
  minutes: number;
  asset?: { overnightTradable?: boolean; overnightHalted?: boolean };
}

export interface SimResult {
  scenario: string;
  expectation: string;
  soldQty: number;
  avgPrice: number | null;
  minFillPrice: number | null;
  ruleStatus: string;
  ordersPlaced: number;
  report: string;
  app: App;
  broker: PaperBroker;
  ruleId: string;
}

function at(path: PathPoint[], minute: number): PathPoint | undefined {
  let cur: PathPoint | undefined;
  for (const p of path) if (p.at <= minute) cur = p;
  return cur;
}

export async function runScenario(s: Scenario): Promise<SimResult> {
  const clock = new SimClock(Date.parse(s.start));
  const app = createApp({ now: clock.now, env: {}, params: { ...DEFAULT_PARAMS }, notifier: {} });
  const broker = new PaperBroker(clock.now);
  const acct = app.store.createAccount({ name: `sim-${s.name}`, now: clock.now() });
  app.overrides.set(acct.id, broker);
  broker.setPosition(s.symbol, s.shares, s.close);
  broker.setAsset(s.symbol, s.asset ?? {});
  for (const idx of DEFAULT_PARAMS.indexSymbols) {
    broker.setAsset(idx);
    broker.setClose(idx, 500);
  }
  broker.setClose(s.symbol, s.close);
  const first = s.path[0]!;
  broker.setQuote(s.symbol, first.bid, first.ask, { bidSize: first.bidSize });
  for (const idx of DEFAULT_PARAMS.indexSymbols) broker.setQuote(idx, 499.9, 500.1);

  const parsed = parseProtection({ text: s.rule }, { positions: { [s.symbol]: s.shares }, prices: { [s.symbol]: (first.bid + first.ask) / 2 }, jitterSeed: `sim-${s.name}` });
  if (!parsed.ok) throw new Error(`scenario ${s.name}: ${parsed.errors.join('; ')}`);
  const rule = app.store.createRule(acct.id, parsed.draft, clock.now());
  app.store.signMandate(acct.id, rule.id, rule.cardHash, 'sim', clock.now());

  const stepMs = DEFAULT_PARAMS.pollIntervalMs;
  const steps = Math.floor((s.minutes * 60_000) / stepMs);
  for (let i = 0; i <= steps; i++) {
    const minute = (i * stepMs) / 60_000;
    const p = at(s.path, minute)!;
    broker.setQuote(s.symbol, p.bid, p.ask, { bidSize: p.bidSize });
    const ip = s.indexPath ? [...s.indexPath].reverse().find((x) => x.at <= minute) : undefined;
    for (const idx of DEFAULT_PARAMS.indexSymbols) {
      const mid = 500 * (1 + (ip?.movePct ?? 0) / 100);
      broker.setQuote(idx, mid - 0.05, mid + 0.05);
    }
    await app.runner.tick();
    clock.advance(stepMs);
  }

  const orders = app.store.ordersForRule(rule.id);
  const sold = orders.reduce((a, o) => a + o.filledQty, 0);
  const notional = orders.reduce((a, o) => a + o.filledQty * (o.filledAvgPrice ?? 0), 0);
  const fills = app.store.audit({ ruleId: rule.id }).filter((e) => e.kind === 'fill').map((e) => Number(e.data['price']));
  const report = (await app.runner.maybeSendMorningReport(acct.id, true)) ?? '';
  return {
    scenario: s.name,
    expectation: s.expectation,
    soldQty: Math.round(sold * 1e9) / 1e9,
    avgPrice: sold > 0 ? notional / sold : null,
    minFillPrice: fills.length ? Math.min(...fills) : null,
    ruleStatus: app.store.getRule(rule.id)!.status,
    ordersPlaced: orders.length,
    report,
    app,
    broker,
    ruleId: rule.id,
  };
}

// Monday Dec 7, 2026, 1:00 a.m. ET (06:00Z): inside the first 23/5 overnight session.
const NIGHT = '2026-12-07T06:00:00Z';
const RULE = 'Protect my 20 NVDA below $160, never sell under $150';

export const SCENARIOS: Scenario[] = [
  {
    name: 'quiet-night', expectation: 'No sale: price never reaches the soft line.', start: NIGHT, symbol: 'NVDA', shares: 20, rule: RULE, close: 170, minutes: 60,
    path: [{ at: 0, bid: 169.9, ask: 170.1 }, { at: 30, bid: 167.9, ask: 168.1 }],
  },
  {
    name: '2am-wick', expectation: 'No sale: a 3-minute wick below the soft line recovers inside the hold window.', start: NIGHT, symbol: 'NVDA', shares: 20, rule: RULE, close: 170, minutes: 60,
    path: [{ at: 0, bid: 169.9, ask: 170.1 }, { at: 10, bid: 155.9, ask: 156.3 }, { at: 13, bid: 168.9, ask: 169.1 }],
  },
  {
    name: 'confirmed-by-index', expectation: 'Sale after the 5-minute hold: QQQ/SPY are down more than 0.75%.', start: NIGHT, symbol: 'NVDA', shares: 20, rule: RULE, close: 170, minutes: 30,
    path: [{ at: 0, bid: 169.9, ask: 170.1 }, { at: 5, bid: 157.9, ask: 158.1 }],
    indexPath: [{ at: 0, movePct: 0 }, { at: 5, movePct: -1.2 }],
  },
  {
    name: 'stock-specific-drop', expectation: 'Sale only after 15 minutes: no index move, no headline.', start: NIGHT, symbol: 'NVDA', shares: 20, rule: RULE, close: 170, minutes: 30,
    path: [{ at: 0, bid: 169.9, ask: 170.1 }, { at: 5, bid: 157.9, ask: 158.1 }],
  },
  {
    name: 'gap-through-floor', expectation: 'Careful sale: price gaps below the hard floor; a short rule-specific delay, then sells; never below $147.', start: NIGHT, symbol: 'NVDA', shares: 20, rule: RULE, close: 170, minutes: 15,
    path: [{ at: 0, bid: 169.9, ask: 170.1 }, { at: 2, bid: 148.0, ask: 148.4 }],
  },
  {
    name: 'crash-below-floor-minimum', expectation: 'Order rests at $147 and does not fill: the bid stays below the lowest acceptable price.', start: NIGHT, symbol: 'NVDA', shares: 20, rule: RULE, close: 170, minutes: 10,
    path: [{ at: 0, bid: 169.9, ask: 170.1 }, { at: 2, bid: 140.0, ask: 141.0 }],
  },
  {
    name: 'thin-market', expectation: 'Sells in 25% slices when the spread is wider than 1%, pausing between slices so the book refills.', start: NIGHT, symbol: 'NVDA', shares: 20, rule: RULE, close: 170, minutes: 10,
    path: [{ at: 0, bid: 169.9, ask: 170.1 }, { at: 1, bid: 148.0, ask: 151.0, bidSize: 25 }],
  },
  {
    name: 'thin-book-participation-cap', expectation: 'Only 10 shares bid: every slice is at most 20% of them (2 shares), with pauses between slices.', start: NIGHT, symbol: 'NVDA', shares: 20, rule: RULE, close: 170, minutes: 10,
    path: [{ at: 0, bid: 169.9, ask: 170.1 }, { at: 1, bid: 148.0, ask: 148.2, bidSize: 10 }],
  },
  {
    name: 'not-overnight-eligible', expectation: 'No order: the symbol is not overnight-tradable; the report says so.', start: NIGHT, symbol: 'NVDA', shares: 20, rule: RULE, close: 170, minutes: 5,
    path: [{ at: 0, bid: 169.9, ask: 170.1 }, { at: 1, bid: 140.0, ask: 140.4 }],
    asset: { overnightTradable: false },
  },
];

export async function runAll(): Promise<SimResult[]> {
  const out: SimResult[] = [];
  for (const s of SCENARIOS) out.push(await runScenario(s));
  return out;
}
