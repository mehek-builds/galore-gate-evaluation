import type { AssetInfo, BrokerOrder, LimitSellRequest, LimitBuyRequest, Position, Quote, Session } from '../types.js';

export class BrokerError extends Error {
  constructor(message: string, readonly status?: number, readonly body?: string) {
    super(message);
    this.name = 'BrokerError';
  }
}

/** What Night Stop needs from a broker. Alpaca implements it; PaperBroker simulates it. */
export interface Broker {
  readonly name: string;
  readonly mode: 'paper' | 'live' | 'sim';
  getPositions(): Promise<Position[]>;
  getAsset(symbol: string): Promise<AssetInfo>;
  /** Latest quotes, using the feed that covers the given session. */
  getLatestQuotes(symbols: string[], session: Session): Promise<Record<string, Quote>>;
  /** Close of the given regular session date (YYYY-MM-DD, ET) per symbol. */
  getRegularCloses(symbols: string[], date: string): Promise<Record<string, number>>;
  submitLimitSell(req: LimitSellRequest): Promise<BrokerOrder>;
  submitLimitBuy?(req: LimitBuyRequest): Promise<BrokerOrder>;
  getBuyingPower?(): Promise<number>;
  /** Account equity loss since prior close, adjusted for external cash flows. */
  getDailyLoss?(): Promise<number>;
  getConnectionHealth?():Promise<{connected:boolean;expiresAt:number|null;expiryKnown:boolean}>;
  /** null when the broker has no order with that client id. */
  getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null>;
  listOpenOrders(): Promise<BrokerOrder[]>;
  cancelOrder(orderId: string): Promise<void>;
}
