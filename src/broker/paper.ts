import { isValidTick } from '../price.js';
import { sessionAt } from '../sessions.js';
import type { AssetInfo, BrokerOrder, LimitSellRequest, LimitBuyRequest, Position, Quote, Session } from '../types.js';
import { BrokerError, type Broker } from './types.js';

interface SimOrder extends BrokerOrder {
  extendedHours: boolean;
}

export interface PaperSnapshot {
  seq: number; cash: number; realizedPnl: number;
  positions: [string, { qty: number; avg: number }][];
  quotes: [string, Quote][];
  assets: [string, AssetInfo][];
  closes: [string, number][];
  orders: [string, SimOrder][];
}

/**
 * In-process paper broker. Mirrors the Alpaca rules that matter to Night Stop:
 * limit orders only outside regular hours, extended_hours required, overnight eligibility,
 * tick sizes, qty_available reservation, unique client order ids. A sell limit fills
 * when the bid is at or above the limit, up to the bid size (partial fills), at the bid.
 */
export class PaperBroker implements Broker {
  async getConnectionHealth(){this.maybeFail('getConnectionHealth',null);return {connected:true,expiresAt:null,expiryKnown:true};}
  readonly name = 'paper-sim';
  readonly mode = 'sim' as const;
  readonly positions = new Map<string, { qty: number; avg: number }>();
  readonly quotes = new Map<string, Quote>();
  readonly assets = new Map<string, AssetInfo>();
  readonly closes = new Map<string, number>();
  readonly orders = new Map<string, SimOrder>();
  private seq = 0;
  private failures: { method: string; error: Error }[] = [];
  /** Every call, for tests that assert what Night Stop sent. */
  readonly calls: { method: string; args: unknown }[] = [];
  cash = 100_000;
  realizedPnl = 0;

  constructor(private readonly now: () => number = Date.now) {}

  snapshot(): PaperSnapshot {
    return JSON.parse(JSON.stringify({ seq: this.seq, cash: this.cash, realizedPnl: this.realizedPnl,
      positions: [...this.positions], quotes: [...this.quotes], assets: [...this.assets],
      closes: [...this.closes], orders: [...this.orders] })) as PaperSnapshot;
  }

  restore(snapshot: PaperSnapshot) {
    this.seq = snapshot.seq; this.cash = snapshot.cash; this.realizedPnl = snapshot.realizedPnl;
    for (const key of ['positions', 'quotes', 'assets', 'closes', 'orders'] as const) {
      const target = this[key] as Map<string, unknown>;
      target.clear();
      for (const [id, value] of snapshot[key]) target.set(id, value);
    }
  }

  setPosition(symbol: string, qty: number, avg = 100) {
    if (qty <= 0) this.positions.delete(symbol);
    else this.positions.set(symbol, { qty, avg });
  }

  setAsset(symbol: string, a: Partial<AssetInfo> = {}) {
    this.assets.set(symbol, {
      symbol, tradable: true, fractionable: true, overnightTradable: true, overnightHalted: false, fractionalExtendedHours: false, ...a,
    });
  }

  /** Set the quote and match resting orders against it. */
  setQuote(symbol: string, bid: number, ask: number, opts: { bidSize?: number | undefined; askSize?: number | undefined; t?: number | undefined } = {}) {
    this.quotes.set(symbol, { symbol, bid, ask, bidSize: opts.bidSize ?? 1_000_000, askSize: opts.askSize ?? 1_000_000, t: opts.t ?? this.now() });
    this.match(symbol);
  }

  setClose(symbol: string, close: number) {
    this.closes.set(symbol, close);
  }

  /** Make the next call to `method` throw. */
  failNext(method: string, error: Error = new BrokerError(`simulated ${method} failure`, 503)) {
    this.failures.push({ method, error });
  }

  private maybeFail(method: string, args: unknown) {
    this.calls.push({ method, args });
    const i = this.failures.findIndex((f) => f.method === method);
    if (i >= 0) {
      const [f] = this.failures.splice(i, 1);
      throw f!.error;
    }
  }

