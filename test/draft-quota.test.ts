import {it,expect} from 'vitest';
import {createApp} from '../src/app.js';
import {PaperBroker} from '../src/broker/paper.js';
import {SimClock} from '../src/sim.js';
import {DEFAULT_PARAMS} from '../src/config.js';
import {discardDraft} from '../src/draft-quota.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
function setup(dbPath?:string){
 const clock=new SimClock(Date.parse('2026-12-07T15:00:00Z')),app=createApp({dbPath,env:{},now:clock.now,notifier:{},params:{...DEFAULT_PARAMS,hardFloorMaxStartDelayMs:0,slicePauseMinMs:0,slicePauseMaxMs:0}}),broker=new PaperBroker(clock.now),a=app.store.createAccount({name:'quota'});app.overrides.set(a.id,broker);broker.setAsset('AAPL');broker.setQuote('AAPL',99.98,100);
 const card={agents:['agent'],symbols:['AAPL'],maxQty:10,maxOrderUsd:1000,maxExposureUsd:2000,maxRiskUsd:100,maxDailyLossUsd:1000,maxEntriesPerDay:10,maxEntriesPerSymbol:10,maxPriceDeviationPct:1,expiresAt:clock.now()+90*86400000,resizeDown:false,minRetainedPct:25,syntheticProtectionAccepted:true as const,protectionSessions:['regular' as const]};
 const m=app.gate.draft(a.id,card);app.gate.sign(a.id,m.mandateId,m.cardHash,'member','member');
 const intent={mandateId:m.mandateId,eventId:'one',symbol:'AAPL',qty:5,limitPrice:100,softLine:99,stopPrice:98,floorMin:97,validUntil:clock.now()+60000};
 return{app,clock,broker,a,card,m,intent};
}
it('Greptile: one shared account quota bounds all four draft paths while valid entries and exits continue',async()=>{
 const t=setup(),entry=await t.app.gate.submit(t.a.id,'agent',t.intent);let created=0;
 const calls=[()=>t.app.gate.draft(t.a.id,t.card),()=>t.app.reviews.create(t.a.id,'agent',t.m.mandateId,'Buy AAPL after clarification'),()=>t.app.automations.draft(t.a.id,'agent',t.m.mandateId,{template:{symbol:'AAPL',qty:1,limitPrice:100,softLine:99,stopPrice:98,floorMin:97},expiresAt:t.clock.now()+86400000,maxOccurrences:1,condition:{kind:'price_below',threshold:95,holdMs:0}}),()=>t.app.copies.draft(t.a.id,{leaderEntry:entry.clientOrderId,followers:[{accountId:'pending-follower',entryId:null,ratio:1}],expiresAt:t.clock.now()+86400000,policy:'reduce_confirmed_excess_only_never_chase_missing_entries'})];
 for(let n=0;n<100;n++)try{calls[n%4]!();created++;}catch(e){expect(String(e)).toContain('DRAFT_RATE_LIMIT');}
 expect(created).toBe(9);expect(t.app.gate.status(t.a.id).draftLimits.budget).toMatchObject({minute_count:10});
 const partial=t.app.copies.list(t.a.id)[0]!;t.app.copies.sign(t.a.id,String(partial.id),String(partial.card_hash),'member','member');
 expect(()=>discardDraft(t.app.store,t.a.id,'copy',String(partial.id),'member','member',t.clock.now())).toThrow(/signed/);
 expect((await t.app.gate.submit(t.a.id,'agent',{...t.intent,qty:4,eventId:'valid-after-flood'})).status).toBe('filled');
 t.app.gate.requestOwnedExit(t.a.id,'agent',entry.clientOrderId!);await t.app.runner.tick();expect(t.app.store.getState(entry.ruleId!).soldQty).toBe(5);expect(t.broker.positions.get('AAPL')?.qty).toBe(4);
});
it('Greptile: daily and pending draft bounds survive time windows; only members can discard unsigned records and quotas do not reset',()=>{
 const t=setup();let first:string|undefined,dailyHeld=false,pendingHeld=false;
 for(let day=0;day<3;day++){
  if(day)t.clock.advance(86400000);
  for(let n=0;n<45;n++){t.clock.advance(61000);try{first??=t.app.gate.draft(t.a.id,t.card).mandateId;if(first)t.app.gate.draft(t.a.id,t.card);}catch(e){dailyHeld ||= String(e).includes('DRAFT_DAILY_LIMIT');pendingHeld ||= String(e).includes('DRAFT_PENDING_LIMIT');}}
 }
 expect(dailyHeld).toBe(true);expect(pendingHeld).toBe(true);
 expect(t.app.store.db.prepare("SELECT COUNT(*) AS n FROM gate_mandates WHERE account_id=? AND status='pending'").get(t.a.id)?.n).toBe(100);
 expect(()=>discardDraft(t.app.store,t.a.id,'mandate',first!,'agent','agent',t.clock.now())).toThrow(/member/);
 const before=t.app.gate.status(t.a.id).draftLimits.budget?.day_count;discardDraft(t.app.store,t.a.id,'mandate',first!,'member','member',t.clock.now());expect(t.app.gate.status(t.a.id).draftLimits.budget?.day_count).toBe(before);
 expect(()=>discardDraft(t.app.store,t.a.id,'mandate',t.m.mandateId,'member','member',t.clock.now())).toThrow(/unsigned/);
});
it('Greptile: draft rate usage persists across a real SQLite restart',()=>{
 const dir=mkdtempSync(join(tmpdir(),'draft-quota-')),db=join(dir,'state.sqlite');
 try{const t=setup(db);for(let n=0;n<9;n++)t.app.gate.draft(t.a.id,t.card);t.app.store.close();const reopened=createApp({dbPath:db,env:{},now:t.clock.now,notifier:{}});try{expect(()=>reopened.gate.draft(t.a.id,t.card)).toThrow(/DRAFT_RATE_LIMIT/);}finally{reopened.store.close();}}
 finally{rmSync(dir,{recursive:true,force:true});}
});
