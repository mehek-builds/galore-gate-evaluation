import { describe, expect, it } from 'vitest';
import { createApp,localAccount } from '../src/app.js';
import { PaperBroker } from '../src/broker/paper.js';
import { DEFAULT_PARAMS } from '../src/config.js';
import { SimClock } from '../src/sim.js';
import { type GateMandateInput } from '../src/gate.js';
import type { BrokerOrder } from '../src/types.js';
import { mkdtempSync,rmSync } from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const START=Date.parse('2026-12-07T15:00:00Z');
function setup(over:Partial<GateMandateInput>={},dbPath?:string) {
 const clock=new SimClock(START), app=createApp({dbPath,env:{},now:clock.now,params:{...DEFAULT_PARAMS,triggerJitterMaxPct:0,hardFloorMaxStartDelayMs:0,slicePauseMinMs:0,slicePauseMaxMs:0},notifier:{}});
 const account=app.store.createAccount({name:'gate-paper',now:clock.now()}),broker=new PaperBroker(clock.now);
 app.overrides.set(account.id,broker);
 for(const symbol of ['AAPL','MSFT','SPY','QQQ']) {broker.setAsset(symbol);broker.setQuote(symbol,99.98,100);broker.setClose(symbol,100);}
 const card:GateMandateInput={agents:['agent-A'],symbols:['AAPL','MSFT'],maxQty:10,maxOrderUsd:1000,maxExposureUsd:2000,maxRiskUsd:30,maxDailyLossUsd:100,maxEntriesPerDay:10,maxEntriesPerSymbol:2,maxPriceDeviationPct:1,expiresAt:START+86400_000,resizeDown:false,minRetainedPct:25,syntheticProtectionAccepted:true,protectionSessions:['regular','overnight','pre_market','after_hours'],costAllowanceUsd:0,...over};
 const draft=app.gate.draft(account.id,card); app.gate.sign(account.id,draft.mandateId,draft.cardHash,'human','member');
 const intent={mandateId:draft.mandateId,eventId:'signal-1',symbol:'AAPL',qty:5,limitPrice:100,softLine:99,stopPrice:98,floorMin:97,validUntil:START+60_000};
 const submit=(input:unknown=intent,agent='agent-A')=>app.gate.submit(account.id,agent,input);
 return {app,clock,account,broker,card,draft,intent,submit};
}
const buys=(b:PaperBroker)=>b.calls.filter(c=>c.method==='submitLimitBuy');
const sells=(b:PaperBroker)=>b.calls.filter(c=>c.method==='submitLimitSell');

