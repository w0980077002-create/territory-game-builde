// Run after the eleven-trigger clone, on disposable PG17 only. The other two
// labs use the local fixtures from #575 and #576 R3.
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
  export { transfer } from './belt-transfer.mjs';
`,resolveDir:process.cwd()+'/scripts/fixtures'},
  bundle:true,platform:'node',format:'esm',write:false});
const {attempts,transfer}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const connect=async()=>{
  const db=new Client({connectionString:url.href});
  await db.connect();
  return db;
};
const one=async(db,sql,args)=>(await db.query(sql,args)).rows[0];
const first=await connect(), second=await connect();
const owner=uuid(), other=uuid();
const potion={id:'shared',name:'Health',type:'potion',rarity:'rare',qty:3,effect:{stat:'hp',value:10}};
const otherKind={...potion,type:'elixir',name:'Strength',qty:1,effect:{stat:'attack',value:5}};
const material={id:'shared',type:'material',qty:9};
const bag=[potion,{...potion,qty:4},otherKind];
const belt=Array(7).fill(null);
const state={belt,inventory:[material,...bag],player:{level:1,gold:100000,gems:17,equipped:{},
  stats:{attack:10,defense:5,maxHp:100,critChance:0}},forgeMaterials:10000,battleStones:10};
const read=()=>one(first,`SELECT game_state,updated_at::text,gold,gems,s.belt,s.bag,s.revision::int,
  (SELECT count(*)::int FROM stock_lab.receipts WHERE owner=p.id) AS receipts
  FROM public.players p JOIN stock_lab.stock s ON p.id=s.owner WHERE p.id=$1`,[owner]);
const command=(action,index,revision)=>({action,index,operation:uuid(),revision});
const enable=db=>db.query("SET territory.transfer_lab='synthetic'");
try {
  assert.match((await one(first,'SHOW server_version')).server_version,/^17\./);
  assert.equal((await one(first,`SELECT count(*)::int n FROM pg_trigger
    WHERE tgrelid='public.players'::regclass AND NOT tgisinternal AND tgenabled='O'`)).n,11);
  await first.query("SET territory.stock_lab='synthetic'; SET territory.attempt_lab='synthetic'");
  await first.query(fixture('stage8-consumable-registry.sql'));
  await first.query(fixture('stage8-belt-attempt.sql'));
  await first.query('INSERT INTO public.players(id,level,game_state) VALUES ($1,1,$3),($2,1,$3)',[owner,other,state]);
  await first.query(`INSERT INTO stock_lab.stock(owner,evidence,belt,bag) VALUES($1,$2,$3,stock_lab.project($4,false))`,
    [owner,uuid(),JSON.stringify(belt),JSON.stringify(bag)]);
  const initial=await read();
  const put=command('equip',initial.bag.findIndex(i=>i.type==='potion'),0);
  await assert.rejects(transfer(first,owner,put),/transfer_unavailable/);
  await Promise.all([enable(first),enable(second)]);
  await assert.rejects(transfer(second,other,put),/transfer_unverified/);
  await assert.rejects(transfer(first,owner,{...put,qty:100}),/transfer_invalid/);
  await assert.rejects(transfer(first,owner,command('return',-1,0)),/transfer_invalid/);
  await second.query("SELECT set_config('request.test_uid',$1,false)",[owner]);
  await second.query('SET ROLE authenticated');
  await assert.rejects(transfer(second,owner,put),/permission denied/);
  await second.query('RESET ROLE');
  // Fail the last write, after the stock and player row were both updated.
  await first.query(`CREATE FUNCTION stock_lab.fail_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'simulated_receipt_failure'; END $$;
    CREATE TRIGGER fail_receipt BEFORE INSERT ON stock_lab.receipts
    FOR EACH ROW WHEN (current_setting('territory.fail_receipt',true)='yes') EXECUTE FUNCTION stock_lab.fail_receipt();
    SET territory.fail_receipt='yes'`);
  await assert.rejects(transfer(first,owner,put),/simulated_receipt_failure/);
  await first.query("SET territory.fail_receipt='no'");
  assert.deepEqual(await read(),initial);
  const replies=await Promise.all([transfer(first,owner,put),transfer(second,owner,put)]);
  assert.deepEqual(replies[0],replies[1]);
  const placed=await read();
  assert.equal(placed.receipts,1);
  assert.equal(placed.revision,1);
  assert.equal(placed.belt[0].qty,5);
  assert.equal(placed.bag.find(i=>i.type==='potion').qty,2);
  assert.deepEqual(placed.game_state.inventory[0],material);
  assert.notEqual(placed.updated_at,initial.updated_at);
  await assert.rejects(transfer(first,owner,{...put,action:'return'}),/transfer_operation_reused/);
  await assert.rejects(transfer(first,owner,command('equip',placed.bag.findIndex(i=>i.type==='elixir'),1)),/transfer_no_room/);
  await assert.rejects(first.query('UPDATE public.players SET game_state=$2 WHERE id=$1',[owner,state]),/stock_conflict/);
  const stock={
    async read(db,id){return (await one(db,'SELECT belt FROM stock_lab.stock WHERE owner=$1 FOR UPDATE',[id])).belt;},
    async receipt(db,id,op){return (await one(db,'SELECT result FROM stock_lab.receipts WHERE owner=$1 AND operation=$2',[id,op]))?.result;},
    async debit(db,...args){return (await one(db,'SELECT stock_lab.debit($1,$2,$3,$4,$5) AS result',args)).result;},
  };
  const session=attempts(first,owner,stock);
  const fight=await session.start(uuid(),'trial_12');
  await assert.rejects(transfer(second,owner,command('return',0,1)),/transfer_active/);
  assert.deepEqual(await transfer(second,owner,put),replies[0]);
  assert.deepEqual(await read(),placed);
  await assert.rejects(session.consume(fight.id,put.operation,1,0,'belt_0'),/attempt_operation_reused/);
  const spent=uuid();
  await session.consume(fight.id,spent,1,0,'belt_0');
  await session.finish(fight.id);
  await assert.rejects(transfer(second,owner,{...command('return',0,2),operation:spent}),/transfer_operation_reused/);
  const race=await Promise.allSettled([transfer(first,owner,command('return',0,2)),transfer(second,owner,command('return',0,2))]);
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
  assert.match(race.find(r=>r.status==='rejected').reason.message,/transfer_revision/);
  const final=await read();
  assert.equal(final.revision,3);
  assert.equal(final.receipts,3);
  assert.deepEqual(final.belt,belt);
  assert.deepEqual(final.game_state.inventory[0],material);
  assert.deepEqual(final.bag.find(i=>i.type==='elixir'),otherKind);
  assert.equal(final.bag.find(i=>i.type==='potion').qty,6);
  assert.deepEqual([final.gold,final.gems],[initial.gold,initial.gems]);
  const reopened=await connect();
  try {
    await enable(reopened);
    assert.deepEqual(await transfer(reopened,owner,put),replies[0]);
    assert.deepEqual(await read(),final);
  } finally { await reopened.end(); }
  // Returning the last unit of a kind creates a new lot. After a lost ACK
  // a retry must keep that very lot, including its newly assigned id.
  const equipLast=command('equip',final.bag.findIndex(i=>i.type==='elixir'),3);
  await transfer(second,owner,equipLast);
  const held=await read();
  assert.equal(held.belt[0].type,'elixir');
  assert.equal(held.bag.some(i=>i.type==='elixir'),false);
  const giveBack=command('return',0,4);
  const returned=await transfer(first,owner,giveBack);
  const restored=await read();
  const freshLot=restored.bag.find(i=>i.type==='elixir');
  assert.notEqual(freshLot.id,otherKind.id);
  assert.deepEqual({...freshLot,id:otherKind.id},otherKind);
  assert.deepEqual(await transfer(second,owner,giveBack),returned);
  assert.deepEqual(await read(),restored);
  assert.deepEqual(restored.game_state.inventory[0],material);
  assert.equal(restored.receipts,5);
  assert.equal(restored.revision,5);
  // Explicit abandonment releases the transfer lock but cannot refund a charge.
  await transfer(first,owner,command('equip',restored.bag.findIndex(i=>i.type==='potion'),5));
  const left=await session.start(uuid(),'stage_4');
  await session.consume(left.id,uuid(),6,0,'belt_0');
  const afterQuit=command('return',0,7);
  await assert.rejects(transfer(second,owner,afterQuit),/transfer_active/);
  await session.abandon(left.id);
  await transfer(second,owner,afterQuit);
  const released=await read();
  assert.equal(released.revision,8);
  assert.equal(released.bag.find(i=>i.type==='potion').qty,5);
  assert.deepEqual(released.belt,belt);
  assert.deepEqual(released.game_state.inventory[0],material);
  console.log('PASS #466 explicit abandon unlocks transfer without refund');
  console.log('PASS #466 PG17 equip, debit, return, rollback, replay, active attempt, two writers: 5 + 2 used = 7 potions');
} finally { await first.end(); await second.end(); }
