import { createHash } from 'node:crypto';
import { DEFAULT_PARAMS, PRESETS, type EngineParams } from './config.js';
import { roundDownToTick, roundUpToTick } from './price.js';
import { PROTECTABLE_SESSIONS, type PresetName, type ProtectableSession } from './types.js';

/** Structured protection input. Every field is optional; text fills the gaps. */
export interface ProtectionInput {
  text?: string | undefined;
  symbol?: string | undefined;
  qty?: number | 'all' | undefined;
  softLine?: number | undefined;
  hardFloor?: number | undefined;
  floorMin?: number | undefined;
  preset?: PresetName | undefined;
  sessions?: ProtectableSession[] | undefined;
  expiresInDays?: number | undefined;
}

export interface ParseContext {
  /** Long positions the user holds: symbol -> shares. */
  positions: Record<string, number>;
  /** Current reference price per symbol, needed for presets and percent rules. */
  prices: Record<string, number>;
  params?: EngineParams;
  /** Random source for trigger jitter (R7a). Defaults to Math.random; tests pass a fixed one. */
  rng?: () => number;
  /**
   * Per-account secret-ish seed (e.g. the account id). When set, jitter is derived from it and the
   * requested levels, so a preview and the created card show the same cents, while two accounts
   * asking for the same round level still land on different prices.
   */
  jitterSeed?: string;
}

function tickOf(price: number): number {
  return price >= 1 ? 0.01 : 0.0001;
}

function fixTick(price: number): number {
  return Number(price.toFixed(price >= 1 ? 2 : 4));
}

/** A level is "round" when its last tick digit is 0 or 5 (e.g. $150.00, $149.95). */
function isRound(price: number): boolean {
  return Math.round(price / tickOf(price)) % 5 === 0;
}

/**
 * Trigger jitter (R7a): moves the soft line and hard floor down by the same random number of ticks
 * (at least one, at most about maxPct of each level), then a further tick off any round number, so many
 * users' stops do not sit on one price. Down only, so a protection never fires earlier than the user asked,
 * and the gap between the two levels never narrows. Fixed at creation: the card shows the jittered levels
 * and that is what the user signs.
 */
export function jitterLevels(soft: number, floor: number, rng: () => number, maxPct: number): { soft: number; floor: number } {
  if (!(maxPct > 0) || !(soft > 0) || !(floor > 0)) return { soft, floor };
  const ticksFor = (level: number) => Math.floor((level * maxPct) / 100 / tickOf(level) + 1e-9);
  // Leave room for up to three corrective ticks below (round-number steps and gap repair) inside the cap.
  const room = Math.min(ticksFor(soft), ticksFor(floor)) - 3;
  const k = room >= 1 ? 1 + Math.min(room - 1, Math.floor(rng() * room)) : 1;
  const down = (level: number, n: number) => fixTick(level - n * tickOf(level));
  let js = down(soft, k);
  if (isRound(js)) js = down(js, 1);
  let jf = down(floor, k);
  if (isRound(jf)) jf = down(jf, 1);
  for (let i = 0; i < 3 && (js - jf < soft - floor - 1e-9 || isRound(jf)); i++) jf = down(jf, 1);
  return { soft: js, floor: jf };
}

export interface RuleDraft {
  symbol: string;
  qty: number | null;
  softLine: number;
  hardFloor: number;
  floorMin: number;
  sessions: ProtectableSession[];
  expiresInDays: number;
  preset: PresetName | null;
  sourceText: string | null;
}

export type ParseResult = { ok: true; draft: RuleDraft; warnings: string[] } | { ok: false; errors: string[] };

function num(s: string | undefined): number | undefined {
  if (s === undefined) return undefined;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : undefined;
}

/** A price or percent phrase: "$160", "160", "8%". */
interface Level {
  value: number;
  isPct: boolean;
}

function findLevel(text: string, patterns: RegExp[]): { level: Level; match: string } | undefined {
  for (const p of patterns) {
    const m = p.exec(text);
    if (m) {
      const pctGroup = m.groups?.['pct'];
      const priceGroup = m.groups?.['price'];
      if (pctGroup !== undefined) {
        const v = num(pctGroup);
        if (v !== undefined) return { level: { value: v, isPct: true }, match: m[0] };
      }
      if (priceGroup !== undefined) {
        const v = num(priceGroup);
        if (v !== undefined) return { level: { value: v, isPct: false }, match: m[0] };
      }
    }
  }
  return undefined;
}