  private reserved(symbol: string): number {
    let r = 0;
    for (const o of this.orders.values()) if (o.side === 'sell' && o.symbol === symbol && o.status === 'open') r += o.qty - o.filledQty;
    return r;
  }

  private match(symbol: string) {
    const q = this.quotes.get(symbol);
    if (!q) return;
    let bidLeft = q.bidSize;
    for (const o of this.orders.values()) {
      if (o.side !== 'sell' || o.symbol !== symbol || o.status !== 'open' || o.limitPrice === null) continue;
      if (q.bid < o.limitPrice || bidLeft <= 0) continue;
      const pos = this.positions.get(symbol);
      const fill = Math.min(o.qty - o.filledQty, bidLeft, pos?.qty ?? 0);
      if (fill <= 0) continue;
      const prevNotional = (o.filledAvgPrice ?? 0) * o.filledQty;
      o.filledQty = Math.round((o.filledQty + fill) * 1e9) / 1e9;
      o.filledAvgPrice = (prevNotional + fill * q.bid) / o.filledQty;
      this.realizedPnl += (q.bid-pos!.avg)*fill;
      this.cash += fill*q.bid;
      bidLeft -= fill;
      this.setPosition(symbol, Math.round(((pos?.qty ?? 0) - fill) * 1e9) / 1e9, pos?.avg);
      if (o.filledQty >= o.qty - 1e-9) {
        o.status = 'filled';
        o.rawStatus = 'filled';
      } else o.rawStatus = 'partially_filled';
    }
  }

  async getPositions(): Promise<Position[]> {
    this.maybeFail('getPositions', null);
    return [...this.positions.entries()].map(([symbol, p]) => ({
      symbol,
      qty: p.qty,
      qtyAvailable: Math.max(0, Math.round((p.qty - this.reserved(symbol)) * 1e9) / 1e9),
      side: 'long' as const,
      currentPrice: this.quotes.get(symbol)?.bid ?? null,
      avgEntryPrice: p.avg,
    }));
  }

  async getAsset(symbol: string): Promise<AssetInfo> {
    this.maybeFail('getAsset', symbol);
    const a = this.assets.get(symbol);
    if (!a) throw new BrokerError(`asset not found: ${symbol}`, 404);
    return a;
  }

  async getLatestQuotes(symbols: string[], _session: Session): Promise<Record<string, Quote>> {
    this.maybeFail('getLatestQuotes', symbols);
    const out: Record<string, Quote> = {};
    for (const s of symbols) {
      const q = this.quotes.get(s);
      if (q) out[s] = { ...q };
    }
    return out;
  }

  async getRegularCloses(symbols: string[], _date: string): Promise<Record<string, number>> {
    this.maybeFail('getRegularCloses', symbols);
    const out: Record<string, number> = {};
    for (const s of symbols) {
      const c = this.closes.get(s);
      if (c) out[s] = c;
    }
    return out;
  }

  async submitLimitSell(req: LimitSellRequest): Promise<BrokerOrder> {
    this.maybeFail('submitLimitSell', req);
    const session = sessionAt(this.now());
    if ([...this.orders.values()].some((o) => o.clientOrderId === req.clientOrderId)) {
      throw new BrokerError('client_order_id must be unique', 422);
    }
    if (!isValidTick(req.limitPrice)) throw new BrokerError(`sub-penny increment does not fulfill minimum pricing criteria`, 422);
    if (session !== 'regular' && !req.extendedHours) throw new BrokerError('extended_hours required outside regular hours', 422);
    if (session === 'weekend' || session === 'closed') throw new BrokerError(`market is closed (${session})`, 422);
    const asset = this.assets.get(req.symbol);
    if (!asset || !asset.tradable) throw new BrokerError(`asset ${req.symbol} is not tradable`, 422);
    if (session === 'overnight' && (!asset.overnightTradable || asset.overnightHalted)) {
      throw new BrokerError(`asset ${req.symbol} is not tradable overnight`, 422);
    }
    if (!Number.isInteger(req.qty) && session !== 'regular' && !asset.fractionalExtendedHours) {
      throw new BrokerError('fractional orders are not allowed in extended hours for this asset', 422);
    }
    const pos = this.positions.get(req.symbol);
    const available = (pos?.qty ?? 0) - this.reserved(req.symbol);
    if (req.qty > available + 1e-9) throw new BrokerError(`insufficient qty available for order (requested: ${req.qty}, available: ${available})`, 403);
    const o: SimOrder = {
      id: `sim-${++this.seq}`,
      clientOrderId: req.clientOrderId,
      symbol: req.symbol,
      side: 'sell',
      qty: req.qty,
      filledQty: 0,
      filledAvgPrice: null,
      limitPrice: req.limitPrice,
      status: 'open',
      rawStatus: 'new',
      submittedAt: this.now(),
      extendedHours: req.extendedHours,
    };
    this.orders.set(o.id, o);
    this.match(req.symbol);
    return { ...o };
  }

