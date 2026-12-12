// PG17, synthetic players only. On main use the game's consumeBelt as the stock
// test double. With #575 installed run the exact same cases on its real ledger.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID as uuid } from 'node:crypto';
import { build } from 'esbuild';
import { Client } from 'pg';

const url = new URL(process.env.STAGE8_TEST_DATABASE_URL);
assert(['postgres:','postgresql:'].includes(url.protocol) && url.hostname==='127.0.0.1'
  && url.pathname==='/territory_stage8_ci' && !url.search && !url.hash);
const bundle = await build({stdin:{contents:`
  export { attempts } from './scripts/fixtures/belt-attempt.mjs';
  export { consumeBelt } from './src/game/belt.ts';
`,resolveDir:process.cwd()},bundle:true,platform:'node',format:'esm',write:false});
const {attempts,consumeBelt} = await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const connect = async () => {
  const client = new Client({connectionString:url.href});
  await client.connect();
  return client;
};
const first=await connect(), second=await connect();
const one = async (db,sql,args) => (await db.query(sql,args)).rows[0];
const owner=uuid(), other=uuid();
const potion={id:'belt_0',type:'potion',qty:4,name:'Health',rarity:'rare',effect:{stat:'hp',value:10}};
const belt=[potion,{...potion,id:'split',qty:2},{...potion,id:'locked'},null,null,null,null];
const state={belt,inventory:[],player:{level:1,gold:100000,gems:17,equipped:{},
  stats:{attack:10,defense:5,maxHp:100,critChance:0}},forgeMaterials:10000,battleStones:10};