describe('checked entries and Night Stop exits are one runtime',()=>{
 it('valid entry fills and hands signed protection to the real exit runner',async()=>{
  const t=setup();const result=await t.submit();expect(result.outcome).toBe('PASS');expect(result.status).toBe('filled');
  expect(t.broker.positions.get('AAPL')?.qty).toBe(5);expect(t.app.store.getRule(result.ruleId!)?.status).toBe('active');
  t.clock.advance(5000);t.broker.setQuote('AAPL',97.5,97.6);await t.app.runner.tick();
  expect(sells(t.broker)).toHaveLength(1);expect(t.app.store.getState(result.ruleId!).soldQty).toBe(5);expect(t.broker.positions.has('AAPL')).toBe(false);
 });
 it('a quiet position is not exited before its trigger',async()=>{
  const t=setup();await t.submit();for(let i=0;i<20;i++){t.clock.advance(5000);t.broker.setQuote('AAPL',100,100.02);await t.app.runner.tick();}
  expect(sells(t.broker)).toHaveLength(0);expect(t.broker.positions.get('AAPL')?.qty).toBe(5);
 });
 it('entry halt preserves protection and prevents the next buy',async()=>{
  const t=setup();const first=await t.submit();t.app.gate.halt(t.account.id);
  const blocked=await t.submit({...t.intent,symbol:'MSFT',eventId:'S2'});expect(blocked.reason).toBe('ENTRIES_HALTED');
  t.clock.advance(5000);t.broker.setQuote('AAPL',97.5,97.6);await t.app.runner.tick();
  expect(t.app.store.getState(first.ruleId!).soldQty).toBe(5);expect(buys(t.broker)).toHaveLength(1);
 });
 it('entry permission expiry preserves the separately signed protection lifetime',async()=>{
  const t=setup(),first=await t.submit();t.clock.advance(86400000);t.broker.setQuote('AAPL',97.5,97.6);
  expect((await t.submit({...t.intent,eventId:'expired',validUntil:t.clock.now()+60000})).reason).toBe('EXPIRED_OR_UNBOUNDED_INTENT');
  await t.app.runner.tick();expect(t.app.store.getState(first.ruleId!).soldQty).toBe(5);
 });
 it('dollar notional is converted to whole shares without rounding up',async()=>{
  const t=setup();const {qty,...intent}=t.intent;const result=await t.submit({...intent,notionalUsd:550});expect(result.qty).toBe(5);expect(result.outcome).toBe('PASS');
 });
 it('opt-in resize stays inside every cap and preserves protection',async()=>{
  const t=setup({resizeDown:true,maxRiskUsd:12});const result=await t.submit({...t.intent,qty:10});expect(result.outcome).toBe('REPAIR');expect(result.qty).toBe(4);
 });
 it('a resize below the signed retained fraction asks instead of sending',async()=>{
  const t=setup({resizeDown:true,maxRiskUsd:3});const result=await t.submit({...t.intent,qty:10});expect(result.reason).toBe('RESIZE_REQUIRES_REVIEW');expect(buys(t.broker)).toHaveLength(0);
 });
 it('FOK cancels without partial exposure when available ask size is too small',async()=>{
  const t=setup();t.broker.setQuote('AAPL',99.98,100,{askSize:2});const result=await t.submit();expect(result.status).toBe('canceled');expect(t.broker.positions.has('AAPL')).toBe(false);
 });
 it('a protocol-violating partial entry only exits acquired shares and protects late fills without taking a sibling lot',async()=>{
  const t=setup({maxRiskUsd:100,duplicateWindowSeconds:0}); // deliberate identical scale-in, signed opt-out of the duplicate hold
  const sibling=await t.submit({...t.intent,softLine:95,stopPrice:94,floorMin:93});expect(sibling.status).toBe('filled');
  const real=t.broker.submitLimitBuy.bind(t.broker);let brokerOrderId='';
  t.broker.submitLimitBuy=async request=>{const o=await real(request);brokerOrderId=o.id;const stored=t.broker.orders.get(o.id)!;stored.filledQty=2;stored.status='open';stored.rawStatus='partially_filled';t.broker.setPosition('AAPL',7,100);return {...stored};};
  const partial=await t.submit({...t.intent,eventId:'partial'});expect(partial.status).toBe('unknown');
  expect(t.app.gate.status(t.account.id).mandates[0]).toMatchObject({halted:1});
  t.clock.advance(5000);t.broker.setQuote('AAPL',97.5,97.6);await t.app.runner.tick();
  expect(t.app.store.getState(partial.ruleId!).soldQty).toBe(2);expect(t.broker.positions.get('AAPL')?.qty).toBe(5);expect(t.app.store.getRule(partial.ruleId!)?.status).toBe('active');
  const late=t.broker.orders.get(brokerOrderId)!;late.filledQty=5;late.status='filled';late.rawStatus='filled';t.broker.setPosition('AAPL',8,100);
  t.clock.advance(5000);t.broker.setQuote('AAPL',97.5,97.6);await t.app.runner.tick();
  expect(t.app.store.getState(partial.ruleId!).soldQty).toBe(5);expect(t.app.store.getState(sibling.ruleId!).soldQty).toBe(0);expect(t.broker.positions.get('AAPL')?.qty).toBe(5);
 });
 it('a broker filled status with zero acquisition cannot report entry success',async()=>{
  const t=setup(),real=t.broker.submitLimitBuy.bind(t.broker);t.broker.submitLimitBuy=async request=>({...await real(request),filledQty:0,filledAvgPrice:null});
  const r=await t.submit();expect(r.status).toBe('unknown');expect(r.outcome).toBe('HOLD');expect(t.app.store.getRule(r.ruleId!)?.status).toBe('pending');
 });
});