  async getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null> {
    this.maybeFail('getOrderByClientId', clientOrderId);
    for (const o of this.orders.values()) if (o.clientOrderId === clientOrderId) return { ...o };
    return null;
  }

  async getBuyingPower(): Promise<number> {
    this.maybeFail('getBuyingPower', null);
    return this.cash;
  }
  async getDailyLoss(): Promise<number> {
    this.maybeFail('getDailyLoss',null);
    let pnl=this.realizedPnl;
    for(const [symbol,p] of this.positions){const q=this.quotes.get(symbol);if(!q)throw new BrokerError('position mark unavailable');pnl+=(q.bid-p.avg)*p.qty;}
    return Math.max(0,-pnl);
  }

  async submitLimitBuy(req: LimitBuyRequest): Promise<BrokerOrder> {
    this.maybeFail('submitLimitBuy', req);
    if (sessionAt(this.now()) !== 'regular') throw new BrokerError('FOK entry requires regular session', 422);
    if (!Number.isSafeInteger(req.qty) || req.qty <= 0 || !isValidTick(req.limitPrice)) throw new BrokerError('invalid entry quantity or price', 422);
    if ([...this.orders.values()].some(o => o.clientOrderId === req.clientOrderId)) throw new BrokerError('duplicate client id', 422);
    const asset = this.assets.get(req.symbol), quote = this.quotes.get(req.symbol);
    if (!asset?.tradable || !quote) throw new BrokerError('asset or quote unavailable', 422);
    const fill = quote.ask > 0 && quote.ask <= req.limitPrice && quote.askSize >= req.qty && this.cash >= req.qty * req.limitPrice;
    const order: SimOrder = { id: `sim-${++this.seq}`, clientOrderId: req.clientOrderId, symbol: req.symbol, side: 'buy', qty: req.qty,
      filledQty: fill ? req.qty : 0, filledAvgPrice: fill ? quote.ask : null, limitPrice: req.limitPrice,
      status: fill ? 'filled' : 'canceled', rawStatus: fill ? 'filled' : 'canceled', submittedAt: this.now(), extendedHours: false };
    this.orders.set(order.id, order);
    if (fill) {
      const old = this.positions.get(req.symbol);
      this.setPosition(req.symbol, (old?.qty ?? 0) + req.qty, ((old?.avg ?? 0) * (old?.qty ?? 0) + quote.ask * req.qty) / ((old?.qty ?? 0) + req.qty));
      this.cash -= quote.ask * req.qty;
    }
    return { ...order };
  }

  async listOpenOrders(): Promise<BrokerOrder[]> {
    this.maybeFail('listOpenOrders', null);
    return [...this.orders.values()].filter((o) => o.status === 'open').map((o) => ({ ...o }));
  }

  async cancelOrder(orderId: string): Promise<void> {
    this.maybeFail('cancelOrder', orderId);
    const o = this.orders.get(orderId);
    if (o && o.status === 'open') {
      o.status = 'canceled';
      o.rawStatus = 'canceled';
    }
  }
}
