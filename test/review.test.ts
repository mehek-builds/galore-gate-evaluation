import {expect,it} from 'vitest';
import {createApp} from '../src/app.js';
import {PaperBroker} from '../src/broker/paper.js';
import {SimClock} from '../src/sim.js';
function setup(){
 const clock=new SimClock(Date.parse('2026-12-07T15:00:00Z')),app=createApp({env:{},now:clock.now,notifier:{}}),broker=new PaperBroker(clock.now);
 const account=app.store.createAccount({name:'review-test'});app.overrides.set(account.id,broker);broker.setAsset('AAPL');broker.setQuote('AAPL',99.98,100);
 const mandate=app.gate.draft(account.id,{agents:['agent-A'],symbols:['AAPL'],maxQty:10,maxOrderUsd:1000,maxExposureUsd:2000,maxRiskUsd:40,maxDailyLossUsd:100,maxEntriesPerDay:10,maxEntriesPerSymbol:2,maxPriceDeviationPct:1,expiresAt:clock.now()+86400000,resizeDown:false,minRetainedPct:25,syntheticProtectionAccepted:true,protectionSessions:['regular','overnight']});
 app.gate.sign(account.id,mandate.mandateId,mandate.cardHash,'human','member');
 const start=()=>app.reviews.create(account.id,'agent-A',mandate.mandateId,'Buy five dollars or five shares of AAPL?') as {reviewId:string};
 const answers={symbol:'AAPL',qty:5,limitPrice:100,softLine:99,stopPrice:98,floorMin:97,interpretation:'Buy five shares now with the shown limit and protection.',executionMode:'immediate_single_order',conditionDisposition:'no_condition'};
 return{clock,app,broker,account,mandate,start,answers};
}
it('ambiguous words persist missing questions without creating orders',()=>{const t=setup(),r=t.start(),view=t.app.reviews.get(t.account.id,'agent-A',r.reviewId);expect(view.missing).toContain('symbol');expect(view.ready).toBe(false);expect(t.broker.orders.size).toBe(0);});
it('resolved exact interpretation needs a member signature and executes through the real Gate once',async()=>{
 const t=setup(),r=t.start(),view=t.app.reviews.answer(t.account.id,'agent-A',r.reviewId,t.answers);
 expect(view.ready).toBe(true);expect(()=>t.app.reviews.confirm(t.account.id,'agent-A',r.reviewId,view.cardHash,'agent')).toThrow(/authenticated member/);
 t.app.reviews.confirm(t.account.id,'human',r.reviewId,view.cardHash,'member');
 const results=await Promise.all([t.app.reviews.execute(t.account.id,'agent-A',r.reviewId),t.app.reviews.execute(t.account.id,'agent-A',r.reviewId)]);
 expect(results.filter(x=>x.outcome==='PASS')).toHaveLength(1);expect(t.broker.calls.filter(c=>c.method==='submitLimitBuy')).toHaveLength(1);
});
it('changed units invalidate a previously displayed review hash',()=>{
 const t=setup(),r=t.start(),v=t.app.reviews.answer(t.account.id,'agent-A',r.reviewId,t.answers);
 t.app.reviews.answer(t.account.id,'agent-A',r.reviewId,{notionalUsd:500});expect(()=>t.app.reviews.confirm(t.account.id,'human',r.reviewId,v.cardHash,'member')).toThrow(/exact ready/);
});
it('review signature cannot override a signed quantity cap',async()=>{
 const t=setup(),r=t.start(),v=t.app.reviews.answer(t.account.id,'agent-A',r.reviewId,{...t.answers,qty:100});t.app.reviews.confirm(t.account.id,'human',r.reviewId,v.cardHash,'member');
 expect((await t.app.reviews.execute(t.account.id,'agent-A',r.reviewId)).reason).toBe('SIZE_OR_RISK_LIMIT');expect(t.broker.orders.size).toBe(0);
});
it('cross-tenant and cross-agent review access reject',()=>{
 const t=setup(),r=t.start(),other=t.app.store.createAccount({name:'other'});
 expect(()=>t.app.reviews.get(other.id,'agent-A',r.reviewId)).toThrow();expect(()=>t.app.reviews.get(t.account.id,'agent-B',r.reviewId)).toThrow();
});
it('expiry and revoked entry authority are rechecked after confirmation',async()=>{
 const t=setup(),r=t.start(),v=t.app.reviews.answer(t.account.id,'agent-A',r.reviewId,t.answers);t.app.reviews.confirm(t.account.id,'human',r.reviewId,v.cardHash,'member');
 t.app.gate.halt(t.account.id);expect((await t.app.reviews.execute(t.account.id,'agent-A',r.reviewId)).reason).toBe('ENTRIES_HALTED');
 t.clock.advance(31*60000);await expect(t.app.reviews.execute(t.account.id,'agent-A',r.reviewId)).rejects.toThrow(/current review/);
});
it('a signed review cannot be edited by its agent',()=>{
 const t=setup(),r=t.start(),v=t.app.reviews.answer(t.account.id,'agent-A',r.reviewId,t.answers);t.app.reviews.confirm(t.account.id,'human',r.reviewId,v.cardHash,'member');
 expect(()=>t.app.reviews.answer(t.account.id,'agent-A',r.reviewId,{qty:6})).toThrow(/signed/);
});
it('free-text conditions are not silently represented as future automated rules',()=>{
 const t=setup(),r=t.start(),v=t.app.reviews.answer(t.account.id,'agent-A',r.reviewId,{symbol:'AAPL',qty:5,limitPrice:100,softLine:99,stopPrice:98,floorMin:97,interpretation:'If earnings miss, buy.'});expect(v.ready).toBe(false);expect(v.card.note).toMatch(/does not automate future/);
});

it('a review on a revoked permission cannot be confirmed, and two confirmed identical reviews both run',async()=>{
 const t=setup(),r=t.start(),v=t.app.reviews.answer(t.account.id,'agent-A',r.reviewId,t.answers);
 const r2=t.start(),v2=t.app.reviews.answer(t.account.id,'agent-A',r2.reviewId,t.answers);
 t.app.reviews.confirm(t.account.id,'human',r.reviewId,v.cardHash,'member');t.app.reviews.confirm(t.account.id,'human',r2.reviewId,v2.cardHash,'member');
 expect((await t.app.reviews.execute(t.account.id,'agent-A',r.reviewId)).outcome).toBe('PASS');
 expect((await t.app.reviews.execute(t.account.id,'agent-A',r2.reviewId)).outcome).toBe('PASS'); // the member confirmed each order, so no duplicate hold
 const r3=t.start(),v3=t.app.reviews.answer(t.account.id,'agent-A',r3.reviewId,{...t.answers,qty:1});
 t.app.gate.revokeMandate(t.account.id,t.mandate.mandateId,'human','member');
 expect(()=>t.app.reviews.confirm(t.account.id,'human',r3.reviewId,v3.cardHash,'member')).toThrow(/not active/);
});
