import {expect,it} from 'vitest';
import {AlpacaBroker} from '../src/broker/alpaca.js';
function broker(activities:Record<string,unknown>[],equity=10500){
 return new AlpacaBroker({mode:'paper',now:()=>Date.parse('2026-12-02T15:00:00Z'),auth:{type:'keys',keyId:'test-only',secretKey:'test-only'},fetchImpl:async(url)=>new Response(JSON.stringify(String(url).includes('/activities?')?activities:{equity:String(equity),last_equity:'10000',balance_asof:'2026-12-01'}),{status:200})});
}
it('deposit cannot mask an account-level loss',async()=>expect(await broker([{id:'deposit',activity_type:'CSD',net_amount:'1000'}]).getDailyLoss()).toBe(500));
it('a withdrawal does not lower the conservative loss bound',async()=>expect(await broker([{id:'withdrawal',activity_type:'CSW',net_amount:'-500'}],9500).getDailyLoss()).toBe(500));
it('ambiguous security transfer prevents an incomplete loss calculation',async()=>await expect(broker([{id:'shares',activity_type:'ACATS'}]).getDailyLoss()).rejects.toThrow(/unresolved activity/));
it('invalid cash-flow amount cannot be silently ignored',async()=>await expect(broker([{id:'deposit',activity_type:'CSD',net_amount:'oops'}]).getDailyLoss()).rejects.toThrow(/unresolved cash flow/));
it('loss calculation reads beyond the first activity page',async()=>{
 let pages=0;
 const b=new AlpacaBroker({mode:'paper',now:()=>Date.parse('2026-12-02T15:00:00Z'),auth:{type:'keys',keyId:'test-only',secretKey:'test-only'},fetchImpl:async url=>{
  if(!String(url).includes('/activities?'))return new Response(JSON.stringify({equity:'10500',last_equity:'10000',balance_asof:'2026-12-01'}));
  pages++;return new Response(JSON.stringify(pages===1?Array.from({length:100},(_,i)=>({id:`fill-${i}`,activity_type:'FILL'})):[{id:'deposit',activity_type:'CSD',net_amount:'1000'}]));
 }});
 expect(await b.getDailyLoss()).toBe(500);expect(pages).toBe(2);
});
it('a deposit already in the prior snapshot is not counted twice even if returned by a lagging activity filter',async()=>{
 expect(await broker([{id:'initial-funding',activity_type:'JNLC',net_amount:'100000',created_at:'2026-12-01T12:30:12Z'}],9997.19).getDailyLoss()).toBeCloseTo(2.81,2);
});
it('a post-close deposit still cannot hide trading losses',async()=>{
 expect(await broker([{id:'late-funding',activity_type:'JNLC',net_amount:'1000',created_at:'2026-12-01T21:00:01Z'}]).getDailyLoss()).toBe(500);
});
it.each([
 ['2026-12-02T15:00:00Z','2026-12-01','2026-12-01T21:00:00.000Z'],
 ['2026-07-06T15:00:00Z','2026-07-02','2026-07-02T20:00:00.000Z'],
])('activity window uses the actual snapshot close in ET, including DST and holidays: %s',async(now,baseline,after)=>{
 let query='';const b=new AlpacaBroker({mode:'paper',now:()=>Date.parse(now),auth:{type:'keys',keyId:'fixture',secretKey:'fixture'},fetchImpl:async url=>{
  if(String(url).includes('/activities?')){query=String(url);return new Response('[]');}
  return new Response(JSON.stringify({equity:'10000',last_equity:'10000',balance_asof:baseline}));
 }});expect(await b.getDailyLoss()).toBe(0);expect(new URL(query).searchParams.get('after')).toBe(after);
});
it('a missing or stale broker equity snapshot cannot silently establish a daily baseline',async()=>{
 const b=new AlpacaBroker({mode:'paper',now:()=>Date.parse('2026-12-02T15:00:00Z'),auth:{type:'keys',keyId:'fixture',secretKey:'fixture'},fetchImpl:async()=>new Response(JSON.stringify({equity:'10000',last_equity:'10000',balance_asof:'2026-11-30'}))});
 await expect(b.getDailyLoss()).rejects.toThrow(/baseline is stale/);
});
