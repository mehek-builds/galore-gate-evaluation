import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Broker } from '../broker/types.js';
import { PRESETS, type EngineParams } from '../config.js';
import { referencePrice } from '../engine.js';
import { parseProtection, type ProtectionInput } from '../parser.js';
import { formatPrice } from '../price.js';
import { buildMorningReport } from '../report.js';
import type { Runner } from '../runner.js';
import { isTradable, sessionAt } from '../sessions.js';
import { brokerLabel, ruleCard, type Store } from '../store.js';
import { PROTECTABLE_SESSIONS, type Rule } from '../types.js';
import { gateMandateSchema, gateIntentSchema, type OrderGate } from '../gate.js';
import { previewEntryPrompt } from '../prompt.js';
import {reviewAnswersSchema,type OrderReviews} from '../review.js';
import {automationSchema,type OrderAutomations} from '../automation.js';
import {copySchema,type CopyReconciler} from '../copies.js';
import {draftKindSchema,discardDraft} from '../draft-quota.js';

export interface McpContext {
  /** Optional packaged surface. Disabled tools cannot be listed or called. */
  allowedTools?: readonly string[] | undefined;
  serverInfo?: { name: string; version: string } | undefined;
  gate?: OrderGate;
  reviews?: OrderReviews;
  automations?: OrderAutomations;
  copies?:CopyReconciler;
  store: Store;
  runner: Runner;
  accountId: string;
  /** Who is acting, recorded on mandates (API key id or "local"). */
  actor: string;
  /**
   * 'member' means a person confirmed in a signed-in host page (e.g. the Galore dashboard).
   * 'agent' is any AI or API key: its sign_mandate only prepares the protection unless the member turned on AI confirmation.
   */
  actorKind?: 'member' | 'agent' | undefined;
  /** Where the member confirms a prepared protection (e.g. https://app.trygalore.com/#night-stop). */
  confirmUrl?: string | undefined;
  brokerFor: (accountId: string) => Broker | undefined;
  params: EngineParams;
  now?: (() => number) | undefined;
  /** Builds an Alpaca OAuth link for this account, when the hosted OAuth app is configured. */
  oauthLink?: ((accountId: string, mode: 'paper' | 'live', keyId: string) => string | undefined) | undefined;
  /** Shown by connect_alpaca when a host platform (e.g. Galore) owns the connection screen. */
  connectHint?: string | undefined;
}

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> };

function ok(text: string, data?: Record<string, unknown>): ToolResult {
  return { content: [{ type: 'text', text: data ? `${text}\n\n${JSON.stringify(data, null, 2)}` : text }], ...(data ? { structuredContent: data } : {}) };
}

