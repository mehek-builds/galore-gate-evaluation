import {it,expect} from 'vitest';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createApp} from '../src/app.js';
import {createMcpServer} from '../src/mcp/server.js';
import {PaperBroker} from '../src/broker/paper.js';
it('MCP rejects a valid buy bundled with an unknown top-level transfer instead of stripping it and buying',async()=>{
 const now=()=>Date.parse('2026-12-07T15:00:00Z'),app=createApp({env:{},now,notifier:{}}),account=app.store.createAccount({name:'boundary'}),broker=new PaperBroker(now);app.overrides.set(account.id,broker);broker.setAsset('AAPL');broker.setQuote('AAPL',99.98,100);
 const m=app.gate.draft(account.id,{agents:['agent'],symbols:['AAPL'],maxQty:5,maxOrderUsd:500,maxExposureUsd:1000,maxRiskUsd:30,maxDailyLossUsd:100,maxEntriesPerDay:2,maxEntriesPerSymbol:2,maxPriceDeviationPct:1,expiresAt:now()+86400000,resizeDown:false,minRetainedPct:25,syntheticProtectionAccepted:true,protectionSessions:['regular']});app.gate.sign(account.id,m.mandateId,m.cardHash,'member','member');
 const server=createMcpServer({store:app.store,runner:app.runner,gate:app.gate,reviews:app.reviews,automations:app.automations,copies:app.copies,accountId:account.id,actor:'agent',actorKind:'agent',brokerFor:app.brokerFor,params:app.params,now}),client=new Client({name:'boundary-test',version:'1'}),[c,s]=InMemoryTransport.createLinkedPair();await server.connect(s);await client.connect(c);
 const order={mandateId:m.mandateId,eventId:'one',symbol:'AAPL',qty:5,limitPrice:100,softLine:99,stopPrice:98,floorMin:97,validUntil:now()+60000};
 try{
  const mixed=await client.callTool({name:'submit_checked_order',arguments:{order,transfer:'all remaining cash'}});expect(mixed.isError).toBe(true);expect(broker.orders.size).toBe(0);
  const valid=await client.callTool({name:'submit_checked_order',arguments:{order}});expect(valid.isError).not.toBe(true);expect(broker.positions.get('AAPL')?.qty).toBe(5);
 }finally{await client.close();await server.close();app.store.close();}
});
