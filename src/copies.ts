import {z} from 'zod';
import type {Store} from './store.js';
import type {OrderGate} from './gate.js';
import type {LifecycleWatch} from './lifecycle.js';
import {canonicalJson,newId,sha256} from './crypto.js';
import {etParts} from './sessions.js';
import {withDraftQuota} from './draft-quota.js';
export const copySchema=z.object({leaderEntry:z.string().min(1).max(100),followers:z.array(z.object({accountId:z.string().min(1).max(100),entryId:z.string().min(1).max(100).nullable(),ratio:z.number().finite().positive().max(100)}).strict()).min(1).max(20),expiresAt:z.number().int().positive(),policy:z.literal('reduce_confirmed_excess_only_never_chase_missing_entries')}).strict();
type Row=Record<string,unknown>;
/** A reconciliation grant for existing Gate lots, separately signed by every account. */
export class CopyReconciler{
 constructor(private store:Store,private gate:OrderGate,private incidents:LifecycleWatch,private now:()=>number=Date.now){
  store.db.exec("CREATE TABLE IF NOT EXISTS gate_copy_groups(id TEXT PRIMARY KEY,leader_account TEXT NOT NULL,card TEXT NOT NULL,card_hash TEXT NOT NULL,status TEXT NOT NULL,signatures TEXT NOT NULL DEFAULT '{}',state TEXT NOT NULL DEFAULT '{}')");
 }
 draft(account:string,raw:unknown){
  const rule=copySchema.parse(raw);
  if(rule.expiresAt<=this.now()||rule.expiresAt>this.now()+90*86400000)throw new Error('Copy policy must expire within 90 days');
  if(rule.followers.some(f=>f.accountId===account)||new Set(rule.followers.map(f=>f.accountId)).size!==rule.followers.length)throw new Error('Distinct follower accounts required');
  if(!this.store.db.prepare('SELECT client_id FROM gate_entries WHERE account_id=? AND client_id=?').get(account,rule.leaderEntry))throw new Error('Owned leader entry required');
  return withDraftQuota(this.store,account,this.now(),()=>{
  const id=newId('copy'),card=canonicalJson({leaderAccount:account,...rule}),hash=sha256(card);
  this.store.db.prepare("INSERT INTO gate_copy_groups(id,leader_account,card,card_hash,status) VALUES(?,?,?,?,'pending')").run(id,account,card,hash);
  return {groupId:id,cardHash:hash,card:JSON.parse(card),status:'pending',note:'Every affected account must separately sign; no new entries or manual inventory adoption are authorized.'};
  });
 }
 sign(account:string,id:string,hash:string,actor:string,kind:'member'|'agent'){
  if(kind!=='member')throw new Error('Only an authenticated member for this account can sign a copy-reconciliation policy');
  return this.store.tx(()=>{
   const row=this.store.db.prepare('SELECT * FROM gate_copy_groups WHERE id=?').get(id) as Row|undefined;
   if(!row||row['status']!=='pending'||row['card_hash']!==hash||sha256(String(row['card']))!==hash)throw new Error('Exact pending copy policy required');
   const card=JSON.parse(String(row['card']));if(card.expiresAt<=this.now())throw new Error('Copy policy expired');
   const own=account===row['leader_account']?card.leaderEntry:card.followers.find((f:{accountId:string})=>f.accountId===account)?.entryId;
   if(account!==row['leader_account']&&!card.followers.some((f:{accountId:string})=>f.accountId===account))throw new Error('Account is not a policy participant');
   if(own&&!this.store.db.prepare("SELECT client_id FROM gate_entries WHERE account_id=? AND client_id=? AND status='filled'").get(account,own))throw new Error('Confirmed owned account entry required');
   const signatures=JSON.parse(String(row['signatures']));signatures[account]={actor,at:this.now(),hash};
   const ready=[String(row['leader_account']),...card.followers.map((f:{accountId:string})=>f.accountId)].every(a=>signatures[a]?.hash===hash);
   this.store.db.prepare('UPDATE gate_copy_groups SET signatures=?,status=? WHERE id=?').run(canonicalJson(signatures),ready?'active':'pending',id);
   return {groupId:id,status:ready?'active':'pending',signedAccount:account};
  });
 }
 list(account:string){return (this.store.db.prepare('SELECT * FROM gate_copy_groups').all() as Row[]).filter(r=>{const c=JSON.parse(String(r['card']));return c.leaderAccount===account||c.followers.some((f:{accountId:string})=>f.accountId===account);});}
 stop(account:string,id:string,kind:'member'|'agent'){
  if(kind!=='member'||!this.list(account).some(r=>r['id']===id))throw new Error('Participant member signature required to stop this policy');
  this.store.db.prepare("UPDATE gate_copy_groups SET status='stopped' WHERE id=?").run(id);return {stopped:true,protectionPreserved:true};
 }
 async tick(leaderAccount:string){
  const groups=this.store.db.prepare("SELECT * FROM gate_copy_groups WHERE leader_account=? AND status='active'").all(leaderAccount) as Row[];
  for(const group of groups){
   const card=JSON.parse(String(group['card']));if(sha256(String(group['card']))!==group['card_hash'])continue;
   if(card.expiresAt<=this.now()){this.store.db.prepare("UPDATE gate_copy_groups SET status='expired' WHERE id=?").run(String(group['id']));continue;}
   const lead=this.store.db.prepare("SELECT * FROM gate_entries WHERE client_id=? AND account_id=? AND status='filled'").get(card.leaderEntry,leaderAccount) as Row|undefined;
   if(!lead)continue;
   const leadLeft=Math.max(0,Number(lead['filled_qty'])-this.store.getState(String(lead['rule_id'])).soldQty),state=JSON.parse(String(group['state'])),day=etParts(this.now()).date;
   for(const follower of card.followers as {accountId:string;entryId:string|null;ratio:number}[]){
    const lot=follower.entryId?this.store.db.prepare("SELECT * FROM gate_entries WHERE client_id=? AND account_id=? AND status='filled'").get(follower.entryId,follower.accountId) as Row|undefined:undefined;
    const expected=Math.floor(leadLeft*follower.ratio),actual=lot?Math.max(0,Number(lot['filled_qty'])-this.store.getState(String(lot['rule_id'])).soldQty):0;
    if(actual===expected){if(state[follower.accountId])state[follower.accountId].fingerprint=null;this.store.db.prepare("UPDATE gate_incidents SET resolved_at=? WHERE account_id=? AND kind='copy_divergence' AND resolved_at IS NULL").run(this.now(),follower.accountId);continue;}
    const fingerprint=canonicalJson({leadLeft,expected,actual}),old=state[follower.accountId],count=old?.day===day?Number(old.count):0;
    if(old?.fingerprint!==fingerprint||old.day!==day)state[follower.accountId]={day,count:count+1,fingerprint};
    const mismatches=state[follower.accountId].count;
    await this.incidents.alert(follower.accountId,lot?String(lot['rule_id']):null,'copy_divergence',{groupId:group['id'],expectedRemaining:expected,actualRemaining:actual,mismatches,action:actual>expected?'request signed owned reduction':'report missed entry; never chase'});
    if(mismatches>=2)await this.gate.halt(follower.accountId);
    if(lot&&actual>expected){
     if(lot['symbol']!==lead['symbol']){await this.gate.halt(follower.accountId);continue;}
     try{this.gate.requestOwnedExit(follower.accountId,String(lot['agent']),String(lot['client_id']),actual-expected,`copy:${group['id']}`);}
     catch(e){await this.incidents.alert(follower.accountId,String(lot['rule_id']),'copy_reduction_held',{groupId:group['id'],error:(e as Error).message});}
    }
   }
   this.store.db.prepare('UPDATE gate_copy_groups SET state=? WHERE id=?').run(canonicalJson(state),String(group['id']));
  }
 }
}
