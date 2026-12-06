import { AlpacaBroker, type AlpacaAuth } from './broker/alpaca.js';
import type { Broker } from './broker/types.js';
import { paramsFromEnv, type EngineParams } from './config.js';
import { SecretBox, sha256 } from './crypto.js';
import { notifierFromEnv, type Notifier } from './notify.js';
import { Runner } from './runner.js';
import { Store } from './store.js';
import { OrderGate } from './gate.js';
import { OrderReviews } from './review.js';
import { OrderAutomations } from './automation.js';
import {LifecycleWatch} from './lifecycle.js';
import {CopyReconciler} from './copies.js';

/** Shared wiring for the CLI, the HTTP server and tests. */
export interface App {
  gate: OrderGate;
  reviews: OrderReviews;
  automations: OrderAutomations;
  lifecycle:LifecycleWatch;
  copies:CopyReconciler;
  store: Store;
  runner: Runner;
  params: EngineParams;
  brokerFor: (accountId: string) => Broker | undefined;
  box: SecretBox | undefined;
  /** Brokers injected directly (tests, the simulator, local env-key mode). */
  overrides: Map<string, Broker>;
  now: () => number;
}

export interface AppOptions {
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  notifier?: Notifier;
  params?: EngineParams;
  log?: (m: string) => void;
}

export function createApp(opts: AppOptions = {}): App {
  const env = opts.env ?? process.env;
  const store = new Store(opts.dbPath ?? env['NIGHT_STOP_DB'] ?? ':memory:');
  const params = opts.params ?? paramsFromEnv(env);
  const box = env['NIGHT_STOP_MASTER_KEY'] ? new SecretBox(env['NIGHT_STOP_MASTER_KEY']) : undefined;
  const overrides = new Map<string, Broker>();
  const cache = new Map<string, { sealed: string; broker: Broker }>();

  const brokerFor = (accountId: string): Broker | undefined => {
    const o = overrides.get(accountId);
    if (o) return o;
    const acct = store.getAccount(accountId);
    if (!acct?.brokerAuth || !acct.brokerMode || acct.brokerMode === 'sim' || !box || acct.brokerAuth.startsWith('local:')) return undefined;
    const hit = cache.get(accountId);
    if (hit && hit.sealed === acct.brokerAuth) return hit.broker;
    const auth = JSON.parse(box.open(acct.brokerAuth)) as AlpacaAuth;
    const broker = new AlpacaBroker({
      mode: acct.brokerMode,
      auth,
      overnightFeed: env['ALPACA_OVERNIGHT_FEED'] === 'boats' ? 'boats' : 'overnight',
      dayFeed: env['ALPACA_DAY_FEED'] === 'sip' ? 'sip' : 'iex',
    });
    cache.set(accountId, { sealed: acct.brokerAuth, broker });
    return broker;
  };

  const gate = new OrderGate(store, brokerFor, params, opts.now ?? Date.now);
  const reviews = new OrderReviews(store,gate,opts.now??Date.now);
  const automations = new OrderAutomations(store,gate,brokerFor,params,opts.now??Date.now);
  const lifecycle=new LifecycleWatch(store,gate,brokerFor,opts.now??Date.now,opts.notifier??notifierFromEnv(env));
  const copies=new CopyReconciler(store,gate,lifecycle,opts.now??Date.now);
  const runner = new Runner({
    entryAllocationForRule:(account,rule)=>gate.entryAllocationForRule(account,rule),
    finishReduction:rule=>gate.finishReduction(rule),
    onStart:()=>lifecycle.startDeliveryWorker(),onStop:()=>lifecycle.stopDeliveryWorker(),
    store, brokerFor, params, now: opts.now, notifier: opts.notifier ?? notifierFromEnv(env), log: opts.log, holder: env['NIGHT_STOP_MONITOR_ID'], beforeAccount: async id => {await lifecycle.connection(id);await gate.reconcile(id);},afterAccount:async id=>{await lifecycle.exits(id);await copies.tick(id);await automations.tick(id);},
  });
  return { store, runner, gate, reviews, automations,lifecycle,copies, params, brokerFor, box, overrides, now: opts.now ?? Date.now };
}

/** Local mode: a single account whose broker comes from ALPACA_* env vars. */
export async function localAccount(app: App, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const existing = app.store.getSetting('local_account');
  const id = existing && app.store.getAccount(existing) ? existing : app.store.createAccount({ name: 'local', email: env['NIGHT_STOP_EMAIL'] ?? null, phone: env['NIGHT_STOP_PHONE'] ?? null }).id;
  app.store.setSetting('local_account', id);
  if (env['ALPACA_KEY_ID'] && env['ALPACA_SECRET_KEY']) {
    const mode = env['ALPACA_PAPER'] === '0' ? 'live' : 'paper';
    // Record the mode (and a fingerprint of the key id) so switching paper/live or accounts ends old mandates.
    const fp = `local:${mode}:${sha256(env['ALPACA_KEY_ID'])}`;
    const acct = app.store.getAccount(id)!;
    if (acct.brokerMode !== mode || acct.brokerAuth !== fp) await app.store.setBroker(id, mode, fp);
    app.overrides.set(
      id,
      new AlpacaBroker({
        mode,
        auth: { type: 'keys', keyId: env['ALPACA_KEY_ID'], secretKey: env['ALPACA_SECRET_KEY'] },
        overnightFeed: env['ALPACA_OVERNIGHT_FEED'] === 'boats' ? 'boats' : 'overnight',
        dayFeed: env['ALPACA_DAY_FEED'] === 'sip' ? 'sip' : 'iex',
      }),
    );
  }
  return id;
}
