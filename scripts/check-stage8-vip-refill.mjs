// #466. Synthetic PG17 only, following the eleven-trigger clone.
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
  export { refill } from './vip-refill.mjs';
`,resolveDir:process.cwd()+'/scripts/fixtures'},
  bundle:true,platform:'node',format:'esm',write:false});
const {attempts,refill}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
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
const start=async()=> (await battles.start(uuid(),'trial_8')).id;
const settle=(id,tier,outcome='paid_win')=>first.query(`INSERT INTO attempt_lab.settled
  (fight,settlement_id,outcome,vip_tier) VALUES($1,$2,$3,$4)`,[id,uuid(),outcome,tier]);
const enable=db=>db.query("SET territory.vip_lab='synthetic'");
try {
  assert.match((await one(first,'SHOW server_version')).server_version,/^17\./);
  assert.equal((await one(first,`SELECT count(*)::int n FROM pg_trigger
    WHERE tgrelid='public.players'::regclass AND NOT tgisinternal AND tgenabled='O'`)).n,11);
  await first.query("SET territory.stock_lab='synthetic'; SET territory.attempt_lab='synthetic'");
  await first.query(fixture('stage8-consumable-registry.sql'));
  await first.query(fixture('stage8-belt-attempt.sql'));
  const install=readFileSync('scripts/fixtures/stage8-vip-refill.sql','utf8');
  await assert.rejects(first.query(install),/vip_lab_only/);
  await first.query('ROLLBACK');
  await Promise.all([enable(first),enable(second)]);
  await first.query(install);
  await first.query('INSERT INTO public.players(id,level,game_state) VALUES($1,1,$3),($2,1,$3)',[owner,other,state]);
  await first.query(`INSERT INTO stock_lab.stock(owner,evidence,belt,bag) VALUES($1,$2,$3,stock_lab.project($4,false))`,
    [owner,uuid(),JSON.stringify(belt),JSON.stringify(bag)]);
  const initial=await read();
  const quit=await start();
  await assert.rejects(settle(quit,3),/vip_not_completed/);
  await battles.abandon(quit);
  await assert.rejects(settle(quit,3),/vip_not_completed/);
  await assert.rejects(refill(second,owner,quit),/vip_not_completed/);
  const denied=await start();
  await battles.finish(denied);
  await settle(denied,2);
  assert.equal((await refill(first,owner,denied)).changed,false,'ignore game_state VIP10');
  assert.deepEqual(await read(),initial);
  const old=await start();
  await battles.finish(old);
  await settle(old,3);
  const id=await start();
  await assert.rejects(refill(second,owner,old),/vip_superseded/);
  await battles.consume(id,uuid(),0,0,'belt_0');
  await assert.rejects(refill(second,owner,id),/vip_not_completed/);
  await first.query('UPDATE public.players SET arena_wins=100 WHERE id=$1',[owner]);
  await battles.finish(id);
  await assert.rejects(refill(second,owner,id),/vip_unsettled/);
  await second.query('SET ROLE authenticated');
  await assert.rejects(second.query('SELECT * FROM attempt_lab.settled'),/permission denied/);
  await second.query('RESET ROLE');
  await settle(id,3);
  await assert.rejects(refill(second,other,id),/vip_not_completed/);
  const spent=await read();
  assert.equal(spent.belt[0],null);
  await first.query(`CREATE FUNCTION attempt_lab.abort_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'simulated_receipt_failure'; END $$;
    CREATE TRIGGER abort_write BEFORE UPDATE ON attempt_lab.settled FOR EACH ROW
    WHEN (current_setting('territory.fail_receipt',true)='yes') EXECUTE FUNCTION attempt_lab.abort_write();
    SET territory.fail_receipt='yes'`);
  await assert.rejects(refill(first,owner,id),/simulated_receipt_failure/);
  await first.query("SET territory.fail_receipt='no'");
  assert.deepEqual(await read(),spent);
  const results=await Promise.all([refill(first,owner,id),refill(second,owner,id)]);
  assert.deepEqual(results[0],results[1]);
  assert.equal(results[0].changed,true);
  const filled=await read();
  assert.equal(filled.revision,2);
  assert.equal(filled.belt[0].qty,5);
  assert.equal(filled.bag.find(i=>i.type==='potion').qty,2);
  assert.equal(filled.belt[1].qty,1,'no unlock after opening');
  assert.deepEqual(filled.game_state.inventory[0],material);
  assert.deepEqual([filled.gold,filled.gems],[initial.gold,initial.gems]);
  const loss=await start();
  await battles.consume(loss,uuid(),2,0,'belt_0');
  await battles.finish(loss);
  await settle(loss,3,'completed_loss');
  assert.equal((await refill(first,owner,loss)).changed,true);
  const final=await read();
  assert.equal(final.belt[0].qty,5);
  assert.equal(final.belt[1].qty,5);
  assert.equal(final.bag.length,1);
  assert.equal(final.bag[0].qty,1);
  assert.equal(final.revision,4);
  const reopened=await connect();
  try {
    await enable(reopened);
    assert.deepEqual(await refill(reopened,owner,id),results[0]);
    await assert.rejects(refill(reopened,owner,old),/vip_superseded/);
    assert.deepEqual(await read(),final);
  } finally { await reopened.end(); }
  const stale=await start();
  await battles.finish(stale);
  await settle(stale,3);
  // A separately confirmed inventory operation supersedes the closing version.
  await stock.debit(first,owner,uuid(),4,0,'belt_0');
  const changed=await read();
  assert.equal(changed.belt[0].qty,4);
  await assert.rejects(refill(second,owner,stale),/vip_stale_stock/);
  assert.deepEqual(await read(),changed);
  assert.equal((await one(first,'SELECT receipt FROM attempt_lab.settled WHERE fight=$1',[stale])).receipt,null);
  // Only the server-side fixture can attest a reward. Its id identifies
  // both settlement and stock receipt. A retry can never supply a new lot.
  const award=async (fight, ticket=uuid())=>{
    await first.query(`INSERT INTO attempt_lab.awards(id,fight,player,vip_tier,lot)
      VALUES($1,$2,$3,3,$4)`,[ticket,fight,owner,{...potion,id:'from-reward',qty:3}]);
    return ticket;
  };
  const pay=async (db,ticket,uid=owner)=>
    (await one(db,'SELECT attempt_lab.pay_award($1,$2) AS result',[uid,ticket])).result;
  await assert.rejects(pay(first,await award(quit)),/award_not_completed/);
  await assert.rejects(pay(first,await award(loss)),/award_already_settled/);
  const win=await start();
  await battles.consume(win,uuid(),5,0,'belt_0');
  const beforePayment=await read();
  const ticket=await award(win);
  await assert.rejects(pay(first,ticket),/award_not_completed/);
  await battles.finish(win);
  await assert.rejects(pay(second,ticket,other),/award_unavailable/);
  await second.query('SET ROLE authenticated');
  await assert.rejects(pay(second,ticket),/permission denied/);
  await second.query('RESET ROLE');
  await assert.rejects(refill(second,owner,win),/vip_unsettled/);
  assert.deepEqual(await read(),beforePayment);
  await first.query(`CREATE TRIGGER abort_payment BEFORE INSERT ON attempt_lab.settled FOR EACH ROW
    WHEN (current_setting('territory.fail_receipt',true)='yes') EXECUTE FUNCTION attempt_lab.abort_write();
    SET territory.fail_receipt='yes'`);
  await assert.rejects(pay(first,ticket),/simulated_receipt_failure/);
  await first.query("SET territory.fail_receipt='no'");
  assert.deepEqual(await read(),beforePayment);
  assert.equal(await stock.receipt(first,owner,ticket),undefined);
  const payments=await Promise.all([pay(first,ticket),pay(second,ticket)]);
  assert.deepEqual(payments[0],payments[1]);
  const paid=await read();
  assert.equal(paid.revision,7);
  assert.equal(paid.bag.filter(i=>i.id==='from-reward').length,1);
  // Corrupt only a synthetic proof: same revision but the wrong lot.
  await first.query(`UPDATE stock_lab.receipts SET request=jsonb_set(request,'{lot,qty}','999')
    WHERE owner=$1 AND operation=$2`,[owner,ticket]);
  await assert.rejects(refill(second,owner,win),/vip_stale_stock/);
  assert.deepEqual(await read(),paid);
  await first.query(`UPDATE stock_lab.receipts SET request=jsonb_set(request,'{lot,qty}','3')
    WHERE owner=$1 AND operation=$2`,[owner,ticket]);
  await first.query("SET territory.fail_receipt='yes'");
  await assert.rejects(refill(first,owner,win),/simulated_receipt_failure/);
  await first.query("SET territory.fail_receipt='no'");
  assert.deepEqual(await read(),paid,'VIP rollback must not undo the award');
  assert.deepEqual(await pay(first,ticket),payments[0]);
  const topUp=await refill(second,owner,win);
  assert.equal(topUp.changed,true);
  assert.equal(topUp.settlement,ticket);
  const done=await read();
  assert.equal(done.revision,8);
  assert.equal(done.belt[0].qty,5);
  assert.equal(done.bag.reduce((n,i)=>n+i.qty,0),2);
  assert.equal(done.bag.find(i=>i.id==='from-reward').qty,2);
  assert.deepEqual(done.game_state.inventory[0],material);
  assert.deepEqual([done.gold,done.gems],[initial.gold,initial.gems]);
  assert.deepEqual(await pay(second,ticket),payments[0]);
  assert.deepEqual(await refill(first,owner,win),topUp);
  assert.deepEqual(await read(),done);
  console.log('PASS #466 verified reward before refill, two devices, exact replay');
  console.log('PASS #466 VIP: stale stock, premature settlement, win, loss, abandon, old attempt, locked slot, rollback, replay, VIP2/3, two devices');
} finally { await first.end(); await second.end(); }
