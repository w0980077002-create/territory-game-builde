import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir=await mkdtemp(join(tmpdir(),'territory-monopoly-'));
const output=join(dir,'client.mjs');
const qa=globalThis.__monopolyQA={};
const revision='2026-12-20T10:00:00.000Z';
const reset=()=>{
 const state={player:{gems:10,gold:50,stats:{}},inventory:[],battleStones:5,forgeMaterials:2};
 Object.assign(qa,{state,uid:'qa-user',tokens:new Map([['qa-user',revision]]),blocked:new Set(),calls:[],saveOk:true,
  row:{updated_at:revision,game_state:{...structuredClone(state),saveWriteId:'server-marker',balanceVersion:4,
   forgeMaterialBatches:[{qty:2,expiresAt:'9999-12-31T23:59:59.000Z'}]}}, error:null,transport:null,readHook:null});
 qa.receipt={success:true,awards:{gems:2},game_state:{...state,player:{...state.player,gems:12}}};
};
reset();
try{
 await build({entryPoints:['src/components/monopoly/api.ts'],bundle:true,platform:'node',format:'esm',outfile:output,plugins:[{name:'isolated-monopoly',setup(b){
  b.onResolve({filter:/^@\/game\/(actions|cloud|supabase|gameHall)$/},a=>({path:a.path.split('/').pop(),namespace:'qa'}));
  b.onLoad({filter:/.*/,namespace:'qa'},({path})=>({contents:{
   actions:'const q=globalThis.__monopolyQA; export const useGame={get:()=>q.state,set:s=>{q.state=s;}};',
   cloud:`const q=globalThis.__monopolyQA;
    export const saveTokens={get:id=>q.tokens.get(id)};
    export const saveBlocked={has:id=>q.blocked.has(id)};
    export async function saveCloudSave(id){return q.saveOk&&!q.blocked.has(id);}
    export function protectFortuneSave(id){q.blocked.add(id);}
    export function releaseArenaRejectedAction(id){q.blocked.delete(id);}
    export function acceptMonopolyClaimReceipt(id,r){if(!r?.success)throw new Error('monopoly_invalid_receipt');q.blocked.delete(id);return r.game_state;}`,
   supabase:`const q=globalThis.__monopolyQA;export const supabase={
    auth:{getUser:async()=>({data:{user:q.uid?{id:q.uid}:null},error:null})},
    from:()=>({select:()=>({eq:()=>({single:async()=>{q.readHook?.();return {data:q.row,error:null};}})})}),
    rpc:async(name,args)=>{q.calls.push({name,args});if(q.transport)return q.transport();return {data:q.receipt,error:q.error};}
   };`,
   gameHall:'export const HALL_TICKET_MAX=100;'
  }[path]}));
 }}]});
 const {claimMonopolyRewards:claim}=await import(output);
 assert.deepEqual(await claim(),{gems:2});
 assert.deepEqual(qa.calls[0].args,{p_expected:revision,p_snapshot:qa.row.game_state});
 assert.equal(qa.state.player.gems,12);assert.equal(qa.blocked.size,0);
 reset();qa.row.updated_at='2026-12-20T10:00:01.000Z';
 await assert.rejects(claim(),/reload_required/);assert.equal(qa.calls.length,0);
 reset();qa.row.game_state.player.gems=99;
 await assert.rejects(claim(),/reload_required/);assert.equal(qa.calls.length,0);
 reset();qa.row.game_state.forgeMaterialBatches[0].qty=3;
 await assert.rejects(claim(),/reload_required/);assert.equal(qa.calls.length,0);
 reset();qa.readHook=()=>qa.tokens.set('qa-user','other-revision');
 await assert.rejects(claim(),/reload_required/);assert.equal(qa.calls.length,0);
 reset();qa.readHook=()=>qa.state={...qa.state};
 await assert.rejects(claim(),/reload_required/);assert.equal(qa.calls.length,0);
 reset();qa.error={code:'P0001',message:'monopoly_reload_required'};
 await assert.rejects(claim(),/reload_required/);assert.equal(qa.blocked.size,0);
 reset();qa.error={code:'network',message:'lost response'};
 await assert.rejects(claim(),/lost response/);assert.equal(qa.blocked.size,1);
 await assert.rejects(claim(),/reload_required/);assert.equal(qa.calls.length,1);
 reset();qa.receipt={success:false};
 await assert.rejects(claim(),/invalid_receipt/);assert.equal(qa.blocked.size,1);
 reset();qa.transport=async()=>{qa.uid='other-user';return {data:qa.receipt,error:null};};
 await assert.rejects(claim(),/reload_required/);assert.equal(qa.state.player.gems,10);assert.equal(qa.blocked.size,1);
 reset();let finish;qa.transport=()=>new Promise(resolve=>{finish=resolve;});
 const pending=claim();await new Promise(setImmediate);
 await assert.rejects(claim(),/claim_busy/);assert.equal(qa.calls.length,1);
 finish({data:qa.receipt,error:null});await pending;
 console.log('PASS Monopoly claim: canonical save marker, exact revision, changed progress, material mirror, competing save, session change, rollback, uncertain receipt and duplicate tap.');
}finally{await rm(dir,{recursive:true,force:true});delete globalThis.__monopolyQA;}