try {
  const install=readFileSync('scripts/fixtures/stage8-belt-attempt.sql','utf8');
  await assert.rejects(first.query(install),/attempt_lab_only/);
  await first.query('ROLLBACK');
  await first.query("SET territory.attempt_lab='synthetic'");
  await first.query(install);
  const real=(await one(first,"SELECT to_regclass('stock_lab.stock') IS NOT NULL AS present")).present;
  if (process.argv.includes('--registry')) assert(real,'missing #575');
  await first.query(`INSERT INTO public.players(id,level,arena_wins,game_state)
    VALUES ($1,1,100,$3),($2,1,100,$3)`,[owner,other,state]);
  if (real) {
    await first.query(`INSERT INTO stock_lab.stock(owner,evidence,belt,bag) VALUES ($1,$2,$3,'[]')`,
      [owner,uuid(),JSON.stringify(belt)]);
  } else {
    // No second ledger. Simulate the stock response from this transaction's
    // admitted operations using the existing client reducer.
    await first.query(`CREATE VIEW attempt_lab.mock_receipts AS SELECT player AS owner, operation,
      jsonb_build_object('operation',operation,'revision',revision+1,'item',item) AS result FROM attempt_lab.uses`);
  }
  const stock={
    async read(db,id) {
      if (real) return (await one(db,'SELECT belt FROM stock_lab.stock WHERE owner=$1 FOR UPDATE',[id])).belt;
      let current=state;
      for (const row of (await db.query('SELECT slot FROM attempt_lab.uses WHERE player=$1',[id])).rows)
        current=consumeBelt(current,row.slot);
      return current.belt;
    },
    async receipt(db,id,op) {
      const table=real?'stock_lab.receipts':'attempt_lab.mock_receipts';
      return (await one(db,'SELECT result FROM '+table+' WHERE owner=$1 AND operation=$2',[id,op]))?.result;
    },
    async debit(db,id,op,rev,slot,item) {
      if (real) return (await one(db,'SELECT stock_lab.debit($1,$2,$3,$4,$5) AS result',[id,op,rev,slot,item])).result;
      const count=await one(db,'SELECT count(*)::int n FROM attempt_lab.uses WHERE player=$1',[id]);
      if (count.n!==rev+1) throw Error('stock_revision');
      return stock.receipt(db,id,op);
    },
  };
  const a=attempts(first,owner,stock), b=attempts(second,owner,stock);
  const startA=uuid(), startB=uuid();
  const [start,resume]=await Promise.all([a.start(startA,'trial_8'),b.start(startB,'trial_8')]);
  assert.equal(start.id,resume.id);
  const id=start.id;
  await assert.rejects(b.start(uuid(),'trial_9'),/attempt_active/);
  await assert.rejects(attempts(second,other,stock).consume(id,uuid(),0,0,potion.id),/attempt_missing/);
  await second.query('SET ROLE authenticated');
  await assert.rejects(second.query('SELECT * FROM attempt_lab.fights'),/permission denied/);
  await second.query('RESET ROLE');
  await first.query('UPDATE public.players SET arena_wins=500 WHERE id=$1',[owner]);
  await assert.rejects(b.consume(id,uuid(),0,2,'locked'),/attempt_locked/);
  await assert.rejects(a.consume(id,uuid(),0,0,'forged'),/attempt_item/);
  const op=uuid();
  const failed=attempts(first,owner,{...stock,async debit(...args){
    await stock.debit(...args);
    throw Error('abort_after_debit');
  }});
  await assert.rejects(failed.consume(id,op,0,0,potion.id),/abort_after_debit/);
  assert.equal((await stock.read(first,owner))[0].qty,4);
  const results=await Promise.all([a.consume(id,op,0,0,potion.id),b.consume(id,op,0,0,potion.id)]);
  assert.deepEqual(results[0],results[1]);
  await assert.rejects(a.consume(id,op,0,1,'split'),/attempt_operation_reused/);
  for (const change of [{qty:4},{id:'replacement'},{effect:{stat:'hp',value:99}}]) {
    const altered=attempts(first,owner,{...stock,async read(db,uid){
      const copy=structuredClone(await stock.read(db,uid));
      Object.assign(copy[0],change);
      return copy;
    }});
    await assert.rejects(altered.consume(id,uuid(),1,0,potion.id),/attempt_changed/);
  }
  const race=await Promise.allSettled([a.consume(id,uuid(),1,0,potion.id),b.consume(id,uuid(),1,0,potion.id)]);
  assert.equal(race.filter(x=>x.status==='fulfilled').length,1);
  assert.match(race.find(x=>x.status==='rejected').reason.message,/stock_revision/);
  for (const revision of [2,3]) await a.consume(id,uuid(),revision,0,potion.id);
  await b.consume(id,uuid(),4,1,'split');
  const reopened=await connect();
  try {
    const client=attempts(reopened,owner,stock);
    assert.equal((await client.start(uuid(),'trial_8')).id,id);
    await assert.rejects(client.consume(id,uuid(),5,1,'split'),/attempt_limit/);
    await client.finish(id);
    await assert.rejects(client.consume(id,uuid(),5,1,'split'),/attempt_missing/);
    assert.deepEqual(await client.consume(id,op,0,0,potion.id),results[0]);
    for (const key of [startA,startB])
      await assert.rejects(client.start(key,'trial_8'),/attempt_closed_or_changed/);
    // A key used in the ledger before this session must not count as a
    // charge here, even when the old request has exactly the same arguments.
    const oldOp=uuid();
    if (real) await stock.debit(reopened,owner,oldOp,5,2,'locked');
    const next=await client.start(uuid(),'stage_2');
    const previous = real ? client : attempts(reopened,owner,{...stock,
      async receipt() { return {operation:oldOp,revision:6,item:'locked'}; },
    });
    await assert.rejects(previous.consume(next.id,oldOp,5,2,'locked'),/attempt_operation_reused/);
    assert.notEqual(next.id,id);
    assert.equal(next.opening[1].qty,1);
    await assert.rejects(client.consume(next.id,op,0,0,potion.id),/attempt_operation_reused/);
    // A WebView disappears without finish and loses its local attempt id.
    const lost=uuid();
    const revision=real?6:5;
    const receipt=await client.consume(next.id,lost,revision,1,'split');
    const fresh=attempts(second,owner,stock);
    await assert.rejects(fresh.start(uuid(),'stage_3'),/attempt_active/);
    assert.deepEqual(await fresh.active(),{id:next.id,encounter:'stage_2'});
    const stranger=attempts(first,other,stock);
    assert.equal(await stranger.active(),null);
    await assert.rejects(stranger.abandon(next.id),/attempt_missing/);
    const abandoned=await fresh.abandon(next.id);
    assert.equal(abandoned.abandoned,true);
    assert.equal(await fresh.active(),null);
    assert.deepEqual(await client.consume(next.id,lost,revision,1,'split'),receipt);
    await assert.rejects(client.consume(next.id,uuid(),revision+1,2,'locked'),/attempt_missing/);
    await assert.rejects(client.finish(next.id),/attempt_already_closed/);
    const later=await fresh.start(uuid(),'stage_3');
    assert.equal(later.opening[1],null,'leaving does not refund the last dose');
    assert.deepEqual(await client.abandon(next.id),abandoned,'delayed retry only acknowledges old id');
    assert.equal((await fresh.active()).id,later.id);
    const terminal=await Promise.allSettled([fresh.finish(later.id),client.abandon(later.id)]);
    assert.equal(terminal.filter(x=>x.status==='fulfilled').length,1);
    assert.match(terminal.find(x=>x.status==='rejected').reason.message,/attempt_already_closed/);
    assert.equal(await fresh.active(),null);
  } finally { await reopened.end(); }
  const remaining=await stock.read(first,owner);
  assert.equal(remaining[0],null);
  assert.equal(remaining[1],null);
  assert.equal(remaining[2].qty,real?3:4);
  assert.equal((await one(first,'SELECT count(*)::int n FROM attempt_lab.uses WHERE player=$1',[owner])).n,6);
  console.log('PASS #466 admission: two clients, rollback, replay, restart, fifth allowed, sixth refused, closed fight, explicit abandon, stock:',real?'#575':'consumeBelt');
} finally { await first.end(); await second.end(); }
