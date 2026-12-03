import {expect,it} from 'vitest';
import {createApp} from '../src/app.js';
import {PaperBroker} from '../src/broker/paper.js';
import {DEFAULT_PARAMS} from '../src/config.js';
import {SimClock} from '../src/sim.js';
import {localOccurrence} from '../src/zoned-time.js';
function setup(){
 const clock=new SimClock(Date.parse('2026-12-07T15:00:00Z')),app=createApp({env:{},now:clock.now,notifier:{},params:{...DEFAULT_PARAMS,hardFloorMaxStartDelayMs:0,slicePauseMinMs:0,slicePauseMaxMs:0}}),broker=new PaperBroker(clock.now);
 const account=app.store.createAccount({name:'auto-test'});app.overrides.set(account.id,broker);broker.setAsset('AAPL');broker.setQuote('AAPL',99.98,100);
 const mandate=app.gate.draft(account.id,{agents:['agent-A'],symbols:['AAPL'],maxQty:10,maxOrderUsd:1000,maxExposureUsd:5000,maxRiskUsd:100,maxDailyLossUsd:1000,maxEntriesPerDay:10,maxEntriesPerSymbol:10,maxPriceDeviationPct:2,expiresAt:clock.now()+7*86400000,resizeDown:false,minRetainedPct:25,syntheticProtectionAccepted:true,protectionSessions:['regular','overnight'],signalMode:'signed_automation'});
 app.gate.sign(account.id,mandate.mandateId,mandate.cardHash,'human','member');
 const template={symbol:'AAPL',qty:5,limitPrice:95,softLine:92,stopPrice:90,floorMin:88};
 const rule={template,expiresAt:clock.now()+86400000,maxOccurrences:1,condition:{kind:'price_below',threshold:95,holdMs:0}};
 const draft=(raw:unknown=rule)=>app.automations.draft(account.id,'agent-A',mandate.mandateId,raw);
 const sign=(d:ReturnType<typeof draft>)=>app.automations.sign(account.id,d.automationId,d.cardHash,'human','member');
 return{clock,app,broker,account,mandate,template,rule,draft,sign};
}
const buys=(b:PaperBroker)=>b.calls.filter(c=>c.method==='submitLimitBuy');
it('unsigned conditional rule and a false predicate never send',async()=>{const t=setup(),d=t.draft();await t.app.runner.tick();expect(buys(t.broker)).toHaveLength(0);t.sign(d);await t.app.runner.tick();expect(buys(t.broker)).toHaveLength(0);});
it('multiple false watchers share one broker quote read and halted entry rules use none',async()=>{
 const t=setup();for(let n=0;n<20;n++){if(n>0&&n%8===0){t.clock.advance(60000);t.broker.setQuote('AAPL',99.98,100);}t.sign(t.draft());}
 const extra=t.draft();expect(()=>t.sign(extra)).toThrow(/limit/);
 await t.app.automations.tick(t.account.id);expect(t.broker.calls.filter(c=>c.method==='getLatestQuotes')).toHaveLength(1);
 t.app.gate.halt(t.account.id);await t.app.automations.tick(t.account.id);expect(t.broker.calls.filter(c=>c.method==='getLatestQuotes')).toHaveLength(1);expect(buys(t.broker)).toHaveLength(0);
});
it('signed price condition works with no chat/model, once, and acquired shares get the correct exit',async()=>{
 const t=setup(),d=t.draft();t.sign(d);t.broker.setQuote('AAPL',93.98,94);
 await Promise.all([t.app.automations.tick(t.account.id),t.app.automations.tick(t.account.id)]);expect(buys(t.broker)).toHaveLength(1);expect(t.broker.positions.get('AAPL')?.qty).toBe(5);
 t.clock.advance(5000);t.broker.setQuote('AAPL',89,89.1);await t.app.runner.tick();expect(t.broker.positions.has('AAPL')).toBe(false);
});
it('an automation-only mandate cannot be bypassed by a direct agent order',async()=>{const t=setup();const r=await t.app.gate.submit(t.account.id,'agent-A',{...t.template,mandateId:t.mandate.mandateId,eventId:'forged',validUntil:t.clock.now()+60000});expect(r.reason).toBe('SIGNED_AUTOMATION_REQUIRED');expect(buys(t.broker)).toHaveLength(0);});
it('continuous hold excludes an unobserved monitor outage',async()=>{
 const t=setup(),d=t.draft({...t.rule,condition:{kind:'price_below',threshold:95,holdMs:60000}});t.sign(d);t.broker.setQuote('AAPL',93.98,94);await t.app.runner.tick();
 t.clock.advance(60000);t.broker.setQuote('AAPL',93.98,94);await t.app.runner.tick();expect(buys(t.broker)).toHaveLength(0);
 for(let n=0;n<12;n++){t.clock.advance(5000);t.broker.setQuote('AAPL',93.98,94);await t.app.runner.tick();}expect(buys(t.broker)).toHaveLength(1);
});
it('signed one-time schedule does not fire early or replay duplicate ticks',async()=>{
 const t=setup(),at=t.clock.now()+30000,d=t.draft({...t.rule,template:{...t.template,limitPrice:100},condition:{kind:'at_time',at,maxDelayMs:60000}});t.sign(d);await t.app.runner.tick();expect(buys(t.broker)).toHaveLength(0);
 t.clock.advance(30000);t.broker.setQuote('AAPL',99.98,100);await t.app.runner.tick();await t.app.runner.tick();expect(buys(t.broker)).toHaveLength(1);
});
it('expired schedule windows are not replayed after restart/downtime',async()=>{
 const t=setup(),d=t.draft({...t.rule,condition:{kind:'at_time',at:t.clock.now()+1000,maxDelayMs:1000}});t.sign(d);t.clock.advance(10000);t.broker.setQuote('AAPL',93.98,94);await t.app.runner.tick();expect(buys(t.broker)).toHaveLength(0);
});
it('daily local occurrence uses one stable event and supports owned-position scale-in',async()=>{
 const t=setup(),d=t.draft({...t.rule,maxOccurrences:2,expiresAt:t.clock.now()+3*86400000,template:{...t.template,limitPrice:100},condition:{kind:'daily',timeZone:'America/New_York',minuteOfDay:600,weekdays:[1,2,3,4,5],fold:'first',gap:'skip',maxDelayMs:60000}});t.sign(d);
 await t.app.runner.tick();await t.app.runner.tick();expect(buys(t.broker)).toHaveLength(1);
 t.clock.advance(86400000);t.broker.setQuote('AAPL',99.98,100);await t.app.runner.tick();expect(buys(t.broker)).toHaveLength(2);expect(t.broker.positions.get('AAPL')?.qty).toBe(10);
});
it('stopping an automation preserves already-created protection',async()=>{
 const t=setup(),d=t.draft();t.sign(d);t.broker.setQuote('AAPL',93.98,94);await t.app.runner.tick();t.app.automations.stop(t.account.id,d.automationId,'agent-A');
 const row=t.app.gate.status(t.account.id).entries[0] as Record<string,unknown>;expect(t.app.store.getRule(String(row.rule_id))?.status).toBe('active');
});
it('DST gap is skipped and first/second fold choices are explicit',()=>{
 expect(localOccurrence('2026-03-08',150,'America/New_York','first')).toBeNull();
 const a=localOccurrence('2026-11-01',90,'America/New_York','first')!,b=localOccurrence('2026-11-01',90,'America/New_York','second')!;expect(b-a).toBe(3600000);
});