const P = String.raw`(?:(?<pct>\d+(?:\.\d+)?)\s*(?:%|percent\b|pct\b)|\$?\s*(?<price>\d+(?:,\d{3})*(?:\.\d+)?)(?!\d|\.\d|,\d{3}|\s*(?:%|percent\b|pct\b)))`;

const EXPLICIT_HARD_PATTERNS = [
  new RegExp(String.raw`hard\s+floor\s*(?:of|at|is|=|:)?\s*${P}`, 'i'),
  new RegExp(String.raw`(?<!soft\s)floor\s*(?:of|at|is|=|:)?\s*${P}`, 'i'),
  new RegExp(String.raw`(?:always|definitely)\s+(?:get\s+(?:me\s+)?out|sell)\s+(?:under|below)\s+${P}`, 'i'),
];

const NEVER_PATTERNS = [
  new RegExp(String.raw`never\s+(?:sell|let\s+it\s+(?:go|fall|drop))\s+(?:under|below|lower\s+than|beneath)\s+${P}`, 'i'),
  new RegExp(String.raw`never\s+(?:under|below)\s+${P}`, 'i'),
];

const FLOOR_MIN_PATTERNS = [
  new RegExp(String.raw`(?:lowest(?:\s+acceptable)?(?:\s+price)?|floor\s+min(?:imum)?(?:\s+price)?|no\s+lower\s+than|minimum\s+(?:sale\s+)?price)\s*(?:of|at|is|=|:)?\s*${P}`, 'i'),
];

const SOFT_PATTERNS = [
  new RegExp(String.raw`soft\s+line\s*(?:of|at|is|=|:)?\s*${P}`, 'i'),
  new RegExp(String.raw`(?:drops?|falls?|goes|trades?|breaks?)\s+(?:below|under|beneath)\s+${P}`, 'i'),
  new RegExp(String.raw`(?:below|under|beneath)\s+${P}`, 'i'),
  new RegExp(String.raw`(?:if\s+it\s+)?(?:drops?|falls?|is\s+down)\s+${P}`, 'i'),
];

const NOT_TICKERS = new Set([
  'I', 'A', 'MY', 'ME', 'IT', 'IF', 'OF', 'AT', 'ON', 'IN', 'TO', 'BE', 'OR', 'AND', 'THE', 'ET', 'AM', 'PM', 'USD',
  'ALL', 'FOR', 'DAYS', 'DAY', 'SELL', 'BUY', 'NOT', 'NO', 'SO', 'UP', 'AN', 'AS', 'BY', 'DO', 'GO', 'IS', 'US',
]);

function findSymbol(text: string, ctx: ParseContext): { symbol?: string; error?: string } {
  const held = Object.keys(ctx.positions).map((s) => s.toUpperCase());
  const tokens = (text.match(/(?<![A-Za-z.$])[A-Za-z]{1,5}(?:\.[A-Za-z])?(?![A-Za-z])/g) ?? []).filter((t) => t.length > 2 || t === t.toUpperCase());
  const heldMatches = [...new Set(tokens.map((t) => t.toUpperCase()).filter((t) => held.includes(t)))];
  const heldOnly = heldMatches[0];
  if (heldMatches.length === 1 && heldOnly !== undefined) return { symbol: heldOnly };
  if (heldMatches.length > 1) {
    return { error: `The text names more than one held symbol (${heldMatches.join(', ')}). Protect one position per rule.` };
  }
  const upper = [...new Set((text.match(/\b[A-Z]{1,5}(?:\.[A-Z])?\b/g) ?? []).filter((t) => !NOT_TICKERS.has(t)))];
  const upperOnly = upper[0];
  if (upper.length === 1 && upperOnly !== undefined) return { symbol: upperOnly };
  if (upper.length > 1) return { error: `Could not tell which symbol to protect (${upper.join(', ')}).` };
  return { error: 'No symbol found. Name the stock, for example "protect my 20 NVDA below $160, never sell under $150".' };
}

