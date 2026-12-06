import { isValidTick } from './price.js';
import { isTradable } from './sessions.js';
import { canonicalJson, sha256 } from './crypto.js';
import { ruleCard } from './store.js';
import type { BrokerOrder, LimitSellRequest, Position, Rule, Session } from './types.js';

export interface GuardContext {
  rule: Rule | undefined;
  /** Mandate record as stored: must exist and match the rule's card. */
  mandate: { id: string; ruleId: string; cardHash: string; cardJson: string } | undefined;
  position: Position | undefined;
  /** Night Stop's open orders on the broker for this rule. */
  openOrdersForRule: BrokerOrder[];
  soldQty: number;
  /** Confirmed remaining acquisition for a Gate child, independent of the signed maximum. */
  acquiredRemaining?: number | undefined;
  session: Session;
  weekendTradingEnabled: boolean;
  platformHalted: boolean;
  now: number;
}

/**
 * Last line of defence before any order leaves Night Stop. Deliberately independent of the
 * engine and ladder: it re-checks every hard rule from stored records and live broker state.
 * Returns the list of violations; an empty list means the order may be sent.
 */
export function checkOrder(order: LimitSellRequest, ctx: GuardContext): string[] {
  const v: string[] = [];
  const { rule, mandate } = ctx;
  if (ctx.platformHalted) v.push('platform kill switch is on');
  if (!rule) return [...v, 'no rule for this order'];
  if (rule.status !== 'active') v.push(`rule is ${rule.status}`);
  if (!rule.mandateId || !mandate) v.push('no signed mandate');
  else {
    if (mandate.id !== rule.mandateId) v.push('mandate does not match rule');
    if (mandate.ruleId !== rule.id) v.push('mandate belongs to another rule');
    if (mandate.cardHash !== rule.cardHash) v.push('mandate was signed for a different rule card');
    if (mandate.cardJson !== canonicalJson(ruleCard(rule)) || sha256(mandate.cardJson) !== mandate.cardHash) v.push('stored rule differs from the exact signed permission card');
  }
  if (ctx.now >= rule.expiresAt) v.push('rule has expired');
  if (order.symbol !== rule.symbol) v.push(`symbol ${order.symbol} is not the protected symbol ${rule.symbol}`);
  if (!order.clientOrderId.startsWith(`ns-${rule.id}-`)) v.push('order id is not linked to this rule');

  if (!isTradable(ctx.session, ctx.weekendTradingEnabled) && !(ctx.session === 'regular' && rule.sessions.includes('regular'))) v.push(`${ctx.session} session is not tradable`);
  else if (!rule.sessions.includes(ctx.session as never)) v.push(`rule is not active in the ${ctx.session} session`);
  if (!order.extendedHours) v.push('extended-hours flag must be set outside regular hours');

  if (!Number.isFinite(order.limitPrice) || !isValidTick(order.limitPrice)) v.push(`invalid limit price ${order.limitPrice}`);
  else if (order.limitPrice < rule.floorMin) v.push(`limit ${order.limitPrice} is below the floor minimum ${rule.floorMin}`);

  if (!(order.qty > 0) || !Number.isFinite(order.qty)) v.push(`invalid quantity ${order.qty}`);
  if(ctx.acquiredRemaining!==undefined&&(!Number.isFinite(ctx.acquiredRemaining)||order.qty>ctx.acquiredRemaining+1e-9))v.push('quantity exceeds confirmed acquired shares');
  const pos = ctx.position;
  if(pos&&(!Number.isFinite(pos.qty)||!Number.isFinite(pos.qtyAvailable)||pos.qtyAvailable<0||pos.qtyAvailable>pos.qty+1e-9))v.push('invalid broker position quantities');
  if (!pos || pos.side !== 'long' || !(pos.qty > 0)) v.push(`no long ${rule.symbol} position`);
  else {
    if (order.qty > pos.qtyAvailable + 1e-9) v.push(`quantity ${order.qty} exceeds available shares ${pos.qtyAvailable}`);
    const cap = rule.qty === null ? pos.qty : rule.qty - ctx.soldQty;
    if (order.qty > cap + 1e-9) v.push(`quantity ${order.qty} exceeds protected shares left (${cap})`);
  }
  if (ctx.openOrdersForRule.some((o) => o.status === 'open')) v.push('rule already has an open order');
  return v;
}