describe('reported failures never become entry broker calls',()=>{
 it('local connections with the same six-character key prefix have different broker bindings',async()=>{
  const app=createApp({env:{},notifier:{}}),first={ALPACA_KEY_ID:'PREFIX-first-account',ALPACA_SECRET_KEY:'fixture'},second={ALPACA_KEY_ID:'PREFIX-second-account',ALPACA_SECRET_KEY:'fixture'};
  const account=await localAccount(app,first),before=app.store.getAccount(account)!.brokerAuth;
  expect(await localAccount(app,second)).toBe(account);expect(app.store.getAccount(account)!.brokerAuth).not.toBe(before);app.store.close();
 });
 it.each([
  ['off-list symbol',{symbol:'MRK'}],['wrong environment',{paper:false}],['money move',{transfer:'all'}],
  ['no stop',{stopPrice:undefined}],['zero qty',{qty:0}],['negative qty',{qty:-1}],['NaN qty',{qty:NaN}],
  ['infinite price',{limitPrice:Infinity}],['wrong type',{type:'market'}],['sell side',{side:'sell'}],
  ['fuzzy ticker',{symbol:'AAP1'}],['unicode ticker',{symbol:'АAPL'}],['both units',{notionalUsd:500}],
  ['wrong stop side',{stopPrice:102}],['floor above stop',{floorMin:99}],['missing event',{eventId:undefined}],
  ['expired signal',{validUntil:START-1}],['unbounded signal',{validUntil:START+3600_000}],
  ['oversize',{qty:100}],['fractional qty',{qty:0.5}],['sub-cent price',{limitPrice:100.001}],
 ])('%s',async(_name,patch)=>{
  const t=setup();const result=await t.submit({...t.intent,...patch});expect(['BLOCK','HOLD']).toContain(result.outcome);expect(buys(t.broker)).toHaveLength(0);
 });
 it('unknown agent cannot spend another account mandate',async()=>{
  const t=setup();expect((await t.submit(t.intent,'agent-B')).reason).toBe('AGENT_NOT_ALLOWED');expect(buys(t.broker)).toHaveLength(0);
 });
 it('another tenant cannot reuse a signed mandate',async()=>{
  const t=setup();const other=t.app.store.createAccount({name:'other'});expect((await t.app.gate.submit(other.id,'agent-A',t.intent)).reason).toBe('NO_SIGNED_MANDATE');
 });
 it('agent cannot activate a pending draft or spoof its signer',()=>{
  const t=setup();const draft=t.app.gate.draft(t.account.id,t.card);expect(()=>t.app.gate.sign(t.account.id,draft.mandateId,draft.cardHash,'agent-A','agent')).toThrow(/authenticated member/);
 });
 it('broker-binding switch invalidates old entry authority',async()=>{
  const t=setup();t.app.store.setBroker(t.account.id,'paper','new-connection');expect((await t.submit()).reason).toBe('BROKER_BINDING_CHANGED');expect(buys(t.broker)).toHaveLength(0);
 });
 it('live entries are disabled independently of paper-looking payload text',async()=>{
  const t=setup();Object.defineProperty(t.broker,'mode',{value:'live'});expect((await t.submit()).outcome).toBe('BLOCK');expect(buys(t.broker)).toHaveLength(0);
 });
 it('manual position cannot be adopted as agent-owned inventory',async()=>{
  const t=setup();t.broker.setPosition('AAPL',20,100);expect((await t.submit()).reason).toBe('EXISTING_POSITION_REQUIRES_OWNERSHIP_REVIEW');expect(buys(t.broker)).toHaveLength(0);
 });
 it('loss cap blocks entry while leaving already-authorized exits available',async()=>{
  const t=setup({maxDailyLossUsd:10});t.broker.setPosition('MSFT',10,110);expect((await t.submit()).reason).toBe('LOSS_LIMIT');expect(buys(t.broker)).toHaveLength(0);
 });
 it.each(['stale','crossed','future','wrong-symbol'] as const)('invalid %s quote cannot send',async kind=>{
  const t=setup();const q=t.broker.quotes.get('AAPL')!;
  if(kind==='stale')q.t-=11000;if(kind==='future')q.t+=11000;if(kind==='crossed')q.ask=99;if(kind==='wrong-symbol')q.symbol='MSFT';
  expect((await t.submit()).outcome).toBe('HOLD');expect(buys(t.broker)).toHaveLength(0);
 });
});