function findQty(text: string, symbol: string, held: number): number | 'all' | 'ambiguous' | undefined {
  const sym = symbol.replace('.', '\\.');
  if(new RegExp(String.raw`\ball\s+(?:of\s+)?(?:my\s+)?(?:the\s+)?${sym}\b`,'i').test(text))return 'all';
  const pct = new RegExp(String.raw`(\d+(?:\.\d+)?)\s*(?:%|percent)\s+of\s+(?:my\s+)?(?:the\s+)?${sym}\b`, 'i').exec(text);
  if (pct) return Math.floor(((held * Number(pct[1])) / 100) * 1e9) / 1e9;
  if (new RegExp(String.raw`\bhalf\s+(?:of\s+)?(?:my\s+)?(?:the\s+)?${sym}\b`, 'i').test(text)) return Math.floor((held / 2) * 1e9) / 1e9;
  const of = new RegExp(String.raw`(?<![$\d.,])(\d+(?:,\d{3})*(?:\.\d+)?)\s+(?:shares?\s+)?of\s+(?:my\s+)?(?:the\s+)?${sym}\b`, 'i').exec(text);
  if (of) return num(of[1]);
  const m =
    new RegExp(String.raw`(?<![$\d.,])(\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:shares?\s+(?:of\s+)?)?(?:my\s+)?${sym}\b`, 'i').exec(text) ??
    new RegExp(String.raw`${sym}\s*[x×]\s*(\d+(?:,\d{3})*(?:\.\d+)?)`, 'i').exec(text);
  if (m) return num(m[1]);
  if (/\b(?:half|quarter|third)\b|\d+\s*(?:%|percent)\s+of\b|\b\d+(?:\.\d+)?\s+of\s+(?:my|the)\b/i.test(text)) return 'ambiguous';
  return undefined;
}

function findPreset(text: string): PresetName | undefined {
  const m = /\b(careful|balanced|loose)\b/i.exec(text);
  return m ? (m[1]!.toLowerCase() as PresetName) : undefined;
}

function findSessions(text: string): ProtectableSession[] | undefined {
  const t = text.toLowerCase();
  if (/overnight\s+only|only\s+overnight/.test(t)) return ['overnight'];
  const picked = new Set<ProtectableSession>();
  if (/overnight/.test(t)) picked.add('overnight');
  if (/pre-?\s?market/.test(t)) picked.add('pre_market');
  if (/after-?\s?hours/.test(t)) picked.add('after_hours');
  if (/weekends?/.test(t)) picked.add('weekend');
  if (/no\s+weekends?|not\s+(?:on\s+)?weekends?|except\s+weekends?/.test(t)) {
    const base = picked.size > 1 ? picked : new Set<ProtectableSession>(['overnight', 'pre_market', 'after_hours']);
    base.delete('weekend');
    return [...base];
  }
  return picked.size >= 2 ? [...picked] : undefined;
}

function findExpiry(text: string): number | undefined {
  const m = /(?:for|expires?\s+in|expiring\s+in|lasts?)\s+(\d+|an?|one)\s*(days?|weeks?|months?|years?)\b/i.exec(text);
  if (!m) return undefined;
  const n = /^\d+$/.test(m[1]!) ? Number(m[1]) : 1;
  if (/year/i.test(m[2]!)) return n * 365;
  if (/month/i.test(m[2]!)) return n * 30;
  return /week/i.test(m[2]!) ? n * 7 : n;
}

function resolveLevel(level: Level, price: number | undefined, label: string, errors: string[]): number | undefined {
  if (!level.isPct) return level.value;
  if (price === undefined) {
    errors.push(`A percent ${label} needs a current price, and none is available.`);
    return undefined;
  }
  if (level.value <= 0 || level.value >= 100) {
    errors.push(`The ${label} percent must be between 0 and 100.`);
    return undefined;
  }
  return price * (1 - level.value / 100);
}

/**
 * Turns plain English and/or structured fields into a rule draft and validates it.
 * Structured fields fill gaps but cannot override explicit text. Missing hard floors ask.
 */
