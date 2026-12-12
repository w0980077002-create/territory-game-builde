// #125 and #466. Disposable PG17 only. Reconcile in read-only transactions.
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Client } from 'pg';

const url=new URL(process.env.STAGE8_TEST_DATABASE_URL);
assert(['postgres:','postgresql:'].includes(url.protocol) && url.hostname==='127.0.0.1'
  && url.pathname==='/territory_stage8_ci' && !url.search && !url.hash);
const fixture=file=>readFileSync('scripts/fixtures/'+file,'utf8');
const bundle=await build({stdin:{contents:`
  export { attempts } from './belt-attempt.mjs';
`,resolveDir:process.cwd()+'/scripts/fixtures'},
  bundle:true,platform:'node',format:'esm',write:false});
const {attempts}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const connect=async()=>{
  const db=new Client({connectionString:url.href});
  await db.connect();
  return db;
};
const one=async(db,sql,args)=>(await db.query(sql,args)).rows[0];
const first=await connect(),second=await connect();
const owner=uuid(),other=uuid();
const potion={id:'shared',type:'potion',name:'Health',rarity:'rare',effect:{stat:'hp',value:10},qty:2};
const material={id:'shared',type:'material',qty:9};
const elixir={...potion,type:'elixir',name:'Power',effect:{stat:'attack',value:5},qty:4};
const bag=[potion,{...potion,qty:5},elixir];
const belt=[{...potion,id:'belt_0',qty:1},{...elixir,id:'belt_1',qty:1},null,null,null,null,null];
const state={belt,inventory:[material,...bag],vip:10,player:{level:1,gold:100000,gems:17,equipped:{},
  stats:{attack:10,defense:5,maxHp:100,critChance:0}},forgeMaterials:10000,battleStones:10};
const read=()=>one(first,`SELECT game_state,updated_at::text,gold,gems,s.belt,s.bag,s.revision::int
  FROM public.players p JOIN stock_lab.stock s ON p.id=s.owner WHERE p.id=$1`,[owner]);
