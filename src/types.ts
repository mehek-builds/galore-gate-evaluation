/** Trading sessions as Night Stop sees them, all in US Eastern time. */
export type Session = 'overnight' | 'pre_market' | 'regular' | 'after_hours' | 'weekend' | 'closed';

/** Sessions a protection rule can be active in. Regular hours are left to the user and their broker. */
export const PROTECTABLE_SESSIONS = ['overnight', 'pre_market', 'after_hours', 'weekend'] as const;
export type ProtectableSession = (typeof PROTECTABLE_SESSIONS)[number] | 'regular';

export type PresetName = 'careful' | 'balanced' | 'loose';

export interface Quote {
  symbol: string;
  bid: number;
  ask: number;
  bidSize: number;
  askSize: number;
  /** Quote timestamp, epoch milliseconds. */
  t: number;
}

export interface Position {
  symbol: string;
  qty: number;
  /** Shares not reserved by open orders. */
  qtyAvailable: number;
  side: 'long' | 'short';
  currentPrice: number | null;
  avgEntryPrice: number | null;
}

export interface AssetInfo {
  symbol: string;
  tradable: boolean;
  fractionable: boolean;
  overnightTradable: boolean;
  overnightHalted: boolean;
  fractionalExtendedHours: boolean;
}

export type OrderStatus = 'open' | 'filled' | 'canceled' | 'rejected' | 'expired' | 'unknown';

export interface BrokerOrder {
  id: string;
  clientOrderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  filledQty: number;
  filledAvgPrice: number | null;
  limitPrice: number | null;
  status: OrderStatus;
  /** Broker's raw status string, kept for the audit log. */
  rawStatus: string;
  submittedAt: number;
}

export interface LimitSellRequest {
  symbol: string;
  qty: number;
  limitPrice: number;
  clientOrderId: string;
  extendedHours: boolean;
}

export interface LimitBuyRequest {
  symbol: string;
  qty: number;
  limitPrice: number;
  clientOrderId: string;
  timeInForce: 'fok';
}

export type RuleStatus = 'pending' | 'active' | 'killed' | 'expired' | 'completed';

export interface Rule {
  id: string;
  accountId: string;
  symbol: string;
  /** Shares protected. null means the whole live position. */
  qty: number | null;
  softLine: number;
  hardFloor: number;
  /** The sell ladder never prices below this. */
  floorMin: number;
  sessions: ProtectableSession[];
  createdAt: number;
  expiresAt: number;
  status: RuleStatus;
  mandateId: string | null;
  preset: PresetName | null;
  sourceText: string | null;
  cardHash: string;
  /** Broker connection the card was signed for, e.g. "alpaca-paper". */
  broker: string;
}

export type SellTrigger = 'hard' | 'soft' | 'user';

export interface RuleState {
  ruleId: string;
  /** Last trusted quote observation, persisted so downtime never counts as a soft hold. */
  lastObservedAt?: number | null;
  /** When the reference price first went below the soft line in the current breach. */
  softBreachSince: number | null;
  selling: SellTrigger | null;
  /** When the current sale started (the trigger time). Drives the hard-floor start delay and the circuit breaker. */
  sellingSince: number | null;
  soldQty: number;
  orderSeq: number;
}
