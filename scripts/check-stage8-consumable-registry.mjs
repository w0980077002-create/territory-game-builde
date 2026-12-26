// #125/#466. Only run after check-stage8-preservation-v3 --pg17 --live-triggers.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';

const url = new URL(process.env.STAGE8_TEST_DATABASE_URL);
assert(['postgres:','postgresql:'].includes(url.protocol));
assert.equal(url.hostname,'127.0.0.1');
assert.equal(url.pathname,'/territory_stage8_ci');
assert(!url.search && !url.hash);
const a = new Client({connectionString:url.href});
const b = new Client({connectionString:url.href});
const owner = randomUUID(), other = randomUUID();
const potion = {id:'belt_0',type:'potion',qty:2,name:'Health',rarity:'rare',effect:{stat:'hp',value:10}};
const belt = [potion,null,null,null,null,null,null];
const bag = [{...potion,id:'batch-a',qty:4},{...potion,id:'batch-b',qty:3,type:'elixir'}];
const opening = {belt,inventory:bag,player:{level:1,gold:100000,gems:17,equipped:{},
  stats:{attack:10,defense:5,maxHp:100,critChance:0}},forgeMaterials:10000,battleStones:10};
const read = async () => (await a.query(`SELECT p.game_state AS state,p.gold,p.gems,p.updated_at::text,
  s.revision::int,s.belt,s.bag,(SELECT count(*)::int FROM stock_lab.receipts WHERE owner=p.id) AS uses
  FROM public.players p JOIN stock_lab.stock s ON s.owner=p.id WHERE p.id=$1`,[owner])).rows[0];
const save = (state,id=owner) => b.query(
  'UPDATE public.players SET game_state=$2,updated_at=clock_timestamp() WHERE id=$1',[id,state]);
const cas = (version,state) => b.query(`UPDATE public.players SET game_state=$2,updated_at=clock_timestamp()
  WHERE id=$1 AND updated_at=$3 AND gold=$4 AND gems=$5`,[owner,state,version.updated_at,version.gold,version.gems]);
const asPlayer = async id => {
  await b.query("SELECT set_config('request.test_uid',$1,false)",[id]);
  await b.query('SET ROLE authenticated');
};
const debit = async (client,op,rev,id=owner,slot=0,item=potion.id) =>
  (await client.query('SELECT stock_lab.debit($1,$2,$3,$4,$5) AS receipt',[id,op,rev,slot,item])).rows[0].receipt;

try {
  await a.connect();
  await b.connect();
  assert.match((await a.query('SHOW server_version')).rows[0].server_version,/^17\./);
  assert.equal((await a.query(`SELECT count(*)::int n FROM pg_trigger
    WHERE tgrelid='public.players'::regclass AND NOT tgisinternal AND tgenabled='O'`)).rows[0].n,11);
  const sql = readFileSync('scripts/fixtures/stage8-consumable-registry.sql','utf8');
  await assert.rejects(a.query(sql),/stock_lab_only/);
  await a.query('ROLLBACK');
  await a.query("SET territory.stock_lab='synthetic'");
  await a.query(sql);
  await a.query('INSERT INTO public.players(id,level,game_state) VALUES($1,1,$3),($2,1,$3)',[owner,other,opening]);
  // Independent fixture evidence. No SELECT from client-controlled game_state.
  await a.query(`INSERT INTO stock_lab.stock(owner,evidence,belt,bag)
    VALUES($1,$2,$3,stock_lab.project($4,false))`,[owner,randomUUID(),JSON.stringify(belt),JSON.stringify(bag)]);
  for(const role of ['anon','authenticated','service_role']) {
    await b.query('SET ROLE '+role);
    await assert.rejects(debit(b,randomUUID(),0),/permission denied/);
    await assert.rejects(b.query('SELECT * FROM stock_lab.stock'),/permission denied/);
    await b.query('RESET ROLE');
  }
  const before = await read();
  await assert.rejects(debit(a,randomUUID(),0,other),/stock_revision/);
  await assert.rejects(debit(a,randomUUID(),0,owner,-1),/stock_invalid_slot/);
  await assert.rejects(debit(a,randomUUID(),0,owner,0,'batch-b'),/stock_invalid_slot/);
  await a.query('BEGIN');
  await debit(a,randomUUID(),0);
  await a.query('ROLLBACK');
  assert.deepEqual(await read(),before);
  const op = randomUUID();
  const replies = await Promise.all([debit(a,op,0),debit(b,op,0)]);
  assert.deepEqual(replies[0],replies[1]);
  assert.equal(replies[0].remaining,1);
  await assert.rejects(debit(b,op,0,owner,1),/stock_operation_reused/);
  const first = await read();
  assert.equal(first.uses,1);
  assert.notEqual(first.updated_at,before.updated_at);
  assert.equal(first.state.belt[0].qty,1);
  await asPlayer(other);
  assert.equal((await save(before.state)).rowCount,0,'RLS denies cross-owner save');
  assert.equal((await save({...opening,belt:Array(7).fill(null)},other)).rowCount,1,'unenrolled owner');
  await b.query('RESET ROLE');
  await asPlayer(owner);
  assert.equal((await cas(before,before.state)).rowCount,0,'stale CAS');
  await assert.rejects(cas(first,before.state),/stock_conflict/);
  for(const edit of [
    s=>s.inventory.push(s.inventory[0]), s=>s.inventory.pop(), s=>s.inventory[0].qty++,
    s=>s.inventory[0].effect.value++, s=>s.belt.reverse(), s=>delete s.inventory,
    s=>s.inventory.push({...potion,type:'arena',id:'arena'}),
  ]) {
    const state=structuredClone(first.state);
    edit(state);
    await assert.rejects(save(state),/stock_conflict/);
  }
  assert.deepEqual(await read(),first);
  const valid=structuredClone(first.state);
  valid.inventory.reverse();
  valid.inventory.push({id:'other',type:'material',qty:1});
  valid.inventory[0].expiresAt='2020-01-01';
  assert.equal((await cas(first,valid)).rowCount,1,'unrelated material and legacy metadata');
  await b.query('RESET ROLE');
  const outcomes = await Promise.allSettled([debit(a,randomUUID(),1),debit(b,randomUUID(),1)]);
  assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1);
  assert.match(outcomes.find(x=>x.status==='rejected').reason.message,/stock_revision/);
  const final=await read();
  assert.equal(final.state.belt[0],null);
  assert.equal(final.state.inventory.find(i=>i.id==='other').qty,1);
  assert.equal(final.uses,2);
  assert.equal(final.revision,2);
  assert.deepEqual([final.gold,final.gems],[before.gold,before.gems]);
  assert.equal(final.state.inventory.filter(i=>i.type!=='material').reduce((n,i)=>n+i.qty,0)+final.uses,9);
  // A fresh connection retries the old operation after later commits.
  const reopened=new Client({connectionString:url.href});
  await reopened.connect();
  try { assert.deepEqual(await debit(reopened,op,0),replies[0]); }
  finally { await reopened.end(); }
  await asPlayer(owner);
  await assert.rejects(cas(final,valid),/stock_conflict/);
  await b.query('RESET ROLE');
  await assert.rejects(debit(a,randomUUID(),2),/stock_invalid_slot/);
  assert.deepEqual(await read(),final);
  console.log('PASS #125/#466 PG17: two writers, replay, restart, rollback, stale saves, permissions, 7 stored + 2 spent');
} finally {
  await Promise.all([a.end(),b.end()]);
}