function fail(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

const SYMBOL = z.string().regex(/^[A-Za-z]{1,5}(\.[A-Za-z])?$/, 'US stock symbol, e.g. NVDA');
const PRICE = z.number().positive().max(1_000_000);

const protectionShape = {
  text: z.string().max(1000).optional().describe('Plain English, e.g. "Protect my 20 NVDA below $160, never sell under $150".'),
  symbol: SYMBOL.optional(),
  qty: z.union([z.number().positive(), z.literal('all')]).optional().describe('Shares to protect, or "all" for the whole live position.'),
  soft_line: PRICE.optional().describe('Sell below this only if the drop is confirmed (held 5 min plus an index move, a headline, or 15 min).'),
  hard_floor: PRICE.optional().describe('Always get out below this, no confirmation.'),
  floor_min: PRICE.optional().describe('Lowest acceptable sale price. Default: hard floor minus 2%.'),
  preset: z.enum(['careful', 'balanced', 'loose']).optional().describe('careful 5%/10%, balanced 8%/15%, loose 12%/20% below the current price.'),
  sessions: z.array(z.enum(PROTECTABLE_SESSIONS)).min(1).optional(),
  expires_in_days: z.number().int().min(1).max(90).optional(),
};

type ProtectionArgs = {
  text?: string | undefined; symbol?: string | undefined; qty?: number | 'all' | undefined; soft_line?: number | undefined; hard_floor?: number | undefined; floor_min?: number | undefined;
  preset?: 'careful' | 'balanced' | 'loose' | undefined; sessions?: (typeof PROTECTABLE_SESSIONS)[number][] | undefined; expires_in_days?: number | undefined;
};

function describeRule(rule: Pick<Rule, 'symbol' | 'qty' | 'softLine' | 'hardFloor' | 'floorMin' | 'sessions' | 'expiresAt'>): string {
  return [
    `${rule.symbol}: protect ${rule.qty ?? 'all'} shares`,
    `Sell if it stays below $${formatPrice(rule.softLine)}: after a 5 minute wait, and only if the drop is confirmed (soft line)`,
    `Sell below $${formatPrice(rule.hardFloor)} without waiting for confirmation, in small slices (hard floor)`,
    `Never sell for less than $${formatPrice(rule.floorMin)}: limit orders only, no sale under this price`,
    `Active in: ${rule.sessions.join(', ').replace(/_/g, '-')}`,
    `Expires: ${new Date(rule.expiresAt).toISOString().slice(0, 10)}`,
    'Levels sit a few cents below round numbers on purpose, so protections do not all fire at one price.',
    'Overnight markets are thin: sales go in small slices, and an overnight drop can reverse by the 9:30 open.',
    'Limit sell orders only. Night Stop can never withdraw money.',
  ].join('\n');
}

function ruleView(store: Store, r: Rule) {
  const s = store.getState(r.id);
  return {
    rule_id: r.id, symbol: r.symbol, shares: r.qty ?? 'all', soft_line: r.softLine, hard_floor: r.hardFloor,
    lowest_acceptable_price: r.floorMin, sessions: r.sessions, status: r.status, expires_at: new Date(r.expiresAt).toISOString(),
    selling: s.selling, sold_shares: s.soldQty, card_hash: r.cardHash, broker: r.broker,
    ended_at: (() => { const t = store.endedAt(r.id); return t === null ? null : new Date(t).toISOString(); })(),
  };
}

export function createMcpServer(ctx: McpContext): McpServer {
  const now = ctx.now ?? Date.now;
  const server = new McpServer(
    ctx.serverInfo ?? { name: 'night-stop', version: '0.1.0' },
    {
      instructions:
        'Night Stop protects stock positions overnight (8pm-4am ET), pre-market, after-hours and, once brokers allow it, on weekends. ' +
        'Flow: list_positions -> preview_protection -> create_protection -> show the card to the user -> sign_mandate with the card_hash only after the user confirms. ' +
        'Night Stop never gives advice and never picks trades: it only executes rules the user signs. Every sale is a limit order that never goes below the lowest acceptable price.',
    },
  );

  const registerTool: McpServer['registerTool'] = (name, config, callback) => {
    const registered = server.registerTool(name, config, callback);
    if (ctx.allowedTools && !ctx.allowedTools.includes(name)) registered.disable();
    return registered;
  };

  const broker = () => ctx.brokerFor(ctx.accountId);

  async function parseCtx(symbolHint?: string) {
    const b = broker();
    if (!b) throw new Error('No broker connected. Run connect_alpaca first.');
    const positions = await b.getPositions();
    const pos: Record<string, number> = {};
    for (const p of positions) if (p.side === 'long') pos[p.symbol] = p.qty;
    const prices: Record<string, number> = {};
    const session = sessionAt(now());
    const symbols = symbolHint ? [symbolHint.toUpperCase()] : Object.keys(pos);
    if (symbols.length) {
      try {
        const q = await b.getLatestQuotes(symbols, session);
        for (const [s, quote] of Object.entries(q)) {
          const rp = referencePrice(quote, now(), { ...ctx.params, quoteFreshnessMs: 15 * 60_000 });
          if ('ref' in rp) prices[s] = rp.ref;
        }
      } catch {}
    }
    for (const p of positions) if (prices[p.symbol] === undefined && p.currentPrice) prices[p.symbol] = p.currentPrice;
    // Seeded by account: the preview and the created card show the same jittered levels (R7a).
    return { positions: pos, prices, params: ctx.params, jitterSeed: ctx.accountId };
  }

  function toInput(a: ProtectionArgs): ProtectionInput {
    return {
      text: a.text, symbol: a.symbol, qty: a.qty, softLine: a.soft_line, hardFloor: a.hard_floor, floorMin: a.floor_min,
      preset: a.preset, sessions: a.sessions, expiresInDays: a.expires_in_days,
    };
  }

  async function draftFrom(a: ProtectionArgs) {
    if (!a.text && !a.symbol) return { error: 'Give text or a symbol.' } as const;
    const pc = await parseCtx(a.symbol);
    const parsed = parseProtection(toInput(a), pc);
    if (!parsed.ok) return { error: parsed.errors.join('\n') } as const;
    return { parsed } as const;
  }

  const wrap = <A>(fn: (a: A) => Promise<ToolResult>) => async (a: A): Promise<ToolResult> => {
    try {
      return await fn(a);
    } catch (e) {
      return fail((e as Error).message);
    }
  };

  if (ctx.gate) {
    const gate = ctx.gate;
    registerTool('discard_gate_draft',{description:'Member only: discard one exact unsigned account draft. Active/signed records and protection are preserved; rate quotas do not reset.',inputSchema:z.object({kind:draftKindSchema,draft_id:z.string().min(1).max(100)}).strict()},wrap(async({kind,draft_id}:{kind:z.infer<typeof draftKindSchema>;draft_id:string})=>ok('Unsigned draft discarded.',discardDraft(ctx.store,ctx.accountId,kind,draft_id,ctx.actor,ctx.actorKind??'agent',now()))));
    registerTool('preview_checked_order', {description:'Compile supported buy wording into a draft only. Unsupported conditions ask for clarification; never signs or submits.',inputSchema:z.object({text:z.string().max(1000)}).strict()},wrap(async({text}:{text:string})=>{const r=previewEntryPrompt(text);return ok(r.reason,r);}));
    registerTool('draft_order_mandate', { description: 'Create paper entry permission draft. Only an authenticated member can sign. Synthetic exits need the service running.', inputSchema: z.object({ permissions: gateMandateSchema }).strict() }, wrap(async ({permissions}: {permissions: z.infer<typeof gateMandateSchema>}) => ok('Pending member signature.', gate.draft(ctx.accountId, permissions))));
    registerTool('get_order_mandate',{description:'Read the exact stored permission card and hash. A trusted member session receives a short-lived, actor-bound confirmation token. The host must display this server response directly before confirmation.',inputSchema:z.object({mandate_id:z.string().min(1).max(100)}).strict()},wrap(async({mandate_id}:{mandate_id:string})=>ok('Stored permission card. Review these limits, not an agent summary.',gate.mandateView(ctx.accountId,mandate_id,ctx.actor,ctx.actorKind??'agent'))));
    registerTool('sign_order_mandate', { description: 'Member only: confirm the exact stored card after get_order_mandate in the same member session. Agent text, a bare hash and user_confirmed flags cannot authorize this.', inputSchema: z.object({ mandate_id:z.string().min(1).max(100),card_hash:z.string().regex(/^[a-f0-9]{64}$/),review_token:z.string().min(1).max(100) }).strict() }, wrap(async ({mandate_id,card_hash,review_token}: {mandate_id:string;card_hash:string;review_token:string}) => ok('Signed.', gate.confirmMandate(ctx.accountId,mandate_id,card_hash,review_token,ctx.actor,ctx.actorKind ?? 'agent'))));
    registerTool('submit_checked_order', { description: 'Checked paper-only whole-share entry, regular-session FOK limit, signed synthetic stop required. No arbitrary scripts, fund moves, live orders or unsupported instruments.', inputSchema: z.object({ order:gateIntentSchema }).strict() }, wrap(async ({order}: {order:z.infer<typeof gateIntentSchema>}) => { const r=await gate.submit(ctx.accountId,ctx.actor,order); return ok(r.reason,r); }));
    registerTool('revoke_order_mandate',{description:'Member only: permanently end one entry permission. Later orders under it are blocked; it cannot be re-signed. Existing signed protective exits stay active.',inputSchema:z.object({mandate_id:z.string().min(1).max(100)}).strict()},wrap(async({mandate_id}:{mandate_id:string})=>ok('Permission revoked. Existing protection remains active.',await gate.revokeMandate(ctx.accountId,mandate_id,ctx.actor,ctx.actorKind??'agent'))));
    registerTool('halt_entries', { description: 'Stop new Gate entries while preserving existing signed Night Stop protective exits.', inputSchema:z.object({}).strict() }, wrap(async () => ok('Entries halted. Existing protection remains active.',await gate.halt(ctx.accountId))));
    registerTool('gate_status', { description: 'Entry mandates, actual broker lifecycle status, unknown submissions and linked Night Stop protections.', inputSchema:z.object({}).strict() }, wrap(async () => ok('Gate status.',gate.status(ctx.accountId))));
    registerTool('close_owned_entry', {description:'Request a reduction of this agent’s confirmed Gate-owned entry, under the existing signed exit floor. Works while new entries are halted.',inputSchema:z.object({client_order_id:z.string(),qty:z.number().int().positive().optional()}).strict()},wrap(async({client_order_id,qty}:{client_order_id:string;qty?:number|undefined})=>ok('Exit requested, not yet filled.',gate.requestOwnedExit(ctx.accountId,ctx.actor,client_order_id,qty))));
  }
  if(ctx.copies){
    const c=ctx.copies;
    registerTool('draft_copy_reconciliation',{description:'Draft a reduction-only relation among existing Gate entries. Every affected account must separately sign; never chases missed entries.',inputSchema:z.object({policy:copySchema}).strict()},wrap(async({policy}:{policy:z.infer<typeof copySchema>})=>ok('Pending all account signatures.',c.draft(ctx.accountId,policy))));
    registerTool('sign_copy_reconciliation',{description:'Participant member only: sign the exact reconciliation policy for this account.',inputSchema:z.object({group_id:z.string(),card_hash:z.string()}).strict()},wrap(async({group_id,card_hash}:{group_id:string;card_hash:string})=>ok('Account signature recorded.',c.sign(ctx.accountId,group_id,card_hash,ctx.actor,ctx.actorKind??'agent'))));
    registerTool('list_copy_reconciliations',{description:'Read this account’s reconciliation policies.',inputSchema:z.object({}).strict()},wrap(async()=>ok('Reconciliation policies.',{policies:c.list(ctx.accountId)})));
    registerTool('stop_copy_reconciliation',{description:'Participant member only: stop future divergence corrections; acquired-position protection remains active.',inputSchema:z.object({group_id:z.string()}).strict()},wrap(async({group_id}:{group_id:string})=>ok('Stopped.',c.stop(ctx.accountId,group_id,ctx.actorKind??'agent'))));
  }
  if(ctx.reviews){
    const reviews=ctx.reviews;
    registerTool('start_order_review',{description:'Save an ambiguous order as a review with explicit missing questions. No signature or trade.',inputSchema:z.object({mandate_id:z.string(),text:z.string().min(1).max(1000)}).strict()},wrap(async({mandate_id,text}:{mandate_id:string;text:string})=>ok('Order interpretation review.',reviews.create(ctx.accountId,ctx.actor,mandate_id,text))));
    registerTool('answer_order_review',{description:'Fill explicit review fields. Answers do not sign authority. The member sees original text and exact interpretation.',inputSchema:z.object({review_id:z.string(),answers:reviewAnswersSchema}).strict()},wrap(async({review_id,answers}:{review_id:string;answers:z.infer<typeof reviewAnswersSchema>})=>ok('Updated review card.',reviews.answer(ctx.accountId,ctx.actor,review_id,answers))));
    registerTool('get_order_review',{description:'Read original request, exact interpretation, signed permissions, questions and status.',inputSchema:z.object({review_id:z.string()}).strict()},wrap(async({review_id}:{review_id:string})=>ok('Review card.',reviews.get(ctx.accountId,ctx.actor,review_id,ctx.actorKind==='member'))));
    registerTool('confirm_order_review',{description:'Member only: sign the exact resolved order interpretation. This cannot override active permission limits.',inputSchema:z.object({review_id:z.string(),card_hash:z.string()}).strict()},wrap(async({review_id,card_hash}:{review_id:string;card_hash:string})=>ok('Interpretation confirmed.',reviews.confirm(ctx.accountId,ctx.actor,review_id,card_hash,ctx.actorKind??'agent'))));
    registerTool('execute_order_review',{description:'Execute the one exact member-confirmed target through all Gate checks; repeated calls reuse the same durable event.',inputSchema:z.object({review_id:z.string()}).strict()},wrap(async({review_id}:{review_id:string})=>{const result=await reviews.execute(ctx.accountId,ctx.actor,review_id);return ok(result.reason,result);}));
  }
  if(ctx.automations){
    const rules=ctx.automations;
    registerTool('draft_order_automation',{description:'Draft an exact price condition, one-time UTC schedule or daily IANA-zone schedule. Never active until member signs; every occurrence still passes the Gate.',inputSchema:z.object({mandate_id:z.string(),rule:automationSchema}).strict()},wrap(async({mandate_id,rule}:{mandate_id:string;rule:z.infer<typeof automationSchema>})=>ok('Pending automated-rule signature.',rules.draft(ctx.accountId,ctx.actor,mandate_id,rule))));
    registerTool('sign_order_automation',{description:'Member only: sign this exact automated-rule card and its parent permission version.',inputSchema:z.object({automation_id:z.string(),card_hash:z.string()}).strict()},wrap(async({automation_id,card_hash}:{automation_id:string;card_hash:string})=>ok('Automated rule signed.',rules.sign(ctx.accountId,automation_id,card_hash,ctx.actor,ctx.actorKind??'agent'))));
    registerTool('list_order_automations',{description:'Read signed automation status and state. Allocation is distinct from a confirmed fill.',inputSchema:z.object({}).strict()},wrap(async()=>ok('Automated rules.',{automations:rules.list(ctx.accountId)})));
    registerTool('stop_order_automation',{description:'Stop future rule occurrences while keeping protection on acquired positions.',inputSchema:z.object({automation_id:z.string()}).strict()},wrap(async({automation_id}:{automation_id:string})=>ok('Automated rule stopped.',rules.stop(ctx.accountId,automation_id,ctx.actor,ctx.actorKind==='member'))));
  }

  registerTool(
    'get_status',
    { title: 'Night Stop status', description: 'Broker connection, current market session, and how many protections are active.', inputSchema: z.object({}).strict() },
    wrap(async () => {
      const acct = ctx.store.getAccount(ctx.accountId)!;
      const session = sessionAt(now());
      const rules = ctx.store.listRules(ctx.accountId);
      const tradable = isTradable(session, ctx.params.weekendTradingEnabled);
      // Live-price health per protected stock: Night Stop does nothing on a stale quote, so say so plainly.
      const live: Record<string, { fresh: boolean; age_seconds: number | null }> = {};
      const watched = [...new Set(rules.filter((r) => r.status === 'active').map((r) => r.symbol))];
      if (broker() && tradable && watched.length) {
        try {
          const q = await broker()!.getLatestQuotes(watched, session);
          for (const s of watched) {
            const rp = referencePrice(q[s], now(), ctx.params);
            live[s] = { fresh: 'ref' in rp, age_seconds: q[s] && Number.isFinite(q[s]!.t) ? Math.max(0, Math.round((now() - q[s]!.t) / 1000)) : null };
          }
        } catch {
          for (const s of watched) live[s] = { fresh: false, age_seconds: null };
        }
      }
      const stale = Object.entries(live).filter(([, v]) => !v.fresh).map(([s]) => s);
      return ok(`Session now: ${session}.${stale.length ? ` No live price right now for ${stale.join(', ')}: Night Stop waits until prices are live again.` : ''}`, {
        account: acct.name,
        broker: broker() ? `${broker()!.name} (${broker()!.mode})` : 'not connected',
        session,
        night_stop_can_trade_now: tradable,
        // The real rule parameters, so host pages never hard-code them.
        rule_params: {
          hold_minutes: ctx.params.holdWindowMs / 60_000,
          stock_specific_hold_minutes: ctx.params.stockSpecificHoldMs / 60_000,
          index_drop_pct: ctx.params.indexDropPct,
          hard_floor_max_start_delay_seconds: ctx.params.hardFloorMaxStartDelayMs / 1000,
          slice_pause_seconds: [ctx.params.slicePauseMinMs / 1000, ctx.params.slicePauseMaxMs / 1000],
          participation_cap_pct: ctx.params.participationCapPct,
          floor_gap_pct: ctx.params.floorGapPct,
          news_hold_extra_minutes: ctx.params.newsHoldExtraMs / 60_000,
          presets: PRESETS,
        },
        ai_can_confirm: acct.agentSelfConfirm,
        live_prices: live,
        active: rules.filter((r) => r.status === 'active').length,
        pending_signature: rules.filter((r) => r.status === 'pending').length,
        platform_halted: ctx.store.platformHalted(),
      });
    }),
  );

  registerTool(
    'connect_alpaca',
    {
      title: 'Connect Alpaca',
      description: 'Get the link to connect an Alpaca account (OAuth). Night Stop can read positions and place orders; it can never withdraw money.',
      inputSchema: z.object({ mode: z.enum(['paper', 'live']).default('paper') }).strict(),
    },
    wrap(async ({ mode }: { mode: 'paper' | 'live' }) => {
      const link = ctx.oauthLink?.(ctx.accountId, mode, ctx.actor);
      if (link) return ok(`Open this link to connect Alpaca (${mode}). It expires in 15 minutes. After Alpaca, Night Stop shows the account name to confirm. Connecting a different broker account ends existing protections; they must be signed again.\n${link}`);
      if (broker()) return ok(`Already connected to ${broker()!.name} (${broker()!.mode}).`);
      if (ctx.connectHint) return fail(ctx.connectHint);
      return fail('This Night Stop server has no Alpaca OAuth app configured. For a local install, set ALPACA_KEY_ID and ALPACA_SECRET_KEY (and ALPACA_PAPER=1) in the environment and restart.');
    }),
  );

  registerTool(
    'list_positions',
    { title: 'List positions', description: 'Long stock positions, their protection, and whether each can trade overnight.', inputSchema: z.object({}).strict() },
    wrap(async () => {
      const b = broker();
      if (!b) return fail('No broker connected. Run connect_alpaca first.');
      const positions = await b.getPositions();
      const rules = ctx.store.listRules(ctx.accountId, ['active', 'pending']);
      const rows = [];
      for (const p of positions) {
        let overnight: string = 'unknown';
        try {
          const a = await b.getAsset(p.symbol);
          overnight = a.overnightHalted ? 'halted' : a.overnightTradable ? 'yes' : 'no';
        } catch {}
        const r = rules.find((x) => x.symbol === p.symbol);
        rows.push({ symbol: p.symbol, shares: p.qty, side: p.side, price: p.currentPrice, overnight_tradable: overnight, protection: r ? `${r.status} (${r.id})` : 'none' });
      }
      return ok(`${rows.length} position(s).`, { positions: rows });
    }),
  );

  registerTool(
    'check_eligibility',
    { title: 'Check overnight eligibility', description: 'Whether a symbol can be traded in overnight sessions right now.', inputSchema: z.object({ symbol: SYMBOL }).strict() },
    wrap(async ({ symbol }: { symbol: string }) => {
      const b = broker();
      if (!b) return fail('No broker connected. Run connect_alpaca first.');
      const a = await b.getAsset(symbol.toUpperCase());
      return ok(`${a.symbol}: ${a.overnightHalted ? 'halted overnight' : a.overnightTradable ? 'eligible overnight' : 'not eligible overnight'}.`, {
        symbol: a.symbol, tradable: a.tradable, overnight_tradable: a.overnightTradable, overnight_halted: a.overnightHalted, fractional_extended_hours: a.fractionalExtendedHours,
      });
    }),
  );

  registerTool(
    'preview_protection',
    {
      title: 'Preview a protection',
      description: 'Turn a plain-English rule (or structured fields) into a rule card without saving anything.',
      inputSchema: z.object(protectionShape).strict(),
    },
    wrap(async (a: ProtectionArgs) => {
      const d = await draftFrom(a);
      if ('error' in d) return fail(d.error!);
      const draft = d.parsed.draft;
      const expiresAt = now() + draft.expiresInDays * 86_400_000;
      const text = describeRule({ ...draft, expiresAt });
      return ok(`Preview (not saved):\n${text}${d.parsed.warnings.length ? `\n\nWarnings: ${d.parsed.warnings.join(' ')}` : ''}`, {
        card: ruleCard({ ...draft, expiresAt, accountId: ctx.accountId, broker: brokerLabel(ctx.store.getAccount(ctx.accountId)?.brokerMode ?? null) }),
      });
    }),
  );

  registerTool(
    'create_protection',
    {
      title: 'Create a protection',
      description: 'Save a protection as pending. It does nothing until the user confirms the card and sign_mandate is called with its card_hash.',
      inputSchema: z.object(protectionShape).strict(),
    },
    wrap(async (a: ProtectionArgs) => {
      const d = await draftFrom(a);
      if ('error' in d) return fail(d.error!);
      const rule = ctx.store.createRule(ctx.accountId, d.parsed.draft, now());
      return ok(
        `Created, NOT yet active. Show this card to the user and ask them to confirm:\n\n${describeRule(rule)}\n\nThen call sign_mandate with rule_id ${rule.id} and card_hash ${rule.cardHash}.` +
          (d.parsed.warnings.length ? `\n\nWarnings: ${d.parsed.warnings.join(' ')}` : ''),
        { rule_id: rule.id, card_hash: rule.cardHash, card: ruleCard(rule) },
      );
    }),
  );

  registerTool(
    'sign_mandate',
    {
      title: 'Sign the mandate',
      description: 'Activate a pending protection. Only call after the user has seen and confirmed the exact card. The signed card is the only authority Night Stop acts on.',
      inputSchema: z.object({
        rule_id: z.string().min(1).max(64),
        card_hash: z.string().regex(/^[0-9a-f]{64}$/),
        user_confirmed: z.literal(true).describe('Must be true: the user confirmed this exact card.'),
      }).strict(),
    },
    wrap(async ({ rule_id, card_hash }: { rule_id: string; card_hash: string; user_confirmed: true }) => {
      ctx.gate?.assertProtectionControl(ctx.accountId,rule_id,ctx.actorKind??'agent','sign');
      const acct = ctx.store.getAccount(ctx.accountId)!;
      if ((ctx.actorKind ?? 'agent') === 'agent' && !acct.agentSelfConfirm) {
        const pending = ctx.store.getRule(rule_id);
        if (!pending || pending.accountId !== ctx.accountId) return fail('No such protection on this account.');
        if (pending.status !== 'pending') return fail(`Protection is ${pending.status}; only a pending protection can be confirmed.`);
        if (pending.cardHash !== card_hash) return fail('The card hash does not match this protection.');
        ctx.store.appendAudit({ accountId: ctx.accountId, ruleId: rule_id, kind: 'confirmation_requested', data: { by: ctx.actor }, ts: now() });
        const where = ctx.confirmUrl ? ` at ${ctx.confirmUrl}` : ' (night-stop confirm --rule ' + rule_id + ' on the machine running Night Stop)';
        return ok(
          `Prepared, not active yet. ${pending.symbol} starts being protected only after the member taps Confirm${where}. ` +
            'Tell them the prices below and ask them to confirm.\n\n' + describeRule(pending),
          { rule_id, status: 'pending', needs_member_confirmation: true, confirm_url: ctx.confirmUrl ?? null },
        );
      }
      const m = ctx.store.signMandate(ctx.accountId, rule_id, card_hash, ctx.actor, now());
      const rule = ctx.store.getRule(rule_id)!;
      return ok(`Signed. ${rule.symbol} is protected.\n\n${describeRule(rule)}`, { rule_id, mandate_id: m.id, signed_at: new Date(m.signedAt).toISOString() });
    }),
  );

  registerTool(
    'set_ai_confirmation',
    {
      title: 'Let my AI confirm protections',
      description: 'Member only. When on, an AI with access can create AND confirm protections without the member tapping Confirm. Off by default.',
      inputSchema: z.object({ enabled: z.boolean() }).strict(),
    },
    wrap(async ({ enabled }: { enabled: boolean }) => {
      if (ctx.actorKind !== 'member') return fail('Only you can change this, on the Night Stop page of your dashboard.');
      ctx.store.setAgentSelfConfirm(ctx.accountId, enabled, ctx.actor, now());
      return ok(enabled ? 'Your AI can now confirm protections on its own.' : 'Your AI now prepares protections and you confirm them.', { ai_can_confirm: enabled });
    }),
  );

  registerTool(
    'list_protections',
    {
      title: 'List protections',
      description: 'Protections on this account with status, sold shares and expiry.',
      inputSchema: z.object({ status: z.enum(['pending', 'active', 'killed', 'expired', 'completed', 'all']).default('all') }).strict(),
    },
    wrap(async ({ status }: { status: string }) => {
      const rules = ctx.store.listRules(ctx.accountId, status === 'all' ? undefined : [status as Rule['status']]);
      return ok(`${rules.length} protection(s).`, { protections: rules.map((r) => ruleView(ctx.store, r)) });
    }),
  );

  registerTool(
    'kill_protection',
    {
      title: 'Kill a protection',
      description: 'Stop a protection now and cancel its open orders. The position is no longer protected afterwards.',
      inputSchema: z.object({ rule_id: z.string().min(1).max(64) }).strict(),
    },
    wrap(async ({ rule_id }: { rule_id: string }) => {
      ctx.gate?.assertProtectionControl(ctx.accountId,rule_id,ctx.actorKind??'agent','kill');
      const r = await ctx.runner.killRule(ctx.accountId, rule_id, `killed via MCP by ${ctx.actor}`);
      const msg = r.killed ? 'Protection stopped.' : 'Protection was already not active.';
      return ok(r.failed.length ? `${msg} WARNING: these orders could not be cancelled, cancel them in your broker: ${r.failed.join(', ')}` : msg, r);
    }),
  );

  registerTool(
    'kill_all',
    {
      title: 'Kill all protections',
      description: 'Stop every protection on this account and cancel all Night Stop orders.',
      inputSchema: z.object({ confirm: z.literal(true) }).strict(),
    },
    wrap(async () => {
      ctx.gate?.assertProtectionControl(ctx.accountId,undefined,ctx.actorKind??'agent','kill');
      const r = await ctx.runner.killAll(ctx.accountId, `kill all via MCP by ${ctx.actor}`);
      const failed = Object.values(r).flatMap((x) => x.failed);
      return ok(failed.length ? `Stopped. WARNING: cancel these orders in your broker: ${failed.join(', ')}` : `Stopped ${Object.keys(r).length} protection(s).`, { results: r });
    }),
  );

  registerTool(
    'get_morning_report',
    {
      title: 'Morning report',
      description: 'What happened overnight: what moved, what Night Stop did, fill prices. Pass a date (YYYY-MM-DD) for a past report.',
      inputSchema: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).strict(),
    },
    wrap(async ({ date }: { date?: string | undefined }) => {
      const saved = ctx.store.getReport(ctx.accountId, date);
      if (saved) return { content: [{ type: 'text', text: saved.body }], structuredContent: { date: saved.date, delivery: saved.delivery } };
      if (date) return fail(`No report for ${date}.`);
      const body = buildMorningReport(ctx.store, { accountId: ctx.accountId, since: now() - 24 * 3_600_000, until: now() + 1 });
      return ok(`(Live, last 24 hours)\n\n${body}`);
    }),
  );

  registerTool(
    'get_audit_log',
    {
      title: 'Audit log',
      description: 'Append-only record of every decision, quote snapshot and order, newest last.',
      inputSchema: z.object({ rule_id: z.string().max(64).optional(), limit: z.number().int().min(1).max(500).default(100) }).strict(),
    },
    wrap(async ({ rule_id, limit }: { rule_id?: string | undefined; limit: number }) => {
      if (rule_id) {
        const r = ctx.store.getRule(rule_id);
        if (!r || r.accountId !== ctx.accountId) return fail('No such protection on this account.');
      }
      const entries = ctx.store.audit({ accountId: ctx.accountId, ruleId: rule_id, limit });
      return ok(`${entries.length} entries.`, {
        entries: entries.map((e) => ({ at: new Date(e.ts).toISOString(), rule_id: e.ruleId, kind: e.kind, data: e.data })),
      });
    }),
  );

  return server;
}
