import {it,expect} from 'vitest';
import {createApp} from '../src/app.js';
import {PaperBroker} from '../src/broker/paper.js';
import {DEFAULT_PARAMS} from '../src/config.js';
import {SimClock} from '../src/sim.js';
import {BrokerError} from '../src/broker/types.js';
import {parseProtection} from '../src/parser.js';
function setup(){
 const clock=new SimClock(Date.parse('2026-12-07T15:00:00Z')),app=createApp({env:{},now:clock.now,notifier:{},params:{...DEFAULT_PARAMS,hardFloorMaxStartDelayMs:0,triggerJitterMaxPct:0,slicePauseMinMs:0,slicePauseMaxMs:0}});
 const add=async(name:string,qty=5,protectionExpiresInDays=90)=>{
  const account=app.store.createAccount({name}),broker=new PaperBroker(clock.now);app.overrides.set(account.id,broker);broker.setAsset('AAPL');broker.setQuote('AAPL',99.98,100);
  const mandate=app.gate.draft(account.id,{agents:[name],symbols:['AAPL'],maxQty:30,maxOrderUsd:5000,maxExposureUsd:5000,maxRiskUsd:200,maxDailyLossUsd:1000,maxEntriesPerDay:10,maxEntriesPerSymbol:10,maxPriceDeviationPct:1,expiresAt:clock.now()+7*86400000,resizeDown:false,minRetainedPct:25,syntheticProtectionAccepted:true,protectionSessions:['regular'],protectionExpiresInDays});
  app.gate.sign(account.id,mandate.mandateId,mandate.cardHash,'member','member');
  const intent={mandateId:mandate.mandateId,eventId:'entry',symbol:'AAPL',qty,limitPrice:100,softLine:99,stopPrice:98,floorMin:97,validUntil:clock.now()+60000},entry=await app.gate.submit(account.id,name,intent);expect(entry.status).toBe('filled');
  return {account,broker,entry,intent,exit:(q?:number)=>app.gate.requestOwnedExit(account.id,name,entry.clientOrderId!,q)};
 };
 return {clock,app,add};
}
it('R71: 200 oversized or doubled copier closes never flip an account short; valid owned exits still fill',async()=>{
 for(let n=0;n<200;n++){
  const t=setup(),a=await t.add('agent'),requested=5+(n%11);
  if(requested>5)expect(()=>a.exit(requested)).toThrow(/REDUCTION_EXCEEDS/);else a.exit(requested);
  if(requested>5)a.exit(5);
  await t.app.runner.tick();expect(a.broker.positions.has('AAPL')).toBe(false);expect(t.app.store.getState(a.entry.ruleId!).soldQty).toBe(5);
  expect(a.broker.calls.filter(c=>c.method==='submitLimitSell').every(c=>(c.args as {qty:number}).qty<=5)).toBe(true);t.app.store.close();
 }
},30000);
it('R72: 100 partial or dropped exits leave no silent remainder after the ten-second confirmation deadline',async()=>{
 for(let n=0;n<100;n++){
  const t=setup(),a=await t.add('agent');a.exit();
  if(n%2===0)a.broker.submitLimitSell=async()=>{throw new Error('dropped exit; no acknowledgement');};
  else a.broker.setQuote('AAPL',99.98,100,{bidSize:1});
  await t.app.runner.tick();t.clock.advance(10000);a.broker.setQuote('AAPL',99.98,100,{bidSize:0});await t.app.runner.tick();
  const incident=t.app.gate.status(a.account.id).incidents.find(r=>r.kind==='exit_incomplete');
  expect(incident,`round ${n}`).toBeDefined();expect(JSON.parse(String(incident!.delivery))).toMatchObject({dashboard:'persisted'});
  expect(t.app.gate.status(a.account.id).mandates[0]).toMatchObject({halted:1});expect(t.app.store.getRule(a.entry.ruleId!)?.status).toBe('active');
  expect(a.broker.positions.get('AAPL')?.qty).toBeGreaterThan(0);t.app.store.close();
 }
},30000);
it('an owned partial reduction completes its exact target and leaves the rest protected without a false timeout',async()=>{
 const t=setup(),a=await t.add('agent');a.exit(2);await t.app.runner.tick();t.clock.advance(5000);a.broker.setQuote('AAPL',99.98,100);await t.app.runner.tick();
 t.clock.advance(10000);a.broker.setQuote('AAPL',99.98,100);await t.app.runner.tick();expect(a.broker.positions.get('AAPL')?.qty).toBe(3);expect(t.app.store.getRule(a.entry.ruleId!)?.status).toBe('active');expect(t.app.gate.status(a.account.id).incidents.filter(r=>r.kind==='exit_incomplete')).toHaveLength(0);
});
it('R72: two definitive failed exit sends pause new risk and retain a durable remainder alert',async()=>{
 const t=setup(),a=await t.add('agent');a.exit();a.broker.submitLimitSell=async()=>{throw new BrokerError('definitively rejected',422);};
 await t.app.runner.tick();t.clock.advance(31000);a.broker.setQuote('AAPL',99.98,100);await t.app.runner.tick();
 const alert=t.app.gate.status(a.account.id).incidents.find(r=>r.kind==='exit_incomplete')!;expect(JSON.parse(String(alert.details))).toMatchObject({failedAttempts:2,remainingOwnedQty:5});expect(t.app.store.getRule(a.entry.ruleId!)?.status).toBe('active');
});
it('R72: failed notification delivery remains visible and the configured fallback is attempted',async()=>{
 const t=setup(),a=await t.add('agent');
 const {LifecycleWatch}=await import('../src/lifecycle.js');let fallback=0;
 // The normal member account update path supplies delivery destinations.
 t.app.store.db.prepare('UPDATE accounts SET email=?,phone=? WHERE id=?').run('fixture@example.test','+15555550100',a.account.id);
 const watch=new LifecycleWatch(t.app.store,t.app.gate,t.app.brokerFor,t.clock.now,{email:async()=>{throw new Error('email unavailable');},sms:async()=>{fallback++;}});
 await watch.alert(a.account.id,a.entry.ruleId!,'exit_incomplete',{remaining:5});
 await watch.flushDeliveries();
 const alert=t.app.gate.status(a.account.id).incidents[0]!;expect(JSON.parse(String(alert.delivery))).toMatchObject({dashboard:'persisted',email:'failed: email unavailable',sms:'sent'});expect(fallback).toBe(1);
});
it('R74: known connection expiry reached during dependency reads fences the final send',async()=>{
 const t=setup(),a=await t.add('agent'),expiresAt=t.clock.now()+10;
 a.broker.getConnectionHealth=async()=>({connected:true,expiresAt,expiryKnown:true});const real=a.broker.getLatestQuotes.bind(a.broker);a.broker.getLatestQuotes=async(symbols,session)=>{t.clock.advance(20);return real(symbols,session);}; // quotes are read after the parallel health check
 const r=await t.app.gate.submit(a.account.id,'agent',{...a.intent,qty:4,eventId:'expiry-race'});expect(r.reason).toBe('BROKER_EXPIRED_AT_SEND');expect(a.broker.calls.filter(c=>c.method==='submitLimitBuy')).toHaveLength(1);
});
it('R73/R74: one stalled account connection does not delay an independent account protective exit',async()=>{
 const t=setup(),stalled=await t.add('stalled'),healthy=await t.add('healthy');healthy.exit();
 let release!:()=>void,entered!:()=>void,sold!:()=>void;const barrier=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r),done=new Promise<void>(r=>sold=r);
 stalled.broker.getConnectionHealth=async()=>{entered();await barrier;return {connected:true,expiresAt:null,expiryKnown:true};};
 const real=healthy.broker.submitLimitSell.bind(healthy.broker);healthy.broker.submitLimitSell=async request=>{const result=await real(request);sold();return result;};
 const tick=t.app.runner.tick();try{await started;await done;expect(healthy.broker.positions.has('AAPL')).toBe(false);}finally{release();await tick;}
});
it('R73: every account signs; excess follower exposure is reduced, missed entries are never chased, and second divergence pauses entries',async()=>{
 const t=setup(),lead=await t.add('lead'),one=await t.add('one',10),two=await t.add('two');
 const d=t.app.copies.draft(lead.account.id,{leaderEntry:lead.entry.clientOrderId,followers:[{accountId:one.account.id,entryId:one.entry.clientOrderId,ratio:1},{accountId:two.account.id,entryId:two.entry.clientOrderId,ratio:1}],expiresAt:t.clock.now()+86400000,policy:'reduce_confirmed_excess_only_never_chase_missing_entries'});
 expect(()=>t.app.copies.sign(one.account.id,d.groupId,d.cardHash,'agent','agent')).toThrow(/member/);
 for(const a of [lead,one])t.app.copies.sign(a.account.id,d.groupId,d.cardHash,'member','member');
 await t.app.copies.tick(lead.account.id);expect(t.app.store.getState(one.entry.ruleId!).selling).toBeNull();
 t.app.copies.sign(two.account.id,d.groupId,d.cardHash,'member','member');await t.app.runner.tick();t.clock.advance(5000);for(const a of [lead,one,two])a.broker.setQuote('AAPL',99.98,100);await t.app.runner.tick();
 expect(one.broker.positions.get('AAPL')?.qty).toBe(5);expect(two.broker.positions.get('AAPL')?.qty).toBe(5);
 lead.exit(1);t.clock.advance(5000);for(const a of [lead,one,two])a.broker.setQuote('AAPL',99.98,100);await t.app.runner.tick();t.clock.advance(5000);for(const a of [lead,one,two])a.broker.setQuote('AAPL',99.98,100);await t.app.runner.tick();
 expect(one.broker.positions.get('AAPL')?.qty).toBe(4);expect(t.app.gate.status(one.account.id).mandates[0]).toMatchObject({halted:1});
 const buysBefore=two.broker.calls.filter(c=>c.method==='submitLimitBuy').length;
 const missing=t.app.copies.draft(lead.account.id,{leaderEntry:lead.entry.clientOrderId,followers:[{accountId:two.account.id,entryId:null,ratio:1}],expiresAt:t.clock.now()+86400000,policy:'reduce_confirmed_excess_only_never_chase_missing_entries'});
 for(const a of [lead,two])t.app.copies.sign(a.account.id,missing.groupId,missing.cardHash,'member','member');await t.app.copies.tick(lead.account.id);
 expect(two.broker.calls.filter(c=>c.method==='submitLimitBuy')).toHaveLength(buysBefore);expect(t.app.gate.status(two.account.id).incidents.some(r=>r.kind==='copy_divergence')).toBe(true);
});
it('R74: known expiry warns ahead of time, disconnected new entries hold, and retained exits resume after reconnect',async()=>{
 const t=setup(),a=await t.add('agent');let connected=true,expiry=t.clock.now()+25*3600000;
 a.broker.getConnectionHealth=async()=>({connected,expiresAt:expiry,expiryKnown:true});await t.app.lifecycle.connection(a.account.id);
 expect(t.app.gate.status(a.account.id).incidents.some(r=>r.kind==='broker_connection_expiring')).toBe(true);
 connected=false;const held=await t.app.gate.submit(a.account.id,'agent',{...a.intent,qty:4,eventId:'disconnected',validUntil:t.clock.now()+60000});expect(held.reason).toBe('BROKER_DISCONNECTED_OR_EXPIRED');
 a.exit();a.broker.failNext('getLatestQuotes');t.clock.advance(60000);await t.app.runner.tick();expect(t.app.store.getRule(a.entry.ruleId!)?.status).toBe('active');
 connected=true;t.clock.advance(5000);a.broker.setQuote('AAPL',99.98,100);await t.app.runner.tick();expect(a.broker.positions.has('AAPL')).toBe(false);expect(t.app.gate.status(a.account.id).incidents.find(r=>r.kind==='broker_disconnected')?.resolved_at).not.toBeNull();
});
it('R46: quiet held shares receive an advance protection-expiry warning and a persistent unprotected-remainder alert at expiry',async()=>{
 const t=setup(),a=await t.add('agent',5,1),closed=await t.add('closing',5,1);await t.app.runner.tick();expect(t.app.gate.status(a.account.id).incidents.some(r=>r.kind==='protection_expiring')).toBe(true);
 closed.exit();await t.app.runner.tick();expect(t.app.gate.status(closed.account.id).incidents.find(r=>r.kind==='protection_expiring')?.resolved_at).not.toBeNull();
 t.clock.advance(86400000);a.broker.setQuote('AAPL',99.98,100);await t.app.runner.tick();
 expect(t.app.gate.status(a.account.id).incidents.some(r=>r.kind==='protection_expired')).toBe(true);expect(t.app.gate.status(a.account.id).mandates[0]).toMatchObject({halted:1});expect(a.broker.positions.get('AAPL')?.qty).toBe(5);
 expect(t.app.gate.status(a.account.id).incidents.find(r=>r.kind==='protection_expiring')?.resolved_at).not.toBeNull();
});
it('Greptile: an owned close requested outside its sessions resumes at the next allowed session above stop levels',async()=>{
 const t=setup(),a=await t.add('agent');t.clock.advance(11*3600000);a.exit();await t.app.runner.tick();expect(a.broker.positions.get('AAPL')?.qty).toBe(5);
 t.clock.advance(13*3600000);a.broker.setQuote('AAPL',99.98,100);await t.app.runner.tick();expect(a.broker.positions.has('AAPL')).toBe(false);
});
it('Greptile: repeated copy reductions retain the original deadline and alert a persistent dropped close',async()=>{
 const t=setup(),lead=await t.add('lead'),follower=await t.add('follower');
 const d=t.app.copies.draft(lead.account.id,{leaderEntry:lead.entry.clientOrderId,followers:[{accountId:follower.account.id,entryId:follower.entry.clientOrderId,ratio:1}],expiresAt:t.clock.now()+86400000,policy:'reduce_confirmed_excess_only_never_chase_missing_entries'});
 for(const a of [lead,follower])t.app.copies.sign(a.account.id,d.groupId,d.cardHash,'member','member');
 follower.broker.submitLimitSell=async()=>{throw new Error('dropped follower close');};lead.exit();await t.app.runner.tick();const started=t.app.store.getState(follower.entry.ruleId!).sellingSince;
 for(let n=0;n<3;n++){t.clock.advance(5000);for(const a of [lead,follower])a.broker.setQuote('AAPL',99.98,100);await t.app.runner.tick();}
 expect(t.app.store.getState(follower.entry.ruleId!).sellingSince).toBe(started);expect(t.app.gate.status(follower.account.id).incidents.some(r=>r.kind==='exit_incomplete')).toBe(true);
});
it('Greptile: an expiry alert with a stalled email provider cannot delay the account protective sell',async()=>{
 const t=setup(),a=await t.add('agent');t.app.store.db.prepare('UPDATE accounts SET email=? WHERE id=?').run('fixture@example.test',a.account.id);
 let release!:()=>void;const blocked=new Promise<void>(r=>release=r);const {LifecycleWatch}=await import('../src/lifecycle.js');
 // Replace only this app's lifecycle notifier, retaining its runner wiring.
 Object.assign(t.app.lifecycle,{notifier:{email:async()=>blocked}});
 a.broker.getConnectionHealth=async()=>({connected:true,expiresAt:t.clock.now()+25*3600000,expiryKnown:true});a.exit();
 const tick=t.app.runner.tick();let completed=false;try{completed=await Promise.race([tick.then(()=>true),new Promise<boolean>(r=>setTimeout(()=>r(false),50))]);}finally{release();await tick;}
 expect(completed).toBe(true);expect(a.broker.positions.has('AAPL')).toBe(false);
});
it('Greptile: every explicit partial text field must agree with structured values even without a complete text-only rule',()=>{
 const r=parseProtection({text:'protect NVDA below 160',softLine:165,hardFloor:150},{positions:{NVDA:20},prices:{NVDA:170},jitterSeed:'partial-conflict'});expect(r.ok).toBe(false);
});
it('Greptile: notification outbox enforces a deadline, records failure and attempts fallback independently of trading',async()=>{
 const t=setup(),a=await t.add('agent');t.app.store.db.prepare('UPDATE accounts SET email=?,phone=? WHERE id=?').run('fixture@example.test','+15555550100',a.account.id);
 const {LifecycleWatch}=await import('../src/lifecycle.js');let calls=0,fallback=0,aborted:AbortSignal|undefined;
 const watch=new LifecycleWatch(t.app.store,t.app.gate,t.app.brokerFor,t.clock.now,{email:async(_to,_subject,_html,_text,signal)=>{calls++;aborted=signal;await new Promise<void>(()=>{});},sms:async()=>{fallback++;}},5);
 await watch.alert(a.account.id,a.entry.ruleId!,'exit_incomplete',{remaining:5});expect(calls).toBe(0);
 await watch.flushDeliveries();expect(aborted?.aborted).toBe(true);expect(fallback).toBe(1);
 const incident=t.app.gate.status(a.account.id).incidents[0]!;expect(JSON.parse(String(incident.delivery))).toMatchObject({email:'failed: notification delivery deadline exceeded',sms:'sent',status:'retry_pending'});
 await watch.alert(a.account.id,a.entry.ruleId!,'exit_incomplete',{remaining:5});await watch.flushDeliveries();expect(fallback).toBe(1);
 t.app.store.db.prepare('UPDATE gate_incidents SET resolved_at=? WHERE id=?').run(t.clock.now(),String(incident.id));
 await watch.alert(a.account.id,a.entry.ruleId!,'exit_incomplete',{remaining:3});await watch.flushDeliveries();expect(fallback).toBe(2);
});
it.each([
 {text:'protect NVDA hard floor 150',softLine:160,hardFloor:155},
 {text:'protect NVDA lowest price 140',softLine:160,hardFloor:150,floorMin:145},
 {text:'protect 5 NVDA',qty:10,softLine:160,hardFloor:150},
 {text:'protect all NVDA',qty:5,softLine:160,hardFloor:150},
 {text:'protect NVDA overnight only',sessions:['pre_market' as const],softLine:160,hardFloor:150},
 {text:'protect NVDA for 2 days',expiresInDays:3,softLine:160,hardFloor:150},
 {text:'protect NVDA careful',preset:'balanced' as const},
])('Greptile: partial explicit fields cannot be overridden: %j',input=>{
 expect(parseProtection(input,{positions:{NVDA:20},prices:{NVDA:170},jitterSeed:'field-conflicts'}).ok).toBe(false);
});
it('Greptile: agreeing partial text and structured completion still produces a valid rule',()=>{
 expect(parseProtection({text:'protect NVDA below 160',softLine:160,hardFloor:150},{positions:{NVDA:20},prices:{NVDA:170},jitterSeed:'agree'}).ok).toBe(true);
});
