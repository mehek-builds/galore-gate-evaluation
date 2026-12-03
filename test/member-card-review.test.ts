import {it,expect} from 'vitest';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createApp} from '../src/app.js';
import {PaperBroker} from '../src/broker/paper.js';
import {createMcpServer} from '../src/mcp/server.js';
import {SimClock} from '../src/sim.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
function setup(dbPath?:string){
 const clock=new SimClock(Date.parse('2026-12-07T15:00:00Z')),app=createApp({dbPath,env:{},now:clock.now,notifier:{}}),account=app.store.createAccount({name:'member-visible-account'}),broker=new PaperBroker(clock.now);app.overrides.set(account.id,broker);
 const permissions={agents:['agent'],symbols:['MSFT'],maxQty:5,maxOrderUsd:500,maxExposureUsd:1000,maxRiskUsd:30,maxDailyLossUsd:100,maxEntriesPerDay:2,maxEntriesPerSymbol:2,maxPriceDeviationPct:1,expiresAt:clock.now()+86400000,resizeDown:false,minRetainedPct:25,syntheticProtectionAccepted:true as const,protectionSessions:['regular' as const]};
 const draft=app.gate.draft(account.id,permissions);
 return{clock,app,account,broker,permissions,draft};
}
it('Greptile: stored mandate cards and hashes are readable, with no broker credential disclosure',()=>{
 const t=setup(),view=t.app.gate.mandateView(t.account.id,t.draft.mandateId,'owner','member');
 expect(view.card).toMatchObject({symbols:['MSFT'],maxOrderUsd:500,maxDailyLossUsd:100});expect(view.cardHash).toBe(t.draft.cardHash);expect(view.integrityValid).toBe(true);expect(view.reviewToken).toBeTruthy();
 expect(t.app.gate.status(t.account.id).mandates[0]).toMatchObject({card_hash:t.draft.cardHash,card:{maxOrderUsd:500}});expect(JSON.stringify(view)).not.toContain('broker_binding');
});
it('a bare agent-supplied hash cannot authorize the member confirmation endpoint',()=>{
 const t=setup();expect(()=>t.app.gate.confirmMandate(t.account.id,t.draft.mandateId,t.draft.cardHash,'invented','owner','member')).toThrow(/MEMBER_CARD_READ_REQUIRED/);expect(t.app.gate.status(t.account.id).mandates[0]).toMatchObject({status:'pending'});
});
it('a view of a small card cannot authorize a substituted high-limit card',()=>{
 const t=setup(),small=t.app.gate.mandateView(t.account.id,t.draft.mandateId,'owner','member'),loose=t.app.gate.draft(t.account.id,{...t.permissions,maxQty:1000000,maxOrderUsd:1000000,maxExposureUsd:1000000,maxRiskUsd:1000000,maxDailyLossUsd:1000000});
 expect(()=>t.app.gate.confirmMandate(t.account.id,loose.mandateId,loose.cardHash,small.reviewToken!,'owner','member')).toThrow(/MEMBER_CARD_READ_REQUIRED/);
 const real=t.app.gate.mandateView(t.account.id,loose.mandateId,'owner','member');expect(real.card.maxOrderUsd).toBe(1000000);
});
it('agent reads never mint a member review token and cannot sign with a stolen member token',()=>{
 const t=setup();expect(t.app.gate.mandateView(t.account.id,t.draft.mandateId,'agent','agent').reviewToken).toBeUndefined();
 const view=t.app.gate.mandateView(t.account.id,t.draft.mandateId,'owner','member');expect(()=>t.app.gate.confirmMandate(t.account.id,t.draft.mandateId,t.draft.cardHash,view.reviewToken!,'agent','agent')).toThrow(/member/);
});
it('member card reviews are actor-bound, account-bound and expire',()=>{
 const t=setup(),v=t.app.gate.mandateView(t.account.id,t.draft.mandateId,'owner','member'),other=t.app.store.createAccount({name:'other'});
 expect(()=>t.app.gate.mandateView(other.id,t.draft.mandateId,'owner','member')).toThrow(/No such/);
 expect(()=>t.app.gate.confirmMandate(t.account.id,t.draft.mandateId,t.draft.cardHash,v.reviewToken!,'other-owner','member')).toThrow(/MEMBER_CARD_READ_REQUIRED/);
 expect(()=>t.app.gate.confirmMandate(other.id,t.draft.mandateId,t.draft.cardHash,v.reviewToken!,'owner','member')).toThrow(/MEMBER_CARD_READ_REQUIRED/);
 t.clock.advance(300001);expect(()=>t.app.gate.confirmMandate(t.account.id,t.draft.mandateId,t.draft.cardHash,v.reviewToken!,'owner','member')).toThrow(/MEMBER_CARD_READ_REQUIRED/);
});
it('a refreshed stored view invalidates the old token and valid confirmation consumes the new token exactly once',()=>{
 const t=setup(),old=t.app.gate.mandateView(t.account.id,t.draft.mandateId,'owner','member'),v=t.app.gate.mandateView(t.account.id,t.draft.mandateId,'owner','member');
 expect(()=>t.app.gate.confirmMandate(t.account.id,t.draft.mandateId,t.draft.cardHash,old.reviewToken!,'owner','member')).toThrow(/MEMBER_CARD_READ_REQUIRED/);
 expect(t.app.gate.confirmMandate(t.account.id,t.draft.mandateId,t.draft.cardHash,v.reviewToken!,'owner','member')).toMatchObject({status:'active'});
 expect(()=>t.app.gate.confirmMandate(t.account.id,t.draft.mandateId,t.draft.cardHash,v.reviewToken!,'owner','member')).toThrow(/MEMBER_CARD_READ_REQUIRED/);
});
it('stored card tampering cannot be confirmed after the member read',()=>{
 const t=setup(),v=t.app.gate.mandateView(t.account.id,t.draft.mandateId,'owner','member');t.app.store.db.prepare('UPDATE gate_mandates SET card=? WHERE id=?').run(JSON.stringify({...t.draft.card,maxOrderUsd:1000000}),t.draft.mandateId);
 expect(()=>t.app.gate.confirmMandate(t.account.id,t.draft.mandateId,t.draft.cardHash,v.reviewToken!,'owner','member')).toThrow(/MISMATCH/);
});
it('a broker connection change after read prevents confirmation and fresh views do not mint authority',()=>{
 const t=setup(),v=t.app.gate.mandateView(t.account.id,t.draft.mandateId,'owner','member');t.app.store.setBroker(t.account.id,'paper','changed-connection');
 expect(()=>t.app.gate.confirmMandate(t.account.id,t.draft.mandateId,t.draft.cardHash,v.reviewToken!,'owner','member')).toThrow(/connection changed/);
 const current=t.app.gate.mandateView(t.account.id,t.draft.mandateId,'owner','member');expect(current.brokerConnection.matchesCurrent).toBe(false);expect(current.reviewToken).toBeUndefined();
});
it('the actual member MCP flow reads server permissions before signing and an agent channel cannot mint its token',async()=>{
 const t=setup();
 async function connect(actor:string,actorKind:'member'|'agent'){
  const server=createMcpServer({store:t.app.store,runner:t.app.runner,gate:t.app.gate,reviews:t.app.reviews,automations:t.app.automations,copies:t.app.copies,accountId:t.account.id,actor,actorKind,brokerFor:t.app.brokerFor,params:t.app.params,now:t.clock.now}),client=new Client({name:'member-card-test',version:'1'}),[c,s]=InMemoryTransport.createLinkedPair();await server.connect(s);await client.connect(c);return{server,client};
 }
 const member=await connect('owner','member'),agent=await connect('agent','agent');
 try{
  const a=await agent.client.callTool({name:'get_order_mandate',arguments:{mandate_id:t.draft.mandateId}});expect(a.structuredContent?.reviewToken).toBeUndefined();
  const v=await member.client.callTool({name:'get_order_mandate',arguments:{mandate_id:t.draft.mandateId}});expect(v.structuredContent?.card).toMatchObject({maxOrderUsd:500});
  const signed=await member.client.callTool({name:'sign_order_mandate',arguments:{mandate_id:t.draft.mandateId,card_hash:v.structuredContent!.cardHash,review_token:v.structuredContent!.reviewToken}});expect(signed.structuredContent).toMatchObject({status:'active'});
  t.broker.setAsset('MSFT');t.broker.setQuote('MSFT',99.98,100);
  const entry=await agent.client.callTool({name:'submit_checked_order',arguments:{order:{mandateId:t.draft.mandateId,eventId:'reviewed-member-entry',symbol:'MSFT',qty:5,limitPrice:100,softLine:99,stopPrice:98,floorMin:97,validUntil:t.clock.now()+60000}}});expect(entry.isError).not.toBe(true);expect(t.broker.positions.get('MSFT')?.qty).toBe(5);
 }finally{await member.client.close();await agent.client.close();await member.server.close();await agent.server.close();}
});
it('CLI displays the stored card and refuses noninteractive blind confirmation even with a supplied hash',()=>{
 const dir=mkdtempSync(join(tmpdir(),'member-card-')),db=join(dir,'state.sqlite');
 try{
  const t=setup(db);t.app.store.close();const run=spawnSync(process.execPath,['--import','tsx','src/cli.ts','gate:confirm','--account',t.account.id,'--mandate',t.draft.mandateId,'--card-hash',t.draft.cardHash],{cwd:process.cwd(),env:{...process.env,NIGHT_STOP_DB:db},encoding:'utf8',timeout:10000});
  expect(run.status).not.toBe(0);expect(run.stdout).toContain('"maxOrderUsd": 500');expect(run.stderr).toContain('Interactive member review required');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
