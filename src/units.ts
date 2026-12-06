declare const centsBrand: unique symbol;
declare const sharesBrand: unique symbol;
declare const symbolBrand: unique symbol;
declare const idBrand: unique symbol;

/** Whole US cents. Not a dollar amount and not a share count. */
export type Cents = bigint & { readonly [centsBrand]: 'Cents' };
/** Whole shares. Not a dollar amount. */
export type Shares = number & { readonly [sharesBrand]: 'Shares' };
/** A ticker the gate has already accepted. */
export type Symbol = string & { readonly [symbolBrand]: 'Symbol' };
/** An account, mandate, or event id the gate has already accepted. */
export type EntityId = string & { readonly [idBrand]: 'EntityId' };

export function cents(value: bigint): Cents {
  return value as Cents;
}

export function shares(value: number): Shares {
  return value as Shares;
}

export function symbol(value: string): Symbol {
  return value as Symbol;
}

export function entityId(value: string): EntityId {
  return value as EntityId;
}