const stock={
  async read(db,id){return (await one(db,'SELECT belt FROM stock_lab.stock WHERE owner=$1 FOR UPDATE',[id])).belt;},
  async receipt(db,id,op){return (await one(db,'SELECT result FROM stock_lab.receipts WHERE owner=$1 AND operation=$2',[id,op]))?.result;},
  async debit(db,...args){return (await one(db,'SELECT stock_lab.debit($1,$2,$3,$4,$5) AS result',args)).result;},
};
const battles=attempts(first,owner,stock);
const evidence=uuid();
const check=async(candidate,uid=owner,db=first)=>{
  await db.query('BEGIN READ ONLY');
  try {
    return (await one(db,'SELECT stock_lab.reconcile($1,$2) AS status',[uid,candidate])).status;
  } finally { await db.query('ROLLBACK'); }
};
// Corrupt only a synthetic proof in a rollback-only test transaction.
async function fault(sql,args,expected) {
  await first.query('BEGIN');
  try {
    await first.query(sql,args);
    const {status}=await one(first,'SELECT stock_lab.reconcile($1,$2) AS status',[owner,(await read()).game_state]);
    assert.equal(status,expected);
  } finally { await first.query('ROLLBACK'); }
}
try {
  assert.match((await one(first,'SHOW server_version')).server_version,/^17\./);
  assert.equal((await one(first,`SELECT count(*)::int n FROM pg_trigger
    WHERE tgrelid='public.players'::regclass AND NOT tgisinternal AND tgenabled='O'`)).n,11);
  await first.query(`SET territory.stock_lab='synthetic'; SET territory.attempt_lab='synthetic';
    SET territory.vip_lab='synthetic'`);
  for (const file of ['stage8-consumable-registry.sql','stage8-belt-attempt.sql','stage8-vip-refill.sql'])
    await first.query(fixture(file));
  const sql=fixture('stage8-stock-provenance.sql');
  await assert.rejects(first.query(sql),/provenance_lab_only/);
  await first.query('ROLLBACK');
  await first.query("SET territory.provenance_lab='synthetic'");
  await first.query(sql);
  await first.query('INSERT INTO public.players(id,level,game_state) VALUES($1,1,$3),($2,1,$3)',[owner,other,state]);
  assert.equal(await check(state),'unregistered');
  // Fixture records stand in for reviewed sources, never copied from players.
  await first.query(`INSERT INTO stock_lab.stock(owner,evidence,belt,bag)
    VALUES($1,$2,$3,stock_lab.project($4,false))`,[owner,evidence,JSON.stringify(belt),JSON.stringify(bag)]);
  assert.equal(await check(state),'missing_evidence');
  await first.query(`INSERT INTO stock_lab.openings(evidence,owner,reviewer,valid_until,belt,bag)
    VALUES($1,$2,'synthetic',now()+interval '1 hour',$3,$4)`,[evidence,owner,JSON.stringify(belt),JSON.stringify(bag)]);
  assert.equal(await check(state),'matched');
  assert.equal(await check(state,other),'unregistered');
  for (const role of ['anon','authenticated','service_role']) {
    await second.query('SET ROLE '+role);
    await assert.rejects(check(state,owner,second),/permission denied/);
    await assert.rejects(second.query('SELECT * FROM stock_lab.openings'),/permission denied/);
    await second.query('RESET ROLE');
  }
  await fault('UPDATE stock_lab.openings SET owner=$1',[other],'missing_evidence');
  await fault('UPDATE stock_lab.openings SET revoked_at=now()',[],'missing_evidence');
  await fault("UPDATE stock_lab.openings SET valid_until=now()-interval '1 hour'",[],'missing_evidence');
  await fault("UPDATE stock_lab.openings SET belt=jsonb_set(belt,'{0,qty}','6')",[],'invalid_opening');
  const fight=(await battles.start(uuid(),'trial_8')).id;
  const debit=uuid();
  await battles.consume(fight,debit,0,0,'belt_0');
  await battles.finish(fight);
  const spent=await read();
  assert.equal(await check(spent.game_state),'matched');
  const grant=uuid();
  const lot={...potion,id:'earned',qty:3};
  await first.query(`INSERT INTO attempt_lab.awards(id,fight,player,vip_tier,lot)
    VALUES($1,$2,$3,2,$4)`,[grant,fight,owner,lot]);
  const pay=()=>one(second,'SELECT attempt_lab.pay_award($1,$2) AS receipt',[owner,grant]);
  // Another connection must see the last committed snapshot while issuance is pending.
  await second.query('BEGIN');
  const receipt=await pay();
  assert.equal(await check(spent.game_state),'matched');
  await second.query('COMMIT');
  assert.equal(await check(spent.game_state),'snapshot_conflict');
  assert.deepEqual(await pay(),receipt);
  const paid=await read();
  assert.equal(paid.revision,2);
  assert.equal(await check(paid.game_state),'matched');
  assert.equal(await check(state),'snapshot_conflict');
  assert.equal(await check({...state,inventory:null}),'invalid_snapshot');
  const reordered=structuredClone(paid.game_state);
  reordered.inventory.reverse();
  reordered.inventory[0].expiresAt='2020-01-01';
  assert.equal(await check(reordered),'matched');
  for (const change of [
    s=>{s.inventory[1].qty++;s.inventory[2].qty--;},
    s=>{s.inventory.at(-1).effect.value++;},
    s=>s.inventory.push(s.inventory.at(-1)),
    s=>s.belt.reverse(),
    s=>{s.inventory.at(-1).id='shared';},
  ]) {
    const proposed=structuredClone(paid.game_state);
    change(proposed);
    assert.equal(await check(proposed),'snapshot_conflict');
  }
  await fault("UPDATE stock_lab.receipts SET result=jsonb_set(result,'{remaining}','4') WHERE operation=$1",
    [debit],'unproven_debit');
  await fault("UPDATE stock_lab.receipts SET request=jsonb_set(request,'{lot,qty}','4') WHERE operation=$1",
    [grant],'unproven_award');
  await fault("UPDATE stock_lab.receipts SET result=jsonb_set(result,'{revision}','1') WHERE operation=$1",
    [grant],'broken_chain');
  await fault('DELETE FROM stock_lab.receipts WHERE operation=$1',[grant],'broken_chain');
  // Both mirrors can agree on stale stock. The independently recorded
  // settlement still proves that the missing award must be investigated.
  await first.query('BEGIN');
  try {
    await first.query('DELETE FROM stock_lab.receipts WHERE operation=$1',[grant]);
    await first.query('UPDATE stock_lab.stock SET revision=1,bag=$1 WHERE owner=$2',
      [JSON.stringify(spent.bag),owner]);
    await first.query('UPDATE public.players SET game_state=$1 WHERE id=$2',[spent.game_state,owner]);
    const stale=await one(first,'SELECT stock_lab.reconcile($1,$2) AS status',[owner,spent.game_state]);
    assert.equal(stale.status,'broken_chain');
  } finally { await first.query('ROLLBACK'); }
  await fault('DELETE FROM attempt_lab.uses WHERE operation=$1',[debit],'unproven_debit');
  await fault("UPDATE attempt_lab.awards SET lot=jsonb_set(lot,'{qty}','9') WHERE id=$1",
    [grant],'unproven_award');
  await fault(`UPDATE attempt_lab.settled SET receipt='{"changed":true}' WHERE award_id=$1`,
    [grant],'unsupported_movement');
  await fault("UPDATE stock_lab.stock SET bag='[]'",[],'registry_conflict');
  await fault(`UPDATE stock_lab.receipts SET request='{"action":"return"}' WHERE operation=$1`,
    [debit],'unsupported_movement');
  assert.deepEqual(await read(),paid);
  assert.equal(await check(paid.game_state),'matched');
  console.log('PASS #125/#466 read-only: opening, debit, award, concurrent commit, stale snapshot, gaps, revoked evidence, equal-total lot swaps');
} finally { await first.end(); await second.end(); }