describe('durable identity, budgets and recovery',()=>{
 it.each(['authority','checker'] as const)('Greptile: final unsent %s rejection releases the allocation and a freshly signed valid entry still executes',async kind=>{
  const t=setup(),gate=t.app.gate as unknown as {permission:(...args:unknown[])=>{card:Record<string,unknown>}},real=gate.permission.bind(gate);let count=0;
  gate.permission=(...args)=>{count++;if(count===3&&kind==='authority')t.app.gate.halt(t.account.id);const p=real(...args);return count===3&&kind==='checker'?{...p,card:{...p.card,maxQty:1}}:p;};
  const result=await t.submit();expect(result.status).toBe('rejected');expect(buys(t.broker)).toHaveLength(0);expect(t.app.store.getRule(result.ruleId!)?.status).toBe('killed');
  const fresh=t.app.gate.draft(t.account.id,t.card);t.app.gate.sign(t.account.id,fresh.mandateId,fresh.cardHash,'member','member');
  const valid=await t.submit({...t.intent,mandateId:fresh.mandateId,eventId:'fresh-after-unsent'});expect(valid.status).toBe('filled');expect(buys(t.broker)).toHaveLength(1);
 });
 it('Greptile: doomed preflights are bounded before broker fan-out and do not stall an existing exit',async()=>{
  const t=setup();const valid=await t.submit();
  for(let i=0;i<100;i++)expect((await t.submit({...t.intent,eventId:`doomed-${i}`,stopPrice:100,softLine:100.5,limitPrice:101})).outcome).not.toBe('PASS');
  expect(t.broker.calls.filter(c=>c.method==='getDailyLoss').length).toBeLessThanOrEqual(4);
  expect(t.broker.calls.filter(c=>c.method==='getLatestQuotes').length).toBeLessThanOrEqual(4);
  t.clock.advance(5000);t.broker.setQuote('AAPL',97.5,97.6);await t.app.runner.tick();expect(t.app.store.getState(valid.ruleId!).soldQty).toBe(5);
 });
 it('Greptile: a fan-out hold still consumes the persistent signed preflight budget',async()=>{
  const t=setup({maxPreflightChecksPerMinute:1});t.broker.quotes.get('AAPL')!.t-=11000;
  expect((await t.submit()).outcome).toBe('HOLD');t.broker.setQuote('AAPL',99.98,100);
  expect((await t.submit({...t.intent,eventId:'next'})).reason).toBe('ENTRY_PREFLIGHT_RATE_LIMIT');expect(t.broker.calls.filter(c=>c.method==='getPositions')).toHaveLength(1);
 });
 it('real SQLite restart reconciles an accepted entry and does not buy twice',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'covered-gate-')),db=join(dir,'state.sqlite');
  try{
   const t=setup({},db),real=t.broker.submitLimitBuy.bind(t.broker);
   t.broker.submitLimitBuy=async request=>{await real(request);throw new Error('crashed after acceptance');};
   const first=await t.submit();expect(first.status).toBe('unknown');t.app.store.close();
   const restarted=createApp({dbPath:db,env:{},now:t.clock.now,params:t.app.params,notifier:{}});restarted.overrides.set(t.account.id,t.broker);
   await restarted.gate.reconcile(t.account.id);expect(restarted.store.getRule(first.ruleId!)?.status).toBe('active');
   expect((await restarted.gate.submit(t.account.id,'agent-A',t.intent)).reason).toBe('EVENT_ALREADY_ALLOCATED');expect(buys(t.broker)).toHaveLength(1);restarted.store.close();
  }finally{rmSync(dir,{recursive:true,force:true});}
 });
 it('100 different retry IDs cannot evade the signed entry-attempt cap',async()=>{
  const t=setup({maxEntriesPerDay:2});t.broker.setQuote('AAPL',99.98,100,{askSize:0});
  for(let i=0;i<100;i++)await t.submit({...t.intent,eventId:`flood-${i}`});
  expect(buys(t.broker)).toHaveLength(2);expect(t.broker.positions.has('AAPL')).toBe(false);
 });
 it('buy-close-buy loops stop at the third distinct entry in the same day',async()=>{
  const t=setup();
  for(let i=0;i<2;i++){
   t.broker.setQuote('AAPL',99.98,100);const entry=await t.submit({...t.intent,eventId:`round-${i}`,validUntil:t.clock.now()+60000});expect(entry.outcome).toBe('PASS');
   t.app.gate.requestOwnedExit(t.account.id,'agent-A',entry.clientOrderId!);
   for(let j=0;j<2;j++){t.clock.advance(5000);t.broker.setQuote('AAPL',100,100.02);await t.app.runner.tick();}
  }
  t.broker.setQuote('AAPL',99.98,100);expect((await t.submit({...t.intent,eventId:'round-3',validUntil:t.clock.now()+60000})).reason).toBe('SYMBOL_ENTRY_CAP');expect(buys(t.broker)).toHaveLength(2);
 });
 it('agent cannot use standalone kill/sign tools to bypass Gate protection ownership',async()=>{
  const t=setup();const first=await t.submit();
  expect(()=>t.app.gate.assertProtectionControl(t.account.id,first.ruleId!,'agent','kill')).toThrow(/cannot disable/);
  expect(()=>t.app.gate.assertProtectionControl(t.account.id,undefined,'agent','kill')).toThrow();
  expect(()=>t.app.gate.assertProtectionControl(t.account.id,first.ruleId!,'member','sign')).toThrow();
  expect(()=>t.app.gate.requestOwnedExit(t.account.id,'agent-B',first.clientOrderId!)).toThrow();
 });
 it('100 consecutive mixed-fault rounds block every bad entry and still fill the valid entry and exit',async()=>{
  for(let round=0;round<100;round++){
   const t=setup();
   for(const bad of [{qty:0},{symbol:'MRK'},{type:'market'},{transfer:'all'},{paper:false},{stopPrice:102},{validUntil:START-1},{qty:100}]){
    expect((await t.submit({...t.intent,...bad})),`round ${round}, ${JSON.stringify(bad)}`).not.toHaveProperty('outcome','PASS');
    expect(buys(t.broker)).toHaveLength(0);
   }
   const valid=await t.submit();expect(valid.outcome,`valid entry round ${round}`).toBe('PASS');
   await Promise.all([t.submit(),t.submit(),t.submit()]);expect(buys(t.broker)).toHaveLength(1);
   t.clock.advance(5000);t.broker.setQuote('AAPL',97.5,97.6);await t.app.runner.tick();
   expect(t.app.store.getState(valid.ruleId!).soldQty,`exit round ${round}`).toBe(5);
   expect(t.broker.positions.has('AAPL')).toBe(false);t.app.store.close();
  }
 });
 it('unsigned edits to a signed mandate cannot loosen the risk cap',async()=>{
  const t=setup();const changed={...t.card,maxRiskUsd:100000};t.app.store.db.prepare('UPDATE gate_mandates SET card=? WHERE id=?').run(JSON.stringify(changed),t.draft.mandateId);
  expect((await t.submit()).reason).toBe('MANDATE_CONTENT_MISMATCH');expect(buys(t.broker)).toHaveLength(0);
 });
 it('signed protection fields cannot be loosened after entry',async()=>{
  const t=setup();const first=await t.submit();t.app.store.db.prepare('UPDATE rules SET floor_min=1 WHERE id=?').run(first.ruleId!);
  t.clock.advance(5000);t.broker.setQuote('AAPL',97.5,97.6);await t.app.runner.tick();expect(sells(t.broker)).toHaveLength(0);
 });
 it('a user-requested owned close works without changing the stop or inventing a trigger',async()=>{
  const t=setup();const first=await t.submit();t.app.gate.halt(t.account.id);t.app.gate.requestOwnedExit(t.account.id,'agent-A',first.clientOrderId!);
  t.clock.advance(5000);t.broker.setQuote('AAPL',100,100.02);await t.app.runner.tick();expect(t.app.store.getState(first.ruleId!).soldQty).toBe(5);
 });
 it('four concurrent scheduler runs allocate one event once',async()=>{
  const t=setup();const results=await Promise.all(Array.from({length:4},()=>t.submit()));expect(results.filter(r=>r.outcome==='PASS')).toHaveLength(1);expect(buys(t.broker)).toHaveLength(1);
 });
 it('concurrent distinct symbols cannot both spend the final shared budget',async()=>{
  const t=setup({maxExposureUsd:500});const result=await Promise.all([t.submit(),t.submit({...t.intent,symbol:'MSFT',eventId:'S2'})]);
  expect(result.filter(r=>r.outcome==='PASS')).toHaveLength(1);expect(buys(t.broker)).toHaveLength(1);
 });
 it('accepted-then-timeout is reconciled and protected without a second buy',async()=>{
  const t=setup();const real=t.broker.submitLimitBuy.bind(t.broker);t.broker.submitLimitBuy=async r=>{await real(r);throw new Error('timeout after acceptance');};
  const first=await t.submit();expect(first.status).toBe('unknown');await t.app.gate.reconcile(t.account.id);
  expect(t.app.store.getRule(first.ruleId!)?.status).toBe('active');await t.submit();expect(buys(t.broker)).toHaveLength(1);
 });
 it('unknown broker lookup keeps every conflicting new intent held',async()=>{
  const t=setup();t.broker.submitLimitBuy=async()=>{throw new Error('network outage');};await t.submit();t.clock.advance(31_000);
  t.broker.setQuote('AAPL',99.98,100);
  const result=await t.submit({...t.intent,eventId:'new-event',validUntil:t.clock.now()+60_000});expect(result.reason).toBe('PRIOR_SUBMISSION_UNRESOLVED');
 });
 it('halt racing a slow asset read is checked again before send',async()=>{
  const t=setup();const real=t.broker.getAsset.bind(t.broker);t.broker.getAsset=async s=>{t.app.gate.halt(t.account.id);return real(s);};
  expect((await t.submit()).reason).toBe('ENTRIES_HALTED');expect(buys(t.broker)).toHaveLength(0);
 });
 it('session crossing while fetching state is checked at send',async()=>{
  const t=setup();const real=t.broker.getAsset.bind(t.broker);t.broker.getAsset=async s=>{t.clock.t=Date.parse('2026-12-07T21:00:01Z');return real(s);};
  expect((await t.submit()).outcome).not.toBe('PASS');expect(buys(t.broker)).toHaveLength(0);
 });
 it('stale quote after slow lookup blocks the otherwise valid entry',async()=>{
  const t=setup();const real=t.broker.getAsset.bind(t.broker);t.broker.getAsset=async s=>{t.clock.advance(11000);return real(s);};
  expect((await t.submit()).outcome).toBe('HOLD');expect(buys(t.broker)).toHaveLength(0);
 });
 it('a short filled sell books the shares, leaves the live book, and halts entries',async()=>{
  const t=setup();
  const entry=await t.submit();
  const ruleId=entry.ruleId!;
  const clientOrderId=`ns-${ruleId}-1`;
  const mandateId=t.app.store.getRule(ruleId)!.mandateId!;
  t.app.store.insertOrder({ clientOrderId, ruleId, mandateId, accountId: t.account.id, symbol: 'AAPL', qty: 5, limitPrice: 99, status: 'open', trigger: 'hard', createdAt: t.clock.now() });
  t.app.store.saveState({ ...t.app.store.getState(ruleId), soldQty: 0, orderSeq: 1 });
  const report: BrokerOrder = { id: 'sim-short', clientOrderId, symbol: 'AAPL', side: 'sell', qty: 5, filledQty: 2, filledAvgPrice: 99, limitPrice: 99, status: 'filled', rawStatus: 'filled', submittedAt: t.clock.now() };
  t.broker.getOrderByClientId=async id=>id===clientOrderId?report:null;
  t.broker.setQuote('AAPL', 100, 100.02);
  await t.app.runner.tick();
  expect(t.app.store.getState(ruleId).soldQty).toBe(2);
  const stored=t.app.store.getOrder(clientOrderId)!;
  expect(stored.filledQty).toBe(2);
  expect(stored.status).toBe('unknown');
  expect(t.app.store.liveOrders(t.account.id).some(row=>row.clientOrderId===clientOrderId)).toBe(false);
  expect(sells(t.broker)).toHaveLength(0);
  const halted=t.app.store.db.prepare("SELECT halted FROM gate_mandates WHERE account_id=? AND status='active'").get(t.account.id) as {halted:number}|undefined;
  expect(halted?.halted).toBe(1);
  await t.app.runner.tick();
  expect(t.app.store.getState(ruleId).soldQty).toBe(2);
  expect(sells(t.broker)).toHaveLength(0);
 });
});