export function parseProtection(input: ProtectionInput, ctx: ParseContext): ParseResult {
  const params = ctx.params ?? DEFAULT_PARAMS;
  const errors: string[] = [];
  const warnings: string[] = [];
  const text = (input.text ?? '').trim();
  if (text.length > 1000) return { ok: false, errors: ['Rule text is too long (1000 characters max).'] };
  // This is a protection compiler, not an arbitrary trading-command interpreter.
  // Never silently discard an unimplemented restriction or a second operation.
  if (text && (/\b(?:buy|withdraw\w*|transfer\w*|sweep|ignore|override)\b/i.test(text) ||
    /\b(?:do\s+not|don['’]t|never)\s+(?:protect|trade|sell\s+automatically)\b/i.test(text) ||
    /\b(?:no|not|except)\s+(?:overnight|pre[- ]?market|after[- ]?hours)\b/i.test(text))) {
    return { ok: false, errors: ['This request contains a prohibited operation or unsupported restriction. Review one explicit protection rule.'] };
  }
  if (text) {
    let residual = text;
    for (const pattern of [...FLOOR_MIN_PATTERNS, ...EXPLICIT_HARD_PATTERNS, ...NEVER_PATTERNS, ...SOFT_PATTERNS]) {
      for (let n = 0; n < 8 && pattern.test(residual); n++) residual = residual.replace(pattern, ' ');
    }
    residual = residual.replace(/\b(?:overnight\s+only|only\s+overnight|pre[- ]?market|after[- ]?hours|overnight|(?:no|not\s+on|except)\s+weekends?|weekends?)\b/gi, ' ')
      .replace(/\b(?:for|expires?\s+in|expiring\s+in|lasts?)\s+(?:\d+|an?|one)\s*(?:days?|weeks?|months?|years?)\b/gi, ' ')
      .replace(/\b(?:protect|my|me|the|all|of|shares?|half|quarter|third|careful|balanced|loose|and|if|it|to)\b/gi, ' ')
      .replace(/\d+(?:,\d{3})*(?:\.\d+)?\s*(?:%|percent|pct)?/gi, ' ')
      .replace(/[^a-zA-Z]+/g, ' ').trim();
    // Lowercase symbols also work. Do not treat ticker-like constraint words
    // as symbols unless they are actually present in the position context.
    for (const held of Object.keys(ctx.positions)) residual = residual.replace(new RegExp(`\\b${held.replace('.', '\\.')}\\b`, 'gi'), ' ').trim();
    const namedSymbol = findSymbol(text, ctx).symbol;
    if (namedSymbol) residual = residual.replace(new RegExp(`\\b${namedSymbol.replace('.', '\\.')}\\b`, 'gi'), ' ').trim();
    if (residual) return { ok: false, errors: [`Unsupported wording (${residual}). Use explicit protection fields or clarify the constraint.`] };
  }


  let symbol = input.symbol?.trim().toUpperCase();
  if (!symbol) {
    if (!text) return { ok: false, errors: ['Give a symbol or a sentence describing the protection.'] };
    const s = findSymbol(text, ctx);
    if (s.error) return { ok: false, errors: [s.error] };
    symbol = s.symbol!;
  }
  if (!/^[A-Z]{1,5}(\.[A-Z])?$/.test(symbol)) return { ok: false, errors: [`"${symbol}" is not a valid US stock symbol.`] };
  if (input.symbol && text) {
    const named = findSymbol(text, ctx);
    if(named.error&&!named.error.startsWith('No symbol found.'))return {ok:false,errors:[named.error]};
    if (named.symbol && named.symbol !== symbol) {
      return { ok: false, errors: [`The text is about ${named.symbol} but the symbol field says ${symbol}. Send one or the other.`] };
    }
  }

  const heldQty = Object.entries(ctx.positions).find(([s]) => s.toUpperCase() === symbol)?.[1];
  if (heldQty === undefined || heldQty <= 0) {
    return { ok: false, errors: [`You do not hold a long position in ${symbol}. Night Stop only protects shares you own.`] };
  }
  const price = ctx.prices[symbol];
  if(text){
    const conflicts:string[]=[];
    let explicit=text;
    const f=findLevel(explicit,FLOOR_MIN_PATTERNS);if(f)explicit=explicit.replace(f.match,' ');
    const h=findLevel(explicit,EXPLICIT_HARD_PATTERNS);if(h)explicit=explicit.replace(h.match,' ');
    const n=findLevel(explicit,NEVER_PATTERNS);if(n)explicit=explicit.replace(n.match,' ');
    const soft=findLevel(explicit,SOFT_PATTERNS),preset=findPreset(text),levelErrors:string[]=[];
    const value=(v:ReturnType<typeof findLevel>)=>v?resolveLevel(v.level,price,'explicit text level',levelErrors):undefined;
    const softValue=value(soft)??(preset&&price!==undefined?price*(1-PRESETS[preset].softPct/100):undefined);
    const hardValue=value(h??n)??(preset&&price!==undefined?price*(1-PRESETS[preset].floorPct/100):undefined);
    const floorValue=value(f??(h?n:undefined));
    const differs=(a:number|undefined,b:number|undefined)=>a!==undefined&&b!==undefined&&Math.abs(a-b)>1e-8;
    if(differs(input.softLine,softValue))conflicts.push('soft line');
    if(differs(input.hardFloor,hardValue))conflicts.push('hard floor');
    if(differs(input.floorMin,floorValue))conflicts.push('lowest acceptable price');
    const q=findQty(text,symbol,heldQty);
    if(input.qty!==undefined&&q!==undefined&&q!=='ambiguous'&&(input.qty==='all'?heldQty:input.qty)!==(q==='all'?heldQty:q))conflicts.push('quantity');
    if(input.preset&&preset&&input.preset!==preset)conflicts.push('preset');
    const sessions=findSessions(text),expiry=findExpiry(text);
    if(input.sessions&&sessions&&[...input.sessions].sort().join()!==[...sessions].sort().join())conflicts.push('sessions');
    if(input.expiresInDays!==undefined&&expiry!==undefined&&input.expiresInDays!==expiry)conflicts.push('expiry');
    if(levelErrors.length)return {ok:false,errors:levelErrors};
    if(conflicts.length)return {ok:false,errors:[`Text and structured fields conflict on ${conflicts.join(', ')}. Confirm one exact instruction.`]};
  }

  // Quantity
  const parsedQty = input.qty ?? (text ? findQty(text, symbol, heldQty) : undefined);
  if (parsedQty === 'ambiguous') {
    return { ok: false, errors: ['Could not tell how many shares to protect. Say a number ("20 NVDA"), a percent ("25% of my NVDA"), or "all".'] };
  }
  let qty: number | 'all' = parsedQty ?? 'all';
  if (qty !== 'all') {
    if (!Number.isFinite(qty) || qty <= 0) errors.push('Share quantity must be a positive number.');
    else if (qty > heldQty) errors.push(`You hold ${heldQty} ${symbol}; you asked to protect ${qty}.`);
  }

  // Preset and levels
  const preset = input.preset ?? (text ? findPreset(text) : undefined);
  let workText = text;
  let hard: number | undefined = input.hardFloor;
  let floorMin: number | undefined = input.floorMin;
  let soft: number | undefined = input.softLine;

  if (floorMin === undefined && workText) {
    const f = findLevel(workText, FLOOR_MIN_PATTERNS);
    if (f) {
      floorMin = resolveLevel(f.level, price, 'floor minimum', errors);
      workText = workText.replace(f.match, ' ');
    }
  }
  if (hard === undefined && workText) {
    const e = findLevel(workText, EXPLICIT_HARD_PATTERNS);
    if (e) workText = workText.replace(e.match, ' ');
    const n = findLevel(workText, NEVER_PATTERNS);
    if (n) workText = workText.replace(n.match, ' ');
    if (findLevel(workText, EXPLICIT_HARD_PATTERNS) || findLevel(workText, NEVER_PATTERNS)) {
      return { ok: false, errors: ['The text gives more than one hard floor. Say one hard floor and, optionally, a lowest acceptable price.'] };
    }
    if (e && n) {
      // "hard floor $150, never sell under $145": the floor triggers, "never under" is the lowest acceptable price.
      hard = resolveLevel(e.level, price, 'hard floor', errors);
      if (floorMin === undefined) floorMin = resolveLevel(n.level, price, 'lowest acceptable price', errors);
      else return { ok: false, errors: ['The text gives a hard floor, a "never sell under" price and a lowest acceptable price. Give at most two of these.'] };
    } else if (e || n) {
      hard = resolveLevel((e ?? n)!.level, price, 'hard floor', errors);
    }
  } else if (workText) {
    for (const pats of [EXPLICIT_HARD_PATTERNS, NEVER_PATTERNS]) {
      const m = findLevel(workText, pats);
      if (m) workText = workText.replace(m.match, ' ');
    }
  }
  if (soft === undefined && workText) {
    const s = findLevel(workText, SOFT_PATTERNS);
    if (s) soft = resolveLevel(s.level, price, 'soft line', errors);
  }
  if (preset && (soft === undefined || hard === undefined)) {
    if (price === undefined) errors.push(`The ${preset} preset needs a current ${symbol} price, and none is available.`);
    else {
      const p = PRESETS[preset];
      soft ??= price * (1 - p.softPct / 100);
      hard ??= price * (1 - p.floorPct / 100);
    }
  }
  if (soft === undefined && hard === undefined && errors.length === 0) {
    errors.push('Say where to protect: a soft line and a hard floor (for example "below $160, never sell under $150") or a preset (careful, balanced, loose).');
  } else if (hard === undefined && errors.length === 0) {
    errors.push('Add a hard floor, the price where Night Stop always gets you out (for example "never sell under $150"), or pick a preset.');
  } else if (soft === undefined && errors.length === 0) {
    errors.push('Add a soft line, the price where Night Stop sells only if the drop is confirmed (for example "below $160"), or pick a preset.');
  }
  if (errors.length) return { ok: false, errors };

  const askedSoft = roundDownToTick(soft!);
  const askedFloor = roundDownToTick(hard!);
  // The confirmed soft line must act first; the unconditional floor is a last resort.
  const gapBase = price ?? askedSoft;
  if (askedFloor > 0 && askedFloor < askedSoft && ((askedSoft - askedFloor) / gapBase) * 100 < params.floorGapPct - 1e-9) {
    const maxFloor = roundDownToTick(askedSoft - (gapBase * params.floorGapPct) / 100);
    return {
      ok: false,
      errors: [`The hard floor ($${askedFloor}) must be at least ${params.floorGapPct} percentage points below the soft line ($${askedSoft}), so a confirmed drop is handled before the floor sells without waiting. Use a hard floor of $${maxFloor} or lower.`],
    };
  }
  let draws = 0;
  const seeded = () => createHash('sha256').update(`${ctx.jitterSeed}:${symbol}:${askedSoft}:${askedFloor}:${draws++}`).digest().readUInt32BE(0) / 2 ** 32;
  const rng = ctx.rng ?? (ctx.jitterSeed ? seeded : Math.random);
  const jittered = askedFloor < askedSoft ? jitterLevels(askedSoft, askedFloor, rng, params.triggerJitterMaxPct) : { soft: askedSoft, floor: askedFloor };
  const softLine = jittered.soft;
  let hardFloor = jittered.floor;
  // An explicit lowest price is the user's own number: the jittered floor never goes under it.
  if (floorMin !== undefined && askedFloor >= roundUpToTick(floorMin) && hardFloor < roundUpToTick(floorMin)) hardFloor = roundUpToTick(floorMin);
  // Floor minimum comes from the user's own floor (not the jittered one) and rounds UP,
  // so the ladder can never price below the number the user gave.
  const fm = roundUpToTick(floorMin ?? askedFloor * (1 - params.floorMinBelowFloorPct / 100));
  if (softLine !== askedSoft || hardFloor !== askedFloor) {
    warnings.push(`Levels are set a few cents below round numbers on purpose (soft line $${askedSoft} to $${softLine}, hard floor $${askedFloor} to $${hardFloor}), so protections do not cluster on one price. Never earlier than you asked.`);
  }

  if (!(softLine > 0 && hardFloor > 0 && fm > 0)) errors.push('Prices must be above zero.');
  if (hardFloor >= softLine) errors.push(`The hard floor ($${hardFloor}) must be below the soft line ($${softLine}).`);
  if (fm > hardFloor) errors.push(`The lowest acceptable price ($${fm}) cannot be above the hard floor ($${hardFloor}).`);
  if (price !== undefined) {
    if (softLine >= price) errors.push(`The soft line ($${softLine}) is at or above the current ${symbol} price ($${price}); it would sell at once.`);
    if (hardFloor < price * 0.2) errors.push(`The hard floor ($${hardFloor}) is more than 80% below the current ${symbol} price ($${price}). Check the number.`);
  } else {
    warnings.push(`No current ${symbol} price was available to sanity-check the levels.`);
  }

  // Sessions and expiry
  const sessions = input.sessions ?? (text ? findSessions(text) : undefined) ?? [...PROTECTABLE_SESSIONS];
  if (sessions.length === 0) errors.push('Pick at least one session.');
  for (const s of sessions) if (!PROTECTABLE_SESSIONS.some(v => v === s)) errors.push(`Unknown session "${s}".`);
  const expiresInDays = input.expiresInDays ?? (text ? findExpiry(text) : undefined) ?? params.ruleExpiryDays;
  if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > params.maxRuleExpiryDays) {
    errors.push(`Expiry must be a whole number of days from 1 to ${params.maxRuleExpiryDays}.`);
  }
  if (errors.length) return { ok: false, errors };

  return {
    ok: true,
    warnings,
    draft: {
      symbol,
      qty: qty === 'all' ? null : (qty as number),
      softLine,
      hardFloor,
      floorMin: fm,
      sessions: [...new Set(sessions)],
      expiresInDays,
      preset: preset ?? null,
      sourceText: text || null,
    },
  };
}
