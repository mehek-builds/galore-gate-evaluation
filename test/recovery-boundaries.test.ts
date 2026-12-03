import {it,expect} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/app.js';
import {PaperBroker} from '../src/broker/paper.js';
import {DEFAULT_PARAMS} from '../src/config.js';
import {SimClock} from '../src/sim.js';

it.each(['dependency_before_allocation','allocated_before_send','accepted_before_ack','acknowledged_before_restart'] as const)('100 SQLite restart replays at %s',async boundary=>{
 const dir=mkdtempSync(join(tmpdir(),'gate-boundary-'));
 try{
  for(let round=0;round<100;round++){
   const clock=new SimClock(Date.parse('2026-12-07T15:00:00Z')),dbPath=join(dir,`${round}.sqlite`);
   const options={dbPath,env:{},now:clock.now,notifier:{},params:{...DEFAULT_PARAMS,hardFloorMaxStartDelayMs:0,slicePauseMinMs:0,slicePauseMaxMs:0}};
   let app=createApp(options);const broker=new PaperBroker(clock.now),account=app.store.createAccount({name:'restart'});app.overrides.set(account.id,broker);
   broker.setAsset('AAPL');broker.setQuote('AAPL',99.98,100);
   const mandate=app.gate.draft(account.id,{agents:['agent'],symbols:['AAPL'],maxQty:5,maxOrderUsd:500,maxExposureUsd:1000,maxRiskUsd:30,maxDailyLossUsd:100,maxEntriesPerDay:2,maxEntriesPerSymbol:2,maxPriceDeviationPct:1,expiresAt:clock.now()+86400000,resizeDown:false,minRetainedPct:25,syntheticProtectionAccepted:true,protectionSessions:['regular']});
   app.gate.sign(account.id,mandate.mandateId,mandate.cardHash,'member','member');
   const intent={mandateId:mandate.mandateId,eventId:'one-target',symbol:'AAPL',qty:5,limitPrice:100,softLine:99,stopPrice:98,floorMin:97,validUntil:clock.now()+60000};
   const real=broker.submitLimitBuy.bind(broker);let attempts=0;
   broker.submitLimitBuy=async request=>{attempts++;if(boundary==='allocated_before_send')throw new Error('worker failed before external acceptance');const order=await real(request);if(boundary==='accepted_before_ack')throw new Error('lost acknowledgement');return order;};
   if(boundary==='dependency_before_allocation')broker.failNext('getPositions');
   const first=await app.gate.submit(account.id,'agent',intent);
   if(boundary==='dependency_before_allocation')expect(app.gate.status(account.id).entries).toHaveLength(0);
   else expect(app.gate.status(account.id).entries).toHaveLength(1);
   app.store.close();app=createApp(options);app.overrides.set(account.id,broker);
   try{
    await app.gate.reconcile(account.id);broker.submitLimitBuy=async request=>{attempts++;return real(request);};
    const repeated=await app.gate.submit(account.id,'agent',intent);
    if(boundary==='allocated_before_send'){
     expect(first.status).toBe('unknown');expect(repeated.reason).toBe('EVENT_ALREADY_ALLOCATED');
     expect((await app.gate.submit(account.id,'agent',{...intent,eventId:'new-id'})).reason).toBe('PRIOR_SUBMISSION_UNRESOLVED');
     expect(attempts).toBe(1);expect(broker.positions.has('AAPL')).toBe(false);
    }else{
     expect(attempts).toBe(1);expect(broker.positions.get('AAPL')?.qty).toBe(5);
     const entry=app.gate.status(account.id).entries[0] as Record<string,unknown>;
     expect(app.store.getRule(String(entry.rule_id))?.status).toBe('active');
     clock.advance(5000);broker.setQuote('AAPL',97.5,97.6);await app.runner.tick();
     expect(app.store.getState(String(entry.rule_id)).soldQty).toBe(5);expect(broker.positions.has('AAPL')).toBe(false);
    }
   }finally{app.store.close();}
  }
 }finally{rmSync(dir,{recursive:true,force:true});}
},30000);
