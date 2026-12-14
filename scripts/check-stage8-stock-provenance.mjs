// #125 and #466. Disposable PG17 only. Reconcile in read-only transactions.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Client } from 'pg';
import { stockRegressions } from './fixtures/belt-regressions.mjs';

const url=new URL(process.env.STAGE8_TEST_DATABASE_URL);
assert(['postgres:','postgresql:'].includes(url.protocol) && url.hostname==='127.0.0.1'
  && url.pathname==='/territory_stage8_ci' && !url.search && !url.hash);
const fixture=file=>readFileSync('scripts/fixtures/'+file,'utf8');
const bundle=await build({stdin:{contents:`
  export { trialReader } from './stage8-trial-view.mjs';
  export { trialRound } from './stage8-trial-round.mjs';
  export { generateTrial,PVE_STONE_COST } from '../../src/game/engine.ts';
  export { buildTrialGauntlet } from '../../src/game/trialGauntlet.ts';
  export { recoverDaily, dailyReader, dailyView, stockView } from './stage8-daily-recovery.mjs';
  export { transferOrRefresh, recoverTransfer, transferReader } from './stage8-transfer-refresh.mjs';
  export { transfer } from './belt-transfer.mjs';
  export { refill } from './vip-refill.mjs';
  export { attempts } from './belt-attempt.mjs';
`,resolveDir:process.cwd()+'/scripts/fixtures'},
  bundle:true,platform:'node',format:'esm',write:false,
  plugins:[{name:'offline-arena-zones',setup(b){
    b.onResolve({filter:/^\.\/supabase$/},()=>({path:'offline',namespace:'offline'}));
    b.onLoad({filter:/.*/,namespace:'offline'},()=>({contents:'export const supabase=null'}));
  }}]});
const {trialReader,trialRound,generateTrial,PVE_STONE_COST,buildTrialGauntlet,attempts,transfer,transferOrRefresh,recoverTransfer,transferReader,refill,recoverDaily,dailyReader,dailyView,stockView}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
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
// Optional long runs use separate fresh databases for each bag size.
const history=process.argv.includes('--history');
if (history && process.argv.includes('--wide')) {
  for (let i=0;i<30;i++) bag.push({...elixir,id:uuid(),effect:{stat:'attack',value:i+50}});
}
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
async function fault(sql,args,expected,detail) {
  await first.query('BEGIN');
  try {
    await first.query(sql,args);
    const result=await one(first,'SELECT * FROM stock_lab.reconcile_detail($1,$2)',[owner,(await read()).game_state]);
    assert.equal(result.verdict,expected);
    if (detail) assert.deepEqual(result,{verdict:expected,...detail});
  } finally { await first.query('ROLLBACK'); }
}
async function measureHistory() {
  let snapshot=await read();
  const sum=({bag,belt})=>bag.concat(belt).reduce((s,i)=>s+(i?.qty||0),0);
  const initial=sum(snapshot);
  for (let i=0;i<1024;i++) {
    const move={revision:i,operation:uuid(),action:i%2?'equip':'return',
      index:i%2?snapshot.bag.findIndex(x=>x.type==='potion'):0};
    const result=await transfer(i%2?second:first,owner,move);
    snapshot=await read();
    assert.equal(snapshot.revision,i+1);
    assert.equal(sum(snapshot),initial);
    if (![64,256,1024].includes(i+1)) continue;
    assert.deepEqual(await transfer(first,owner,move),result);
    const metrics=await one(first,`SELECT count(*)::int AS moves,
      pg_total_relation_size('stock_lab.movements')::int movement_bytes,
      pg_total_relation_size('stock_lab.receipts')::int receipt_bytes FROM stock_lab.movements`);
    assert.equal(metrics.moves,i+1);
    // Warm up once. Timing is diagnostic only, never a CI threshold.
    assert.equal(await check(snapshot.game_state),'matched');
    const times=[];
    for (let k=0;k<5;k++) {
      const start=performance.now();
      assert.equal(await check(snapshot.game_state),'matched');
      times.push(performance.now()-start);
    }
    console.log({bag:snapshot.bag.length,...metrics,median_ms:times.sort((a,b)=>a-b)[2].toFixed(1)});
  }
  const target=await one(first,'SELECT operation FROM stock_lab.movements WHERE revision=512');
  await fault("UPDATE stock_lab.movements SET new_bag='[]' WHERE revision=512",[],'unproven_movement',
    {verified_revision:'511',failed_operation:target.operation});
  assert.equal(await check(snapshot.game_state),'matched');
  console.log('PASS #466 long history, replay, corruption at 512 and rollback');
}

// Only the synthetic issuer reads the existing calendar reward. A client
// command can neither choose an amount nor provide a replacement save.
async function dailyProof() {
  const daily=await build({entryPoints:['src/game/progression.ts'],bundle:true,platform:'node',format:'esm',write:false,
    plugins:[{name:'offline',setup(b){
      b.onResolve({filter:/^\.\/(actions|live)$/},()=>({path:'stub',namespace:'offline'}));
      b.onLoad({filter:/.*/,namespace:'offline'},()=>({contents:'export const grantRewards=null, updateProgress=null, useLive=null'}));
    }}]});
  const {claimDaily,dayKey}=await import('data:text/javascript;base64,'+Buffer.from(daily.outputFiles[0].text).toString('base64'));
  const now=Number((await one(first,'SELECT floor(extract(epoch FROM now())*1000) ms')).ms);
  const earned=claimDaily({...state,inventory:[],dailyReward:{streak:6,lastDay:dayKey(now-86400000)}},now);
  assert.equal(earned.inventory.length,1);
  const claim=(db,date,uid=owner)=>one(db,'SELECT stock_lab.claim_day($1,$2) AS receipt',[uid,date])
    .then(row=>row.receipt);
  // Only test setup can insert prior days. The normal command always uses
  // the server clock, including when the two connections use different zones.
  const seed=days=>first.query(`INSERT INTO stock_lab.daily_claims(owner,claimed_at)
    SELECT $1, (($2::date-i)+time '23:59:59.999999') AT TIME ZONE 'UTC'
    FROM generate_series(1,$3::int) i`,[owner,day,days]);
  const expected=async streak=>{
    const result=await claim(first,day);
    assert.equal(result.streak,streak);
    assert.equal(result.ticket,streak%7===0?result.receipt:null);
    return result;
  };
  const day=dayKey(now);
  await assert.rejects(claim(first,day,other),/daily_unavailable/);
  await assert.rejects(claim(first,null),/daily_wrong_day/);
  await assert.rejects(claim(first,dayKey(now+86400000)),/daily_wrong_day/);
  await assert.rejects(claim(first,dayKey(now-86400000)),/daily_wrong_day/);
  await first.query('BEGIN');
  try {
    // A forged streak in the writable snapshot is not an entitlement.
    await first.query(`UPDATE public.players SET game_state=jsonb_set(game_state,'{dailyReward}',$2)
      WHERE id=$1`,[owner,{streak:6,lastDay:dayKey(now-86400000)}]);
    await expected(1);
    assert.equal((await one(first,'SELECT count(*)::int n FROM stock_lab.daily_awards')).n,0);
  } finally { await first.query('ROLLBACK'); }
  await first.query('BEGIN');
  try {
    await seed(6);
    await first.query('DELETE FROM stock_lab.daily_claims WHERE day_utc=$1::date-1',[day]);
    await expected(1);
  } finally { await first.query('ROLLBACK'); }
  await first.query('BEGIN');
  try {
    await seed(13);
    await first.query(`INSERT INTO stock_lab.daily_awards(owner,earned_on,ticket,lot)
      SELECT owner,day_utc,receipt,stock_lab.daily_lot(receipt)
      FROM stock_lab.daily_history WHERE streak=7`);
    await expected(14);
    const old=await claim(first,dayKey(now-7*86400000));
    assert.equal(old.streak,7);
    assert.equal(old.ticket,old.receipt);
    assert.equal((await one(first,'SELECT count(*)::int n FROM stock_lab.daily_awards')).n,2);
  } finally { await first.query('ROLLBACK'); }

  await seed(6);
  // Force the ticket insert to fail after today's attendance insert.
  await first.query(`CREATE FUNCTION stock_lab.reject_test_day() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'daily_ticket_failure'; END $$;
    CREATE TRIGGER reject_test_day BEFORE INSERT ON stock_lab.daily_awards FOR EACH ROW
    WHEN (current_setting('territory.day_fault',true)='on') EXECUTE FUNCTION stock_lab.reject_test_day();
    SET territory.day_fault='on'`);
  await assert.rejects(claim(first,day),/daily_ticket_failure/);
  await first.query("SET territory.day_fault='off'");
  assert.equal((await one(first,'SELECT count(*)::int n FROM stock_lab.daily_claims')).n,6);
  const future=uuid();
  await first.query('BEGIN');
  try {
    await first.query(`INSERT INTO stock_lab.daily_awards(owner,ticket,earned_on,lot)
      VALUES($1,$2,$3::date+2,stock_lab.daily_lot($2))`,[owner,future,day]);
    await assert.rejects(applyDaily(first,owner,future),/daily_unavailable/);
  } finally { await first.query('ROLLBACK'); }
  const snapshot=await read();
  await first.query("SET TIME ZONE 'Pacific/Kiritimati'");
  await second.query("SET TIME ZONE 'Pacific/Honolulu'");
  // Prove the recorded timestamp is sampled after the owner lock, even
  // when a second device has already started its statement.
  await first.query('BEGIN');
  let queued;
  let fence;
  try {
    await first.query('SELECT id FROM public.players WHERE id=$1 FOR UPDATE',[owner]);
    queued=claim(second,day);
    const deadline=Date.now()+5000;
    while (!(await one(first,'SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) blocked',
      [second.processID])).blocked) {
      assert.ok(Date.now()<deadline,'second device did not wait on owner');
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    fence=(await one(first,'SELECT clock_timestamp()::text AS ts')).ts;
  } finally { await first.query('ROLLBACK'); }
  const [a,b]=await Promise.all([claim(first,day),queued]);
  assert.equal((await one(first,'SELECT claimed_at >= $1::timestamptz AS fresh FROM stock_lab.daily_claims WHERE receipt=$2',
    [fence,a.receipt])).fresh,true);
  await first.query('RESET TIME ZONE');
  await second.query('RESET TIME ZONE');
  assert.deepEqual(a,b);
  assert.deepEqual(a,{day,streak:7,receipt:a.ticket,ticket:a.ticket});
  assert.deepEqual(await read(),snapshot);
  const ticket=a.ticket;
  const lot={...earned.inventory[0],id:'daily_'+ticket};
  assert.deepEqual((await one(first,'SELECT lot FROM stock_lab.daily_awards WHERE ticket=$1',[ticket])).lot,lot);
  await assert.rejects(first.query("UPDATE stock_lab.daily_awards SET lot=jsonb_set(lot,'{qty}','6')"),/check constraint/);
  await assert.rejects(first.query(`INSERT INTO stock_lab.daily_awards(owner,ticket,earned_on,lot)
    VALUES($1,$2,$3,stock_lab.daily_lot($2))`,[owner,uuid(),day]),/duplicate key/);
  const reconnect=await connect();
  try {
    await reconnect.query("SET territory.provenance_lab='synthetic'");
    assert.deepEqual(await claim(reconnect,day),a);
  } finally { await reconnect.end(); }
  await first.query('BEGIN');
  try {
    await first.query('DELETE FROM stock_lab.daily_claims WHERE day_utc=$1::date-3',[day]);
    await assert.rejects(applyDaily(first,owner,ticket),/daily_history_conflict/);
  } finally { await first.query('ROLLBACK'); }
  console.log('PASS #125 daily entitlement: UTC, gap, day 14, forged save, rollback, two devices, reconnect, missing evidence');
  return {ticket,lot,day,now,claimDaily};
}

const applyDaily=async(db,id,ticket)=>(await one(db,
  'SELECT stock_lab.apply_daily($1,$2) AS result',[id,ticket])).result;

async function recoveryProof({claimDaily,now,day,lot}) {
  const id=uuid(), proof=uuid();
  const prior={...lot,id:'existing',qty:3};
  const opening={...state,inventory:[material,prior],
    dailyReward:{streak:6,lastDay:new Date(now-86400000).toISOString().slice(0,10)}};
  const local=claimDaily(structuredClone(opening),now);
  const quantities=s=>s.inventory.filter(i=>i.type==='potion').map(i=>i.qty);
  assert.deepEqual(quantities(local),[8]);
  await first.query('INSERT INTO public.players(id,level,game_state) VALUES($1,1,$2)',[id,opening]);
  await first.query('INSERT INTO stock_lab.stock(owner,evidence,belt,bag) VALUES($1,$2,$3,$4)',
    [id,proof,JSON.stringify(belt),JSON.stringify([prior])]);
  await first.query(`INSERT INTO stock_lab.openings(evidence,owner,reviewer,valid_until,belt,bag)
    SELECT evidence,owner,'synthetic',now()+interval '1 hour',belt,bag FROM stock_lab.stock WHERE owner=$1`,[id]);
  await first.query(`INSERT INTO stock_lab.daily_claims(owner,claimed_at)
    SELECT $1,($2::date-i)::timestamp AT TIME ZONE 'UTC' FROM generate_series(1,6) i`,[id,day]);
  const context={owner:id,day,revision:'0'};
  assert.equal(dailyView(context,await recoverDaily(second,id,day)),null);
  const {ticket}= (await one(first,'SELECT stock_lab.claim_day($1,$2) receipt',[id,day])).receipt;
  assert.equal(await recoverDaily(second,id,day),null);
  const writer=await connect();
  try {
    await writer.query("SET territory.provenance_lab='synthetic'; BEGIN");
    await applyDaily(writer,id,ticket);
    assert.equal(await recoverDaily(second,id,day),null);
    await writer.query('COMMIT'); // discard the result, persist no ticket on device
  } finally { await writer.end(); }
  const saved=async()=> (await one(first,'SELECT game_state FROM public.players WHERE id=$1',[id])).game_state;
  const server=await saved();
  assert.deepEqual(quantities(server),[3,5]);
  assert.equal(await check(local,id),'snapshot_conflict');
  const twice=claimDaily(structuredClone(server),now);
  assert.equal(quantities(twice).reduce((a,b)=>a+b),13);
  assert.equal(await check(twice,id),'snapshot_conflict');
  const reader=await connect();
  try {
    await reader.query("SET territory.provenance_lab='synthetic'; BEGIN READ ONLY");
    const reply=await recoverDaily(reader,id,day);
    assert.equal(reply.ticket,ticket);
    const view=dailyView(context,reply);
    assert.equal(view.revision,'1');
    assert.deepEqual(view.belt,belt);
    assert.deepEqual(view.bag.slice().sort((a,b)=>a.qty-b.qty),[prior,{...lot,id:'daily_'+ticket}]);
    assert.deepEqual(dailyView({...context,revision:view.revision},await recoverDaily(reader,id,day)),view);
    assert.equal(dailyView({...context,owner},reply),null);
    assert.equal(dailyView(context,{...reply,revision:null}),null);
    assert.equal(dailyView(context,{...reply,belt:[]}),null);
    assert.equal(dailyView({...context,day:'2000-01-01'},reply),null);
    assert.equal(await recoverDaily(reader,id,'2000-01-01'),null);
    await reader.query('COMMIT');
  } finally { await reader.end(); }
  await first.query('BEGIN');
  try {
    await first.query('DELETE FROM stock_lab.receipts WHERE owner=$1 AND operation=$2',[id,ticket]);
    assert.equal(await recoverDaily(first,id,day),null);
  } finally { await first.query('ROLLBACK'); }
  assert.deepEqual(await saved(),server);
  console.log('PASS #125/#466 recovery: lost reply, exact [3,5], reject [8] and 13, missing receipt, stale reply after spend');
}

async function exerciseDaily({ticket,lot,day},before) {
  const proposed={...before.game_state,inventory:[...before.game_state.inventory,lot]};
  assert.equal(await check(proposed),'snapshot_conflict');
  await assert.rejects(first.query('UPDATE public.players SET game_state=$1 WHERE id=$2',
    [proposed,owner]),/stock_conflict/);
  await first.query("SET territory.proof_fault='on'");
  await assert.rejects(applyDaily(first,owner,ticket),/test_receipt_failure/);
  await first.query("SET territory.proof_fault='off'");
  assert.deepEqual(await read(),before);
  assert.equal((await one(first,'SELECT applied_revision FROM stock_lab.daily_awards WHERE ticket=$1',[ticket])).applied_revision,null);
  const [a,b]=await Promise.all([applyDaily(first,owner,ticket),applyDaily(second,owner,ticket)]);
  assert.deepEqual(a,b);
  assert.deepEqual(a,{operation:ticket,revision:before.revision+1});
  const after=await read();
  assert.deepEqual(after.game_state,proposed);
  assert.equal(after.revision,a.revision);
  const delayed=await recoverDaily(first,owner,day);
  assert.equal(delayed.ticket,ticket);
  assert.equal(after.gold,before.gold);
  assert.equal(after.gems,before.gems);
  assert.equal(await check(after.game_state),'matched');
  assert.equal(await check(before.game_state),'snapshot_conflict');
  await fault("UPDATE stock_lab.receipts SET request=jsonb_set(request,'{lot,qty}','6') WHERE operation=$1",
    [ticket],'unproven_daily',{verified_revision:String(before.revision),failed_operation:ticket});
  await fault('DELETE FROM stock_lab.daily_claims WHERE receipt=$1',[ticket],'unproven_daily');
  await fault('DELETE FROM stock_lab.daily_awards WHERE ticket=$1',[ticket],'unproven_daily');
  await first.query('BEGIN');
  try {
    await first.query('DELETE FROM stock_lab.receipts WHERE operation=$1',[ticket]);
    await first.query('UPDATE stock_lab.stock SET revision=$1,bag=$2 WHERE owner=$3',
      [before.revision,JSON.stringify(before.bag),owner]);
    await first.query('UPDATE public.players SET game_state=$1 WHERE id=$2',[before.game_state,owner]);
    assert.equal((await one(first,'SELECT stock_lab.reconcile($1,$2) status',[owner,before.game_state])).status,'broken_chain');
    await assert.rejects(applyDaily(first,owner,ticket),/daily_receipt_conflict/);
  } finally { await first.query('ROLLBACK'); }
  const login=()=>({owner,session:{},day,revision:'0'});
  let screen=login();
  const recover=dailyReader(()=>screen);
  const beforeTransfer=await holdStockRead(recover,second);
  await transfer(first,owner,{action:'return',index:0,revision:after.revision,operation:uuid()});
  const returned=await read();
  screen.revision=String(returned.revision);
  beforeTransfer.release();
  assert.equal(await beforeTransfer.reply,null);
  // Both devices saw the old bag. The first returned a belt lot, so a
  // matching external id at the same position can now mean a different lot.
  const index=after.bag.findIndex((item,i)=>item.id===returned.bag[i]?.id &&
    item.qty!==returned.bag[i].qty);
  assert.ok(index>=0,'fixture must change a lot without changing its external id');
  const stale=Object.freeze({action:'equip',index,revision:after.revision,operation:uuid()});
  const refresh=await transferOrRefresh(second,owner,stale);
  assert.deepEqual(refresh,{status:'reselect',stock:{owner,revision:String(returned.revision),
    bag:returned.bag,belt:returned.belt}});
  assert.equal((await one(first,'SELECT count(*)::int n FROM stock_lab.receipts WHERE operation=$1',
    [stale.operation])).n,0);
  assert.deepEqual(await read(),returned);
  await assert.rejects(transferOrRefresh(second,owner,{...stale,revision:returned.revision+1}),
    /transfer_refresh_unverified/);
  // Explicit new choice with a new operation, never rebase the old index.
  const selected={action:'equip',index:refresh.stock.bag.findIndex(x=>x.id===lot.id),
    revision:Number(refresh.stock.revision),operation:uuid()};
  const confirmed=await transferOrRefresh(second,owner,selected);
  assert.equal(confirmed.status,'confirmed');
  assert.equal(confirmed.receipt.operation,selected.operation);
  await assert.rejects(transferOrRefresh(first,owner,{...stale,operation:selected.operation}),
    /transfer_operation_reused/);
  const loaded=await read();
  assert.equal(loaded.belt[0].qty,5);
  assert.deepEqual(loaded.belt[0].effect,lot.effect);
  // Inventory-only scenario with no Trials opening or combat state.
  const fight=(await battles.start(uuid(),'stock_only_9')).id;
  const debit=uuid();
  const args=[fight,debit,loaded.revision,0,loaded.belt[0].id];
  const beforeSpend=await holdStockRead(recover,second);
  const spent=await battles.consume(...args);
  assert.equal(spent.remaining,4);
  const moved=await read();
  const staleDebit=uuid();
  await assert.rejects(attempts(second,owner,stock).consume(fight,staleDebit,loaded.revision,0,loaded.belt[0].id),
    /stock_revision/);
  assert.equal((await one(first,'SELECT count(*)::int n FROM attempt_lab.uses WHERE operation=$1',
    [staleDebit])).n,0);
  await assert.rejects(transferOrRefresh(second,owner,stale),/transfer_active/);
  assert.equal(moved.belt[0].qty,4);
  // Reopening the same account resets local revision knowledge. Only the
  // login identity can distinguish the delayed snapshot of five from four.
  const receiptCount=()=>one(first,'SELECT count(*) FROM stock_lab.receipts WHERE owner=$1',[owner]);
  const count=await receiptCount();
  screen=login();
  beforeSpend.release();
  assert.equal(await beforeSpend.reply,null);
  const expected={owner,revision:String(moved.revision),belt:moved.belt,bag:moved.bag};
  assert.deepEqual(await recover(second),expected);
  const previousDay=await holdStockRead(recover,second);
  screen.day='2000-01-01';
  previousDay.release();
  assert.equal(await previousDay.reply,null);
  screen.day=day;
  const previousOwner=await holdStockRead(recover,second);
  screen.owner=other;
  previousOwner.release();
  assert.equal(await previousOwner.reply,null);
  screen=login();
  const oldRequest=await holdStockRead(recover,second);
  assert.deepEqual(await recover(first),expected);
  oldRequest.release();
  assert.equal(await oldRequest.reply,null);
  const failure={query:async()=>{throw Error('daily_response_lost');}};
  const lateError=recover(failure);
  screen=login();
  assert.equal(await lateError,null);
  await assert.rejects(recover(failure),/daily_response_lost/);
  assert.deepEqual(await recover(second),expected);
  assert.deepEqual(await read(),moved);
  assert.deepEqual(await receiptCount(),count);
  screen=null;
  assert.equal(await recover({query:()=>assert.fail('logged out')}),null);
  console.log('PASS #125/#466 daily session: stale transfer, five to four, relogin, day, owner, reordered reads, late error');
  assert.equal(moved.bag.some(row=>row.id===lot.id),false);
  const reconnect=await connect();
  try {
    await reconnect.query("SET territory.provenance_lab='synthetic'");
    const context={owner,day,revision:String(moved.revision)};
    assert.equal(dailyView(context,delayed),null);
    const latest=dailyView(context,await recoverDaily(reconnect,owner,day));
    assert.deepEqual(latest.bag,moved.bag);
    assert.deepEqual(latest.belt,moved.belt);
    assert.deepEqual(await applyDaily(reconnect,owner,ticket),a);
    assert.deepEqual(await attempts(reconnect,owner,stock).consume(...args),spent);
  } finally { await reconnect.end(); }
  assert.deepEqual(await read(),moved);
  assert.equal(await check(moved.game_state),'matched');
  await battles.abandon(fight);
  assert.deepEqual(await transferOrRefresh(first,owner,selected),confirmed);
  const back=await transferOrRefresh(second,owner,{action:'return',index:0,
    revision:loaded.revision,operation:uuid()});
  assert.equal(back.status,'reselect');
  const current={owner,revision:String(moved.revision)};
  assert.equal(stockView(current,refresh.stock),null);
  assert.equal(stockView({...current,owner:other},back.stock),null);
  assert.deepEqual(stockView(current,back.stock),back.stock);
  assert.deepEqual(back.stock.belt,moved.belt);
  assert.deepEqual(await read(),moved);
  console.log('PASS #125/#466 transfer refresh: same id shifted, no automatic retry, stale debit, receipt replay');
  console.log('PASS #125/#466 daily: 5 granted, 1 spent, 4 left after reconnect and replay, two sessions, rollback, tamper');
}

// The parent keeps just the serialized intent across process exits. No
// result or database connection survives from writer to reader.
async function restartChild(mode,id) {
  const pending=JSON.parse(readFileSync(0,'utf8'));
  await first.query("SET territory.transfer_lab='synthetic'; SET territory.provenance_lab='synthetic'");
  if (mode==='read') {
    await first.query('BEGIN READ ONLY');
    const reply=await recoverTransfer(first,id,pending);
    await first.query('COMMIT');
    process.stdout.write(JSON.stringify(reply));
    return;
  }
  assert.ok(mode==='before' || mode==='after');
  assert.equal(pending.owner,id);
  await second.query("SET territory.transfer_lab='synthetic'; BEGIN READ ONLY");
  const writer={query:async(sql,args)=>{
    if (sql!=='COMMIT') return first.query(sql,args);
    // A reader racing the transaction must not interpret a missing
    // receipt as a rejection or see the uncommitted stock.
    assert.deepEqual(await recoverTransfer(second,id,pending),{status:'pending'});
    await second.query('COMMIT');
    if (mode==='after') await first.query(sql,args);
    // Terminate the process before transfer can deliver any result.
    process.exit(0);
  }};
  await transferOrRefresh(writer,id,pending.command);
  assert.fail('writer unexpectedly returned');
}

// Delay delivery after PostgreSQL has produced its snapshot. The second
// device is free to commit while the first device still has no response.
async function holdStockRead(read,db) {
  let release,ready;
  const gate=new Promise(resolve=>{release=resolve;});
  const captured=new Promise(resolve=>{ready=resolve;});
  const reply=read({query:async(...args)=>{
    const result=await db.query(...args);
    ready();
    await gate;
    return result;
  }});
  await Promise.race([captured,reply.then(()=>assert.fail('expected a recovery query'))]);
  return {reply,release};
}

async function restartProof(mode) {
  const id=uuid();
  await first.query('INSERT INTO public.players(id,level,game_state) VALUES($1,1,$2)',[id,state]);
  await first.query('INSERT INTO stock_lab.stock(owner,evidence,belt,bag) VALUES($1,$2,$3,stock_lab.project($4,false))',
    [id,uuid(),JSON.stringify(belt),JSON.stringify(bag)]);
  await first.query(`INSERT INTO stock_lab.openings(evidence,owner,reviewer,valid_until,belt,bag)
    SELECT evidence,owner,'synthetic',now()+interval '1 hour',belt,bag FROM stock_lab.stock WHERE owner=$1`,[id]);
  const command={action:'return',index:0,revision:0,operation:uuid()};
  const intent=JSON.stringify({owner:id,command});
  const launch=step=>execFileSync(process.execPath,[process.argv[1],'--restart-child',step,id],
    {input:intent,encoding:'utf8',timeout:30000});
  assert.equal(launch(mode),'');
  const committed=mode==='after';
  const initial=JSON.parse(launch('read'));
  if (committed) {
    assert.equal(initial.status,'confirmed');
    assert.equal(initial.receipt.operation,command.operation);
    assert.equal(initial.stock.revision,'1');
  } else assert.deepEqual(initial,{status:'pending'});

  const login=()=>({owner:id,session:{},revision:'0',pending:JSON.parse(intent)});
  let screen=login();
  const read=transferReader(()=>screen);
  assert.deepEqual(await read(first),initial);
  // The initial read can still be pending if the process exited before COMMIT.
  // Neither that status nor an older receipt may overwrite a newer stock view.
  const oldRevision=await holdStockRead(read,first);
  screen.revision='2';
  oldRevision.release();
  assert.equal(await oldRevision.reply,null);
  screen=login();
  const delayed=await holdStockRead(read,first);

  // The other device changes a different slot before the next restart.
  const next=await transferOrRefresh(second,id,{action:'return',index:1,
    revision:committed?1:0,operation:uuid()});
  assert.equal(next.status,'confirmed');
  const snapshot=()=>one(first,`SELECT s.owner,s.revision,s.bag,s.belt,p.game_state,
    (SELECT count(*)::int FROM stock_lab.receipts WHERE owner=s.owner) AS n
    FROM stock_lab.stock s JOIN public.players p ON p.id=s.owner WHERE s.owner=$1`,[id]);
  const before=await snapshot();
  const result=JSON.parse(launch('read'));
  screen=login();
  delayed.release();
  assert.equal(await delayed.reply,null,'a previous login cannot restore a stale belt or pending status');
  assert.deepEqual(await read(first),result);
  const switched=await holdStockRead(read,first);
  screen.owner=other;
  switched.release();
  assert.equal(await switched.reply,null);
  assert.equal(await read({query:()=>assert.fail('wrong account queried')}),null);
  screen=login();
  const earlier=await holdStockRead(read,first);
  assert.deepEqual(await read(second),result);
  earlier.release();
  assert.equal(await earlier.reply,null);
  const changed=await holdStockRead(read,first);
  screen.pending.command.operation=uuid();
  changed.release();
  assert.equal(await changed.reply,null);
  screen=login();
  screen.revision=String(before.n+1);
  const stale=await holdStockRead(read,first);
  screen.revision='0';
  stale.release();
  assert.equal(await stale.reply,null);
  screen=login();
  const failure={query:async()=>{throw Error('response_lost');}};
  const oldError=read(failure);
  screen=null;
  assert.equal(await oldError,null);
  screen=login();
  await assert.rejects(read(failure),/response_lost/);
  assert.deepEqual(await read(second),result);
  console.log('PASS #466 transfer session: account switch, relogin, reordered receipts, stale error',mode);
  assert.equal(result.status,committed?'confirmed':'reselect');
  assert.equal(before.n,committed?2:1);
  assert.equal(result.stock.revision,String(before.n));
  assert.equal(result.stock.belt[1],null);
  assert.deepEqual(result.stock.belt[0],committed?null:belt[0]);
  assert.deepEqual(result.stock.bag,before.bag);
  assert.deepEqual(result.stock.belt,before.belt);
  if (committed) {
    assert.deepEqual(result.receipt,initial.receipt);
    assert.equal(result.receipt.revision,1);
    assert.equal(stockView(result.stock,initial.stock),null);
    await assert.rejects(recoverTransfer(second,id,{owner:id,command:{...command,index:1}}),
      /transfer_operation_reused/);
  } else assert.equal(result.receipt,undefined);
  await assert.rejects(recoverTransfer(second,other,JSON.parse(intent)),/transfer_wrong_owner/);
  await assert.rejects(recoverTransfer(second,id,{owner:id,command:{...command,operation:null}}),
    /transfer_invalid/);
  assert.deepEqual(await recoverTransfer(second,id,JSON.parse(intent)),result);
  assert.deepEqual(await snapshot(),before);
  await first.query('BEGIN');
  try {
    await first.query('DELETE FROM stock_lab.receipts WHERE owner=$1',[id]);
    await assert.rejects(recoverTransfer(first,id,JSON.parse(intent)),/transfer_refresh_unverified/);
  } finally { await first.query('ROLLBACK'); }
}

async function trialProof() {
  const sql=fixture('stage8-trial-strikes.sql');
  await assert.rejects(first.query(sql),/trial_lab_only/);
  await first.query("ROLLBACK; SET territory.trial_lab='synthetic'");
  await first.query(sql);
  await second.query("SET territory.trial_lab='synthetic'");
  assert.equal(PVE_STONE_COST,1);
  const id=uuid(),floor=10;
  const seed={...state,trialLevel:floor,battleStones:3};
  await first.query('INSERT INTO public.players(id,level,game_state) VALUES($1,1,$2)',[id,seed]);
  await first.query('INSERT INTO stock_lab.stock(owner,evidence,belt,bag) VALUES($1,$2,$3,stock_lab.project($4,false))',
    [id,uuid(),JSON.stringify(belt),JSON.stringify(bag)]);
  await first.query('INSERT INTO attempt_lab.trial_openings VALUES($1,10,3)',[id]);
  await first.query(`INSERT INTO stock_lab.openings(evidence,owner,reviewer,valid_until,belt,bag)
    SELECT evidence,owner,'synthetic',now()+interval '1 hour',belt,bag FROM stock_lab.stock WHERE owner=$1`,[id]);
  const snapshot=db=>one(db,`SELECT p.game_state,p.updated_at::text,t.floor_no,t.revision,t.remaining
    FROM public.players p JOIN attempt_lab.trial_state t ON t.player=p.id WHERE p.id=$1`,[id]);
  const a=attempts(first,id,stock),b=attempts(second,id,stock);
  const [fight,again]=await Promise.all([a.start(uuid(),'trial_10'),b.start(uuid(),'trial_10')]);
  assert.equal(fight.id,again.id);
  const before=await snapshot(first);
  // The clone normalizes equipment and materials on insert.
  const opening=before.game_state;
  assert.equal(opening.battleStones,3);
  assert.equal(opening.trialLevel,floor);
  assert.equal(before.revision,0);
  const strike=async(db,op,rev,session=fight.id,who=id)=>(await one(db,
    'SELECT attempt_lab.strike($1,$2,$3,$4) receipt',[who,session,op,rev])).receipt;
  await assert.rejects(strike(first,uuid(),0,uuid()),/trial_inactive/);
  await assert.rejects(strike(first,uuid(),0,fight.id,other),/trial_unverified/);
  for (const role of ['anon','authenticated','service_role']) {
    await second.query('SET ROLE '+role);
    try {
      await assert.rejects(strike(second,uuid(),0),/permission denied/);
      await assert.rejects(second.query('SELECT * FROM attempt_lab.strikes'),/permission denied/);
    } finally { await second.query('RESET ROLE'); }
  }
  // Force a failure after the provisional receipt. Neither row may survive.
  await first.query(`CREATE FUNCTION attempt_lab.fail_strike() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test_strike_failure'; END $$;
    CREATE TRIGGER fail_strike AFTER UPDATE ON public.players FOR EACH ROW
    WHEN (current_setting('territory.strike_fault',true)='on') EXECUTE FUNCTION attempt_lab.fail_strike();
    SET territory.strike_fault='on'`);
  const op=uuid();
  await assert.rejects(strike(first,op,0),/test_strike_failure/);
  await first.query("SET territory.strike_fault='off'");
  assert.deepEqual(await snapshot(second),before);

  const same=await Promise.all([strike(first,op,0),strike(second,op,0)]);
  assert.deepEqual(same[0],{operation:op,fight:fight.id,revision:1});
  assert.deepEqual(same[1],same[0]);
  await assert.rejects(strike(first,op,1),/trial_operation_reused/);
  await assert.rejects(strike(first,op,0,uuid()),/trial_operation_reused/);
  const after=await snapshot(first);
  assert.deepEqual(after.game_state,{...opening,battleStones:2});
  assert.equal(after.remaining,2);
  for (const stale of [opening,{...after.game_state,trialLevel:1}]) {
    await assert.rejects(first.query('UPDATE public.players SET game_state=$1 WHERE id=$2',[stale,id]),
      /trial_snapshot_conflict/);
  }
  const race=await Promise.allSettled([strike(first,uuid(),1),strike(second,uuid(),1)]);
  assert.equal(race.filter(x=>x.status==='fulfilled').length,1);
  assert.match(race.find(x=>x.status==='rejected').reason.message,/trial_revision/);
  const winner=race.find(x=>x.status==='fulfilled').value;
  assert.equal(winner.revision,2);

  // Discard the original device's local fight and wave. Rebuild the existing
  // gauntlet from the saved server floor, retaining the same active attempt.
  const fresh=await connect();
  try {
    await fresh.query("SET territory.trial_lab='synthetic'");
    const active=await attempts(fresh,id,stock).active();
    assert.deepEqual(active,{id:fight.id,encounter:'trial_10'});
    const current=await snapshot(fresh);
    assert.equal(current.remaining,1);
    assert.deepEqual(current.game_state,{...opening,battleStones:1});
    const waves=buildTrialGauntlet(generateTrial(current.floor_no),current.game_state.player.stats);
    assert.equal(waves[0].id,'trial_10_wave_1');
    assert.deepEqual(await strike(fresh,op,0),same[0]);
    assert.deepEqual(await strike(fresh,winner.operation,1),winner);
    assert.deepEqual(await snapshot(fresh),current);
  } finally { await fresh.end(); }
  const last=uuid();
  // The submitting process exits with no reply to its caller after the
  // database confirms the last stone. Another device retries the exact ID.
  assert.equal(execFileSync(process.execPath,[process.argv[1],'--strike-child'],{
    input:JSON.stringify([id,fight.id,last,2]),encoding:'utf8',timeout:30000
  }),'');
  assert.equal((await snapshot(first)).remaining,0);
  assert.deepEqual(await strike(second,last,2),{operation:last,fight:fight.id,revision:3});
  await assert.rejects(strike(second,uuid(),3),/trial_empty/);
  await a.abandon(fight.id);
  await assert.rejects(strike(first,uuid(),3),/trial_inactive/);
  assert.deepEqual(await strike(second,op,0),same[0]);
  const end=await snapshot(first);
  assert.equal(end.revision,3);
  await assert.rejects(trialRound(first,id,{fight:fight.id,operation:op,revision:0,
    attack:'head',blocks:['legs','belly']}),/round_missing/);
  assert.equal(end.remaining,0);
  assert.deepEqual(end.game_state,{...opening,battleStones:0});
  await first.query('BEGIN');
  try {
    await first.query('DELETE FROM attempt_lab.strikes WHERE player=$1 AND revision=2',[id]);
    await assert.rejects(strike(first,op,0),/trial_unverified/);
  } finally { await first.query('ROLLBACK'); }
  assert.deepEqual(await snapshot(second),end);
  console.log('PASS #466 trial strikes: 3 stones, two devices, rollback, stale saves, replay, floor 10 wave 1, empty');
  return id;
}

// Verify ordinary owner saves with every trial and vault trigger installed.
async function ownerSaveProof(id) {
  const db=await connect();
  try {
    await db.query("SELECT set_config('request.test_uid',$1,false)",[id]);
    await db.query('SET ROLE authenticated');
    const save=patch=>db.query('UPDATE public.players SET game_state=game_state || $2::jsonb WHERE id=$1',[id,patch]);
    assert.equal((await save({})).rowCount,1);
    await assert.rejects(save({battleStones:3}),/trial_snapshot_conflict/);
    await assert.rejects(save({trialChestOpenedFloors:[10]}),/trial_snapshot_conflict/);
    for (const table of ['trial_state','opening_chest','strikes'])
      await assert.rejects(db.query('SELECT * FROM attempt_lab.'+table),/permission denied/);
    const {game_state}=await one(db,'SELECT game_state FROM public.players WHERE id=$1',[id]);
    assert.equal(game_state.battleStones,0);
    assert.ok(!game_state.trialChestOpenedFloors?.includes(10));
    // Schema visibility alone does not make this caller a vault writer.
    // Keep the synthetic privilege change inside a rolled-back transaction.
    await db.query('RESET ROLE');
    await db.query('BEGIN');
    try {
      await db.query('GRANT USAGE ON SCHEMA attempt_lab TO authenticated');
      await db.query('SET LOCAL ROLE authenticated');
      assert.equal((await save({})).rowCount,1);
      await db.query('SAVEPOINT denied');
      await assert.rejects(db.query('SELECT * FROM attempt_lab.opening_chest'),/permission denied/);
      await db.query('ROLLBACK TO denied');
      await assert.rejects(save({trialChestOpenedFloors:[10]}),/trial_snapshot_conflict/);
      await db.query('ROLLBACK TO denied');
      await db.query("SELECT set_config('territory.vault_call',$1,true)",[uuid()]);
      await assert.rejects(save({}),/permission denied/);
    } finally { await db.query('ROLLBACK'); }
    console.log('PASS #125/#466 authenticated save: no private access, stale stones and false chest rejected');
  } finally { await db.end(); }
}

async function roundProof() {
  const id=uuid();
  await first.query('INSERT INTO public.players(id,level,game_state) VALUES($1,1,$2)',
    [id,{...state,trialLevel:10,battleStones:12}]);
  await first.query('INSERT INTO stock_lab.stock(owner,evidence,belt,bag) VALUES($1,$2,$3,stock_lab.project($4,false))',
    [id,uuid(),JSON.stringify(belt),JSON.stringify(bag)]);
  await first.query('INSERT INTO attempt_lab.trial_openings VALUES($1,10,12)',[id]);
  await first.query(`INSERT INTO stock_lab.openings(evidence,owner,reviewer,valid_until,belt,bag)
    SELECT evidence,owner,'synthetic',now()+interval '1 hour',belt,bag FROM stock_lab.stock WHERE owner=$1`,[id]);
  const session=attempts(first,id,stock);
  const {id:fight}=await session.start(uuid(),'trial_10');
  const cmd={fight,operation:uuid(),revision:0,attack:'belly',blocks:['head','chest']};
  const readRound=()=>one(first,`SELECT t.revision,t.remaining,p.game_state,p.updated_at::text
    FROM attempt_lab.trial_state t JOIN public.players p ON p.id=t.player WHERE player=$1`,[id]);
  const start=await readRound();
  await assert.rejects(trialRound(first,id,{...cmd,hero:{hp:10000}}),/round_invalid/);
  await assert.rejects(trialRound(first,id,{...cmd,blocks:['head','head']}),/round_invalid/);
  // Abort the last write, after playRound and the provisional stone debit.
  await first.query(`CREATE FUNCTION attempt_lab.fail_round() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test_round_failure'; END $$;
    CREATE TRIGGER fail_round BEFORE UPDATE ON attempt_lab.strikes FOR EACH ROW
    WHEN (current_setting('territory.round_fault',true)='on') EXECUTE FUNCTION attempt_lab.fail_round();
    SET territory.round_fault='on'`);
  await assert.rejects(trialRound(first,id,cmd),/test_round_failure/);
  await first.query("SET territory.round_fault='off'");
  assert.deepEqual(await readRound(),start);

  const random=Math.random;
  try {
    // This single-process test fixes rolls only while exercising the fixture.
    Math.random=()=>0.70;
    const [a,b]=await Promise.all([trialRound(first,id,cmd),trialRound(second,id,cmd)]);
    assert.deepEqual(a,b);
    assert.equal(a.receipt.revision,1);
    assert.equal(a.outcome.enemy.enemyId,'trial_10_wave_1');
    assert.ok(a.outcome.enemy.hp<a.outcome.enemy.maxHp);
    const after=await readRound();
    assert.equal(after.remaining,11);
    assert.deepEqual(after.game_state,{...start.game_state,battleStones:11});
    Math.random=()=>{throw Error('unexpected repeat roll');};
    assert.deepEqual(await trialRound(second,id,cmd),a);
    await assert.rejects(trialRound(second,id,{...cmd,attack:'legs'}),/round_choice_changed/);
    await assert.rejects(trialRound(second,id,{...cmd,blocks:['legs','head']}),/round_choice_changed/);
    await assert.rejects(trialRound(first,id,{...cmd,operation:uuid()}),/trial_revision/);
    await assert.rejects(trialRound(first,id,{...cmd,fight:uuid()}),/trial_operation_reused/);
    await assert.rejects(trialRound(first,other,cmd),/trial_unverified/);
    assert.deepEqual(await readRound(),after);

    Math.random=()=>0.70;
    const next={...cmd,revision:1,operation:uuid()};
    const competing={...next,operation:uuid()};
    const race=await Promise.allSettled([trialRound(first,id,next),trialRound(second,id,competing)]);
    assert.equal(race.filter(x=>x.status==='fulfilled').length,1);
    assert.match(race.find(x=>x.status==='rejected').reason.message,/trial_revision/);
    const paid=race.find(x=>x.status==='fulfilled').value;
    assert.ok(paid.outcome.enemy.hp<a.outcome.enemy.hp);
    assert.equal((await readRound()).remaining,10);
    const last={...cmd,revision:2,operation:uuid()};
    Math.random=random;
    assert.equal(execFileSync(process.execPath,[process.argv[1],'--round-child'],{
      input:JSON.stringify({id,last}),encoding:'utf8',timeout:30000
    }),'');
    const saved=await one(first,'SELECT outcome FROM attempt_lab.strikes WHERE player=$1 AND operation=$2',
      [id,last.operation]);
    assert.equal((await readRound()).remaining,9);
    Math.random=()=>{throw Error('unexpected repeat roll');};
    const retry=await trialRound(second,id,last);
    assert.deepEqual(retry.outcome,saved.outcome);
    assert.equal(retry.receipt.revision,3);
    assert.deepEqual(await trialRound(first,id,cmd),a);
    await assert.rejects(first.query('UPDATE attempt_lab.strikes SET choice=NULL,outcome=NULL WHERE player=$1',[id]),
      /round_sealed/);
    await assert.rejects(first.query('DELETE FROM attempt_lab.strikes WHERE player=$1',[id]),/round_sealed/);

    Math.random=()=>0.70;
    let terminal=retry;
    while (terminal.outcome.hero.hp>0 && terminal.outcome.enemy.hp>0) {
      terminal=await trialRound(first,id,{...cmd,revision:terminal.receipt.revision,operation:uuid()});
    }
    const end=await readRound();
    assert.ok(end.remaining>0);
    assert.equal(terminal.outcome.decision,'advance');
    assert.ok(terminal.outcome.hero.hp<terminal.outcome.hero.maxHp);
    const advanced=await trialRound(second,id,{...cmd,revision:end.revision,operation:uuid(),blocks:['belly','legs']});
    assert.equal(advanced.outcome.wave,2);
    assert.equal(advanced.outcome.hero.hp,terminal.outcome.hero.hp);
    const afterAdvance=await readRound();
    assert.equal(afterAdvance.remaining,end.remaining-1);
    await session.abandon(fight);
    Math.random=()=>{throw Error('unexpected repeat roll');};
    assert.deepEqual(await trialRound(first,id,cmd),a);
    assert.deepEqual(await readRound(),afterAdvance);
  } finally { Math.random=random; }
  console.log('PASS #466 trial round: atomic payment + playRound, two devices, rollback, lost response, replay without RNG');
}

// After the fifth wave reconnect keeps the boss pending. Explicit reload
// replaces that attempt but preserves both stone and belt debits.
async function reloadProof(id,command,receipt,readState) {
  const {fight}=command;
  const a=attempts(first,id,stock), b=attempts(second,id,stock);
  const old={id:fight,encounter:'trial_10'};
  assert.deepEqual(await b.active(),old);
  assert.equal((await b.start(uuid(),old.encounter)).id,fight);
  const dose=uuid();
  const used=await a.consume(fight,dose,0,0,'belt_0',35);
  assert.equal(used.remaining,2);
  assert.equal(used.hero.attack,25);
  const boss=await b.resumeTrial();
  assert.deepEqual([boss.fight,boss.revision,boss.wave,boss.enemy.enemyId,boss.hero.attack],
    [fight,35,6,'trial_10_wave_6',25]);
  const before=await readState();
  assert.equal(before.remaining,15);
  assert.equal(before.revision,35);
  await assert.rejects(b.restartTrial(fight,34,1),/restart_revision/);
  await assert.rejects(b.restartTrial(fight,35,0),/restart_revision/);
  await assert.rejects(attempts(second,other,stock).restartTrial(fight,35,1),/restart_missing/);
  // Fail between closing the old attempt and admitting the new one.
  await first.query(`CREATE FUNCTION attempt_lab.fail_restart() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test_restart_failure'; END $$;
    CREATE TRIGGER fail_restart BEFORE INSERT ON attempt_lab.fights FOR EACH ROW
    WHEN (current_setting('territory.restart_fault',true)='on') EXECUTE FUNCTION attempt_lab.fail_restart();
    SET territory.restart_fault='on'`);
  await assert.rejects(a.restartTrial(fight,35,1),/test_restart_failure/);
  await first.query("SET territory.restart_fault='off'");
  assert.deepEqual(await b.active(),old);
  assert.deepEqual(await readState(),before);
  const [left,right]=await Promise.all([a.restartTrial(fight,35,1),b.restartTrial(fight,35,1)]);
  assert.deepEqual(left,right);
  assert.notEqual(left.id,fight);
  assert.deepEqual(await a.active(),left);
  const restarted=await b.resumeTrial();
  const reader=trialReader(()=>restarted);
  assert.equal(boss.stock_revision,restarted.stock_revision);
  assert.equal(boss.revision,restarted.revision);
  assert.equal(await reader.read(()=>boss),null); // same revisions, different fight
  assert.deepEqual(await reader.read(()=>a.resumeTrial()),restarted);
  assert.deepEqual([restarted.fight,restarted.wave,restarted.hero.attack,restarted.remaining,
    restarted.revision,restarted.stock_revision,restarted.belt[0].qty],[left.id,1,20,15,35,'1',2]);
  await second.query("SET territory.trial_lab='off'");
  try {
    assert.equal(await b.resumeTrial(),null);
    await assert.rejects(b.restartTrial(fight,35,1),/restart_missing/);
  }
  finally { await second.query("SET territory.trial_lab='synthetic'"); }
  assert.deepEqual(await readState(),before);
  assert.deepEqual(await trialRound(first,id,command),receipt);
  assert.deepEqual(await b.consume(fight,dose,0,0,'belt_0',35),used);
  await assert.rejects(trialRound(second,id,{...command,revision:35,operation:uuid()}),/trial_inactive/);
  await assert.rejects(a.consume(fight,uuid(),1,0,'belt_0',35),/attempt_missing/);
  const resumed=await trialRound(first,id,{...command,fight:left.id,revision:35,operation:uuid()});
  assert.equal(resumed.outcome.hero.attack,20);
  assert.equal(resumed.outcome.enemy.enemyId,'trial_10_wave_1');
  assert.equal((await readState()).remaining,14);
  assert.deepEqual(await b.restartTrial(fight,35,1),left);
  await assert.rejects(b.restartTrial(fight,36,1),/restart_superseded/);
  await b.consume(left.id,uuid(),1,0,'belt_0',36);
  // Commit a second reload and lose the response before the caller sees it.
  assert.equal(execFileSync(process.execPath,[process.argv[1],'--reload-child'],{
    input:JSON.stringify({id,fight:left.id}),encoding:'utf8',timeout:30000
  }),'');
  const latest=await b.restartTrial(left.id,36,2);
  assert.deepEqual(await a.active(),latest);
  await assert.rejects(a.restartTrial(fight,35,1),/restart_superseded/);
  await a.consume(latest.id,uuid(),2,0,'belt_0',36);
  await b.consume(latest.id,uuid(),3,1,'belt_1',36);
  await a.consume(latest.id,uuid(),4,1,'belt_1',36);
  await assert.rejects(b.consume(latest.id,uuid(),5,1,'belt_1',36),/attempt_limit/);
  const end=await readState();
  assert.equal(end.game_state.belt[0],null);
  assert.equal(end.game_state.belt[1].qty,1);
  assert.equal(end.remaining,14);
  assert.equal(end.game_state.trialLevel,10);
  assert.equal(await check(end.game_state,id),'matched');
  assert.deepEqual(await one(first,`SELECT count(*)::int total,count(*) FILTER (WHERE NOT finished)::int active
    FROM attempt_lab.fights WHERE player=$1`,[id]),{total:3,active:1});
  await a.abandon(latest.id);
  const reopened=await b.start(uuid(),'trial_10');
  await assert.rejects(a.consume(reopened.id,uuid(),5,1,'belt_1',36),/attempt_limit/);
  assert.deepEqual(await readState(),end);
  await first.query('UPDATE stock_lab.openings SET revoked_at=now() WHERE owner=$1',[id]);
  await assert.rejects(b.restartTrial(reopened.id,36,5),/restart_unverified/);
  assert.equal(await b.resumeTrial(),null);
  assert.equal((await a.active()).id,reopened.id);
  console.log('PASS #466 resume: fresh connection, no operation id, heal, boss, restart, terminal, revoked proof');
  console.log('PASS #466 reload: wave 1 same floor, two devices, rollback, lost response, stale fight, 5 doses across 3 attempts');
}

async function openProof(id,after,readState,lostReply) {
  const identify=(db,uid)=>db.query("SELECT set_config('request.test_uid',$1,false)",[uid]);
  const open=async(db,stamp=after.updated_at)=>(await one(db,
    'SELECT attempt_lab.open_chest(10,$1) AS result',[stamp])).result;
  const proof=()=>one(second,`SELECT s.revision::int,v.receipt,v.opened_at IS NOT NULL AS opened,
    stock_lab.reconcile(p.id,p.game_state) verdict,
    (SELECT count(*)::int FROM stock_lab.chest_awards WHERE owner=p.id) awards,
    (SELECT count(*)::int FROM attempt_lab.opening_chest WHERE player=p.id) pending
    FROM public.players p JOIN stock_lab.stock s ON s.owner=p.id
    JOIN territory_private.trial_chest_v1 v ON v.player_id=p.id AND v.floor=10 WHERE p.id=$1`,[id]);
  await identify(first,id);
  await identify(second,other);
  await assert.rejects(open(second),/chest_unavailable/);
  await identify(second,id);
  for (const role of ['anon','authenticated','service_role']) {
    await second.query('SET ROLE '+role);
    try { await assert.rejects(open(second),/permission denied/); }
    finally { await second.query('RESET ROLE'); }
  }
  const sealed=await proof();
  // Even on the trusted connection, a marker cannot replace a private
  // opening or be reused with another operation. No player write survives.
  await first.query('BEGIN');
  try {
    const fake=uuid();
    await first.query("SELECT set_config('territory.vault_call',$1,true)",[fake]);
    const write=()=>first.query('UPDATE public.players SET game_state=game_state WHERE id=$1',[id]);
    await first.query('SAVEPOINT no_opening');
    await assert.rejects(write(),/chest_context_mismatch/);
    await first.query('ROLLBACK TO no_opening');
    await first.query('INSERT INTO attempt_lab.opening_chest VALUES($1,10)',[id]);
    await assert.rejects(write(),/chest_context_mismatch/);
  } finally { await first.query('ROLLBACK'); }
  assert.deepEqual(await proof(),sealed);
  await assert.rejects(open(first,'2000-01-01'),/trial_chest_reload_required/);
  await assert.rejects(first.query('SELECT public.territory_trial_chest_open_v1(10,$1)',[after.updated_at]),
    /stock_conflict/);
  await first.query("SET territory.chest_fault='on'");
  await assert.rejects(open(first),/test_chest_failure/);
  await first.query("SET territory.chest_fault='off'");
  assert.deepEqual(await readState(),after);
  assert.deepEqual(await proof(),sealed);
  if (lostReply) {
    assert.equal(execFileSync(process.execPath,[process.argv[1],'--open-child'],{
      input:JSON.stringify([id,after.updated_at]),encoding:'utf8',timeout:30000
    }),'');
  }
  const replies=await Promise.all([open(first),open(second)]);
  assert.equal(replies.filter(r=>!r.already_opened).length,lostReply?0:1);
  const loot=replies[0].receipt;
  assert.deepEqual(replies[1].receipt,loot);
  assert.deepEqual(await proof(),{revision:sealed.revision+1,receipt:loot,opened:true,
    verdict:'matched',awards:1,pending:0});
  const paid=await readState();
  assert.deepEqual([paid.gold,paid.gems,paid.remaining],[after.gold+loot.gold,after.gems+loot.gems,after.remaining]);
  assert.deepEqual(paid.game_state.trialChestOpenedFloors,[1,10]);
  assert.deepEqual(paid.game_state.trialChestUnopenedFloors,[]);
  assert.deepEqual(paid.game_state.inventory.filter(i=>i.id==='trial_elixir_10').map(i=>i.qty),[loot.elixirs]);
  await assert.rejects(first.query('UPDATE public.players SET game_state=$1 WHERE id=$2',
    [{...paid.game_state,trialChestOpenedFloors:[1],trialChestUnopenedFloors:[10]},id]),/trial_snapshot_conflict/);
  await first.query('BEGIN');
  try {
    await first.query("UPDATE territory_private.trial_chest_v1 SET receipt='{}' WHERE player_id=$1",[id]);
    await assert.rejects(open(first),/win_unverified/);
  } finally { await first.query('ROLLBACK'); }
  // A completed call must restore the caller's context before COMMIT.
  await second.query('BEGIN');
  try {
    const prior=uuid();
    await second.query("SELECT set_config('territory.vault_call',$1,true)",[prior]);
    assert.deepEqual((await open(second)).receipt,loot);
    assert.equal((await one(second,"SELECT current_setting('territory.vault_call') marker")).marker,prior);
  } finally { await second.query('ROLLBACK'); }
  assert.deepEqual(await readState(),paid);
  console.log('PASS #466 vault context: forged and mismatched markers rejected, caller context restored');
  await transfer(first,id,{action:'return',index:0,revision:sealed.revision+1,operation:uuid()});
  const {bag,revision}=await one(first,'SELECT bag,revision::int FROM stock_lab.stock WHERE owner=$1',[id]);
  await transfer(first,id,{action:'equip',index:bag.findIndex(i=>i.id==='trial_elixir_10'),revision,operation:uuid()});
  const equipped=await readState();
  assert.equal(equipped.game_state.belt[0].qty,loot.elixirs);
  assert.deepEqual(equipped.game_state.belt[0].effect,bag.find(i=>i.id==='trial_elixir_10').effect);
  assert.deepEqual((await open(second)).receipt,loot);
  assert.deepEqual(await readState(),equipped);
  assert.equal((await proof()).verdict,'matched');
}

async function winProof(id,command,round,end,readState,lostReply) {
  const reserve=async(db,op=command.operation,owner=id)=>(await one(db,
    'SELECT attempt_lab.reserve_win($1,$2) AS receipt',[owner,op])).receipt;
  const counts=()=>one(first,`SELECT
    (SELECT count(*)::int FROM attempt_lab.trial_wins WHERE player=$1) wins,
    (SELECT count(*)::int FROM territory_private.trial_chest_v1 WHERE player_id=$1) chests`,[id]);
  const won=round.outcome.decision==='won';
  const none={wins:0,chests:0};
  assert.deepEqual(await counts(),won?{wins:1,chests:1}:none);
  await assert.rejects(reserve(first,uuid()),/win_not_final/);
  await assert.rejects(reserve(first,command.operation,other),/win_unverified/);
  if (round.outcome.decision!=='won') {
    await assert.rejects(reserve(second),/win_not_final/);
    assert.deepEqual(await readState(),end);
    assert.deepEqual(await counts(),none);
    return;
  }
  const previous=await one(first,'SELECT operation FROM attempt_lab.strikes WHERE player=$1 AND revision=35',[id]);
  await assert.rejects(reserve(second,previous.operation),/win_not_final/);
  for (const role of ['anon','authenticated','service_role']) {
    await second.query('SET ROLE '+role);
    try { await assert.rejects(reserve(second),/permission denied/); }
    finally { await second.query('RESET ROLE'); }
  }
  await assert.rejects(attempts(second,id,stock).abandon(command.fight),/attempt_already_closed/);
  assert.deepEqual(await attempts(second,id,stock).finish(command.fight),{id:command.fight,abandoned:false});
  const [a,b]=await Promise.all([reserve(first),reserve(second)]);
  assert.deepEqual(a,b);
  assert.deepEqual(a,{operation:command.operation,fight:command.fight,floor:10,tier:'guardian'});
  assert.deepEqual(await counts(),{wins:1,chests:1});
  const after=await readState();
  assert.deepEqual([after.gold,after.gems,after.remaining],[end.gold,end.gems,end.remaining]);
  assert.deepEqual(after,end);
  assert.equal(await attempts(second,id,stock).active(),null);
  assert.deepEqual(await trialRound(second,id,command),round);
  assert.deepEqual(await reserve(first),a);
  await assert.rejects(first.query('UPDATE public.players SET game_state=$1 WHERE id=$2',
    [{...end.game_state,trialLevel:10},id]),/trial_snapshot_conflict/);
  assert.deepEqual(await readState(),after);
  await openProof(id,after,readState,lostReply);
  assert.deepEqual(await reserve(second),a);
  assert.deepEqual(await counts(),{wins:1,chests:1});
}

// With these fixed rolls the sixth strike defeats this synthetic hero.
// Exercise both an empty and a nonempty wallet without overriding combat.
async function defeatProof(id,fight,stones,readState,before) {
  const a=attempts(first,id,stock),b=attempts(second,id,stock);
  const command=revision=>({fight,revision,operation:uuid(),attack:'belly',blocks:['head','chest']});
  Math.random=()=>0.70;
  for(let i=0;i<5;i++) await trialRound(first,id,command(i));
  const checkpoint=await readState();
  const last=command(5);
  await first.query("SET territory.defeat_fault='on'");
  try { await assert.rejects(trialRound(first,id,last),/test_defeat_failure/); }
  finally { await first.query("SET territory.defeat_fault='off'"); }
  assert.deepEqual(await readState(),checkpoint);
  assert.equal((await b.active()).id,fight);
  assert.equal((await b.resumeTrial()).revision,5);
  if (stones>6) {
    assert.equal(execFileSync(process.execPath,[process.argv[1],'--round-child'],{
      input:JSON.stringify({id,last}),encoding:'utf8',timeout:30000
    }),'');
    assert.equal(await b.active(),null);
    Math.random=()=>{throw Error('defeat replay rolled again');};
  }
  // The child exited without delivering a receipt. Recover before any retry,
  // on another connection without the operation, fight id or cached revisions.
  const cold=async()=>{
    const fresh=await connect();
    try {
      await fresh.query("SET territory.trial_lab='synthetic'");
      const reader=trialReader(()=>({owner:id,fight:null,revision:0,stock_revision:'0'}));
      return await reader.read(()=>attempts(fresh,id,stock).resumeTrial());
    } finally { await fresh.end(); }
  };
  const lost=stones>6 ? await cold() : null;
  if (stones>6) assert.equal(lost?.status,'defeated');
  const [left,right]=await Promise.all([trialRound(first,id,last),trialRound(second,id,last)]);
  assert.deepEqual(left,right);
  assert.equal(left.outcome.decision,'defeated');
  assert.equal(left.outcome.hero.hp,0);
  assert.equal(await b.active(),null);
  const end=await readState();
  const recovered=await cold();
  assert.ok(recovered);
  assert.deepEqual([recovered.status,recovered.fight,recovered.revision,recovered.remaining],
    ['defeated',fight,6,stones-6]);
  assert.deepEqual(recovered.hero,left.outcome.hero);
  assert.deepEqual(recovered.enemy,left.outcome.enemy);
  assert.equal(recovered.wave,left.outcome.wave);
  assert.equal('operation' in recovered,false);
  if (lost) assert.deepEqual(recovered,lost);
  assert.deepEqual(await b.resumeTrial(),recovered);
  await first.query("UPDATE stock_lab.openings SET valid_until=now() WHERE owner=$1",[id]);
  assert.equal(await cold(),null);
  assert.equal(await b.active(),null);
  assert.deepEqual(await trialRound(second,id,last),left);
  await assert.rejects(trialRound(first,id,command(6)),/trial_inactive/);
  await assert.rejects(b.consume(fight,uuid(),0,0,'belt_0',6),/attempt_missing/);
  await assert.rejects(a.start(uuid(),'trial_10'),/trial_unavailable/);
  assert.equal(await b.active(),null);
  assert.deepEqual(await readState(),end);
  await first.query("UPDATE stock_lab.openings SET valid_until=now()+interval '1 hour' WHERE owner=$1",[id]);
  assert.deepEqual(await cold(),recovered);
  console.log('PASS #466 proof expiry: no new start, replay and recovery after renewal',stones);
  assert.deepEqual([end.revision,end.remaining,end.gold,end.gems],[6,stones-6,before.gold,before.gems]);
  assert.deepEqual(end.game_state,{...before.game_state,battleStones:stones-6});
  assert.deepEqual(await a.finish(fight),{id:fight,abandoned:false});
  await assert.rejects(b.abandon(fight),/attempt_already_closed/);
  await assert.rejects(b.restartTrial(fight,6,0),/restart_closed/);
  await assert.rejects(b.consume(fight,uuid(),0,0,'belt_0',6),/attempt_missing/);
  await assert.rejects(trialRound(first,id,command(6)),/trial_inactive/);
  await assert.rejects(trialRound(second,id,{...last,attack:'head'}),/round_choice_changed/);
  await assert.rejects(first.query('SELECT attempt_lab.reserve_win($1,$2)',[id,last.operation]),/win_not_final/);
  const ticket=uuid();
  await first.query('INSERT INTO attempt_lab.awards(id,fight,player,vip_tier,lot) VALUES($1,$2,$3,3,$4)',
    [ticket,fight,id,{...potion,id:'synthetic'}]);
  await assert.rejects(second.query('SELECT attempt_lab.pay_award($1,$2)',[id,ticket]),/trial_award_forbidden/);
  await assert.rejects(first.query(`INSERT INTO attempt_lab.settled(fight,settlement_id,outcome,vip_tier)
    VALUES($1,$2,'paid_win',3)`,[fight,ticket]),/trial_result_mismatch/);
  // A separately attested loss remains legal, but cannot become a win.
  await first.query(`INSERT INTO attempt_lab.settled(fight,settlement_id,outcome,vip_tier)
    VALUES($1,$2,'completed_loss',0)`,[fight,uuid()]);
  await assert.rejects(second.query("UPDATE attempt_lab.settled SET outcome='paid_win' WHERE fight=$1",
    [fight]),/trial_result_mismatch/);
  assert.deepEqual(await one(second,`SELECT
    (SELECT count(*)::int FROM territory_private.trial_chest_v1 WHERE player_id=$1) chests,
    (SELECT count(*)::int FROM stock_lab.receipts WHERE owner=$1) receipts,
    (SELECT count(*)::int FROM attempt_lab.trial_wins WHERE player=$1) wins`,[id]),
    {chests:0,receipts:0,wins:0});
  if (stones>6) {
    const next=await a.start(uuid(),'trial_10');
    assert.notEqual(next.id,fight);
    assert.deepEqual(await trialRound(second,id,last),left);
    assert.equal((await b.active()).id,next.id);
    const current=await b.resumeTrial();
    assert.deepEqual([current.fight,current.wave,current.status],[next.id,1,'ready']);
    const reader=trialReader(()=>current);
    assert.equal(await reader.read(async()=>recovered),null);
    await b.abandon(next.id);
    assert.equal(await cold(),null);
  } else await assert.rejects(a.start(uuid(),'trial_10'),/trial_unavailable/);
  assert.deepEqual(await readState(),end);
}

// Fixed rolls and zones make each boundary reproducible. These counts are
// test vectors for this synthetic hero, never prices or progression rules.
async function waveProof(stones,expected,reload=false,conflict=false) {
  const id=uuid();
  const slots=reload?[{...elixir,id:'belt_0',qty:3},{...elixir,id:'belt_1',qty:3},null,null,null,null,null]:belt;
  await first.query('INSERT INTO public.players(id,level,game_state,arena_wins) VALUES($1,1,$2,100)',
    [id,{...state,belt:slots,trialLevel:10,battleStones:stones,trialChestClaims:[1],trialChestOpenedFloors:[1]}]);
  await first.query('INSERT INTO stock_lab.stock(owner,evidence,belt,bag) VALUES($1,$2,$3,stock_lab.project($4,false))',
    [id,uuid(),JSON.stringify(slots),JSON.stringify(bag)]);
  await first.query('INSERT INTO attempt_lab.trial_openings VALUES($1,10,$2)',[id,stones]);
  await first.query(`INSERT INTO stock_lab.openings(evidence,owner,reviewer,valid_until,belt,bag)
    SELECT evidence,owner,'synthetic',now()+interval '1 hour',belt,bag FROM stock_lab.stock WHERE owner=$1`,[id]);
  const {id:fight}=await attempts(first,id,stock).start(uuid(),'trial_10');
  const readState=()=>one(second,`SELECT remaining,revision,game_state,gold,gems,updated_at::text
    FROM attempt_lab.trial_state JOIN public.players ON id=player WHERE player=$1`,[id]);
  const before=await readState();
  const random=Math.random;
  try {
    if (expected==='defeated') return await defeatProof(id,fight,stones,readState,before);
    Math.random=()=>0.70;
    let prior,finalCommand,finalRound;
    const boundaries=[];
    for (let revision=0;revision<Math.min(stones,49);revision++) {
      const command={fight,operation:uuid(),revision,attack:'belly',blocks:['belly','legs']};
      const wave=prior ? prior.wave+Number(prior.decision==='advance') : 1;
      if (revision===5) {
        const checkpoint=await readState();
        await first.query("SET territory.round_fault='on'");
        await assert.rejects(trialRound(first,id,command),/test_round_failure/);
        await first.query("SET territory.round_fault='off'");
        assert.deepEqual(await readState(),checkpoint);
      }
      if (revision===48) {
        const checkpoint=await readState();
        for (const trialLevel of [10,11]) {
          const forged={...checkpoint.game_state,trialLevel,trialChestClaims:[1,10],trialChestUnopenedFloors:[10]};
          await assert.rejects(first.query('UPDATE public.players SET game_state=$1 WHERE id=$2',[forged,id]),
            /trial_snapshot_conflict/);
        }
        if (conflict) {
          // Independent synthetic player with a pre-existing reservation.
          await first.query("INSERT INTO territory_private.trial_chest_v1 VALUES($1,10,'guardian')",[id]);
          await assert.rejects(trialRound(second,id,command),/win_history_conflict/);
          assert.deepEqual(await readState(),checkpoint);
          return;
        }
        await first.query("SET territory.chest_fault='on'");
        try { await assert.rejects(trialRound(first,id,command),/test_chest_failure/); }
        finally { await first.query("SET territory.chest_fault='off'"); }
        assert.deepEqual(await readState(),checkpoint);
        assert.equal((await attempts(second,id,stock).active()).id,fight);
        assert.equal((await one(second,`SELECT count(*)::int n FROM territory_private.trial_chest_v1
          WHERE player_id=$1`,[id])).n,0);
        if (stones===50) {
          assert.equal(execFileSync(process.execPath,[process.argv[1],'--round-child'],{
            input:JSON.stringify({id,last:command}),encoding:'utf8',timeout:30000
          }),'');
          // No local operation id or replay is needed to protect the award.
          assert.equal((await readState()).game_state.trialLevel,11);
          await assert.rejects(attempts(second,id,stock).abandon(fight),/attempt_already_closed/);
          assert.equal((await one(second,`SELECT count(*)::int n FROM territory_private.trial_chest_v1
            WHERE player_id=$1 AND floor=10 AND opened_at IS NULL`,[id])).n,1);
          Math.random=()=>{throw Error('winning retry rolled again');};
        }
      }
      const [a,b]=await Promise.all([trialRound(first,id,command),trialRound(second,id,command)]);
      assert.deepEqual(a,b);
      const {receipt,outcome}=a;
      assert.equal(receipt.revision,revision+1);
      assert.equal(outcome.wave,wave);
      assert.equal(outcome.enemy.enemyId,'trial_10_wave_'+wave);
      assert.equal(outcome.enemy.isBoss,wave===6);
      if (outcome.enemy.hp<=0) boundaries.push(receipt.revision);
      if (reload && receipt.revision===35) {
        assert.equal(outcome.decision,'advance');
        return await reloadProof(id,command,a,readState);
      }
      prior=outcome;
      finalCommand=command;
      finalRound=a;
      if (outcome.decision!=='continue') {
        Math.random=()=>{throw Error('boundary replay rolled again');};
        assert.deepEqual(await trialRound(second,id,command),a);
        Math.random=()=>0.70;
      }
    }
    assert.deepEqual(boundaries,[5,11,18,26,35,49].filter(n=>n<=stones));
    assert.equal(prior.decision,expected);
    const end=await readState();
    assert.equal(end.revision,Math.min(stones,49));
    assert.equal(end.remaining,stones-end.revision);
    const won=expected==='won';
    const recovered=await attempts(second,id,stock).resumeTrial();
    if (won) assert.equal(recovered,null);
    else {
      assert.equal(recovered.status,'out_of_stones');
      assert.equal(recovered.wave,prior.wave);
      assert.deepEqual(recovered.enemy,prior.enemy);
    }
    const progress=won?{trialLevel:11,trialChestClaims:[1,10],trialChestUnopenedFloors:[10]}:{};
    assert.deepEqual(end.game_state,{...before.game_state,battleStones:end.remaining,...progress});
    assert.deepEqual([end.gold,end.gems],[before.gold,before.gems]);
    await assert.rejects(trialRound(first,id,{fight,operation:uuid(),revision:end.revision,
      attack:'belly',blocks:['belly','legs']}),won?/trial_inactive/:/trial_empty/);
    await assert.rejects(attempts(first,id,stock).restartTrial(fight,end.revision,0),won?/restart_closed/:/restart_terminal/);
    assert.deepEqual(await readState(),end);
    await winProof(id,finalCommand,finalRound,end,readState,stones===50);
  } finally { Math.random=random; }
}

async function doseProof(race=false) {
  const id=uuid();
  await first.query('INSERT INTO public.players(id,level,game_state,arena_wins) VALUES($1,1,$2,100)',
    [id,{...state,trialLevel:10,battleStones:12}]);
  await first.query('INSERT INTO stock_lab.stock(owner,evidence,belt,bag) VALUES($1,$2,$3,stock_lab.project($4,false))',
    [id,uuid(),JSON.stringify(belt),JSON.stringify(bag)]);
  await first.query('INSERT INTO attempt_lab.trial_openings VALUES($1,10,12)',[id]);
  await first.query(`INSERT INTO stock_lab.openings(evidence,owner,reviewer,valid_until,belt,bag)
    SELECT evidence,owner,'synthetic',now()+interval '1 hour',belt,bag FROM stock_lab.stock WHERE owner=$1`,[id]);
  const a=attempts(first,id,stock),b=attempts(second,id,stock);
  const {id:fight}=await a.start(uuid(),'trial_10');
  const cmd={fight,operation:uuid(),revision:0,attack:'belly',blocks:['head','chest']};
  const args=[fight,uuid(),0,1,'belt_1',0];
  const snapshot=()=>one(second,`SELECT s.revision::int,p.game_state,t.remaining,
    (SELECT count(*)::int FROM attempt_lab.uses WHERE player=p.id) doses
    FROM stock_lab.stock s JOIN public.players p ON p.id=s.owner
    JOIN attempt_lab.trial_state t ON t.player=p.id WHERE p.id=$1`,[id]);
  if (race==='revoke' || race==='rollback') {
    const before=await snapshot();
    const reviewer=await connect();
    const devices=[first,second];
    const actions=[()=>trialRound(first,id,cmd),()=>b.consume(...args)];
    if (race==='rollback') { actions.reverse(); devices.reverse(); }
    let pending;
    try {
      await reviewer.query('BEGIN');
      await reviewer.query('UPDATE stock_lab.openings SET revoked_at=now() WHERE owner=$1',[id]);
      // Wait for the actual lock chain reviewer <- device A <- device B.
      // No timing assumptions about which statement the scheduler runs first.
      let early=false;
      const wait=async (device,blocker)=>{
        const deadline=Date.now()+5000;
        while (!(await one(reviewer,'SELECT $1::int=ANY(pg_blocking_pids($2)) blocked',
          [blocker.processID,device.processID])).blocked) {
          assert.equal(early,false,'command settled before the reviewer decided');
          assert.ok(Date.now()<deadline,'device did not wait for proof or player lock');
          await new Promise(resolve=>setTimeout(resolve,10));
        }
      };
      const leading=actions[0]().finally(()=>{early=true;});
      pending=Promise.allSettled([leading]);
      await wait(devices[0],reviewer);
      pending=Promise.allSettled([leading,actions[1]()]);
      await wait(devices[1],devices[0]);
      await reviewer.query(race==='revoke'?'COMMIT':'ROLLBACK');
      const results=await pending;
      if (race==='revoke') {
        assert.deepEqual(results.map(r=>r.reason?.message),['trial_unverified','dose_unverified']);
        assert.deepEqual(await snapshot(),before);
        assert.equal(await a.resumeTrial(),null);
        assert.equal((await b.active()).id,fight);
        await assert.rejects(b.restartTrial(fight,0,0),/restart_unverified/);
        await a.abandon(fight);
        await assert.rejects(b.start(uuid(),'trial_10'),/trial_unavailable/);
        assert.equal(await a.active(),null);
        assert.deepEqual(await snapshot(),before);
      } else {
        assert.deepEqual(results.map(r=>r.status),['fulfilled','fulfilled']);
        const end=await snapshot();
        assert.deepEqual([end.remaining,end.doses,end.revision],[11,1,1]);
        assert.equal(results[1].value.outcome.hero.attack,25);
        assert.deepEqual(await trialRound(first,id,cmd),results[1].value);
        assert.deepEqual(await b.consume(...args),results[0].value);
        assert.deepEqual(await snapshot(),end);
      }
    } finally {
      await reviewer.end();
      await pending;
    }
    console.log('PASS #466 concurrent proof decision',race);
    return;
  }
  if (race==='abandon') {
    const before=await snapshot();
    await first.query('UPDATE stock_lab.openings SET valid_until=now() WHERE owner=$1',[id]);
    assert.equal(await b.resumeTrial(),null);
    await assert.rejects(trialRound(second,id,cmd),/trial_unverified/);
    assert.deepEqual(await snapshot(),before);
    await first.query("UPDATE stock_lab.openings SET valid_until=now()+interval '1 hour' WHERE owner=$1",[id]);
    await trialRound(first,id,cmd);
    await a.abandon(fight);
    const [left,right]=await Promise.all([a.start(uuid(),'trial_10'),b.start(uuid(),'trial_10')]);
    assert.equal(left.id,right.id);
    const resumed=await b.resumeTrial();
    assert.deepEqual([resumed.fight,resumed.revision,resumed.remaining,resumed.wave],[left.id,1,11,1]);
    assert.equal((await a.start(uuid(),'trial_10')).id,left.id);
    await assert.rejects(a.consume(left.id,uuid(),0,1,'belt_1',0),/dose_revision/);
    const paid=await a.consume(left.id,uuid(),0,1,'belt_1',1);
    assert.equal(paid.hero.attack,25);
    assert.deepEqual((await b.resumeTrial()).hero,paid.hero);
    const hit=await trialRound(second,id,{...cmd,fight:left.id,revision:1,operation:uuid()});
    assert.deepEqual([hit.outcome.wave,hit.outcome.hero.attack],[1,25]);
    assert.equal((await snapshot()).remaining,10);
    console.log('PASS #466 abandon + start: two devices, resume before strike, dose, stale revision, no refund');
    return;
  }
  if (race) {
    // Different commands on the same initial revision, one player lock.
    const [drink,hit]=await Promise.allSettled([a.consume(...args),trialRound(second,id,cmd)]);
    assert.equal(hit.status,'fulfilled');
    const end=await snapshot();
    assert.equal(end.remaining,11);
    if (drink.status==='fulfilled') {
      assert.equal(hit.value.outcome.hero.attack,25);
      assert.equal(end.doses,1);
      assert.equal(end.game_state.belt[1],null);
    } else {
      assert.match(drink.reason.message,/dose_revision/);
      assert.equal(hit.value.outcome.hero.attack,20);
      assert.equal(end.doses,0);
      assert.equal(end.game_state.belt[1].qty,1);
    }
    return;
  }
  const before=await snapshot();
  await assert.rejects(a.consume(fight,uuid(),0,0,'belt_0',0),/dose_ineffective/);
  await assert.rejects(a.consume(...args.slice(0,-1)),/dose_revision/);
  await assert.rejects(a.consume(...args.slice(0,-1),1),/dose_revision/);
  await assert.rejects(a.consume(fight,uuid(),1,1,'belt_1',0),/stock_revision/);
  assert.deepEqual(await snapshot(),before);
  const [receipt,duplicate]=await Promise.all([a.consume(...args),b.consume(...args)]);
  assert.deepEqual(receipt,duplicate);
  await assert.rejects(second.query('UPDATE attempt_lab.uses SET strike_revision=1 WHERE operation=$1',
    [args[1]]),/dose_sealed/);
  await assert.rejects(second.query("UPDATE attempt_lab.uses SET hero_after='{}' WHERE operation=$1",
    [args[1]]),/dose_sealed/);
  assert.equal(receipt.hero.attack,25);
  assert.equal(receipt.remaining,0);
  await assert.rejects(a.consume(...args.slice(0,-1),1),/attempt_operation_reused/);
  const paid=await snapshot();
  const initial=await b.resumeTrial();
  assert.deepEqual([initial.fight,initial.wave,initial.hero.attack,initial.remaining,initial.revision,
    initial.stock_revision,initial.status],[fight,1,25,12,0,'1','ready']);
  assert.equal(await attempts(second,other,stock).resumeTrial(),null);
  assert.deepEqual([paid.doses,paid.revision,paid.remaining],[1,1,12]);
  const random=Math.random;
  try {
    Math.random=()=>0.70;
    const round=await trialRound(second,id,cmd);
    assert.equal(round.outcome.hero.attack,25);
    assert.ok(round.outcome.hero.hp<90);
    await assert.rejects(a.consume(fight,uuid(),1,0,'belt_0',0),/dose_revision/);
    const delayed=await a.resumeTrial();
    const heal=[fight,uuid(),1,0,'belt_0',1];
    assert.equal(execFileSync(process.execPath,[process.argv[1],'--dose-child'],{
      input:JSON.stringify({id,heal}),encoding:'utf8',timeout:30000
    }),'');
    // Fresh connection with only the trusted owner, no fight or operation id.
    const fresh=await connect();
    let resume;
    try {
      await fresh.query("SET territory.trial_lab='synthetic'");
      const savedRandom=Math.random;
      Math.random=()=>{throw Error('resume rolled combat');};
      try { resume=await attempts(fresh,id,stock).resumeTrial(); }
      finally { Math.random=savedRandom; }
    } finally { await fresh.end(); }
    assert.deepEqual([resume.fight,resume.revision,resume.stock_revision,resume.remaining],[fight,1,'2',11]);
    assert.deepEqual(resume.enemy,round.outcome.enemy);
    assert.deepEqual(resume.belt,[null,null,null,null,null,null,null]);
    assert.equal(resume.hero.hp,round.outcome.hero.hp+10);
    assert.equal(delayed.belt[0].qty,1);
    assert.equal(delayed.hero.hp,resume.hero.hp-10);
    let context={owner:id,fight:null,revision:0,stock_revision:'0'};
    const reader=trialReader(()=>context);
    assert.deepEqual(await reader.read(()=>b.resumeTrial()),resume);
    context={owner:id,fight,revision:1,stock_revision:'2'};
    assert.equal(await reader.read(()=>delayed),null); // same strike, old stock
    assert.equal(await reader.read(()=>({...resume,owner:other})),null);
    for (const bad of ['02','-1','',null,2]) {
      assert.equal(await reader.read(()=>({...resume,stock_revision:bad})),null);
    }
    const switched=reader.read(()=>resume);
    context={...context,owner:other};
    assert.equal(await switched,null);
    context={...context,owner:id};
    const closed=reader.read(()=>resume);
    context.fight=null;
    assert.equal(await closed,null);
    context.fight=fight;
    const staleError=reader.read(()=>Promise.reject(Error('offline')));
    reader.invalidate();
    assert.equal(await staleError,null);
    await assert.rejects(reader.read(()=>Promise.reject(Error('offline'))),/offline/);
    const oldSession=reader.read(()=>resume);
    reader.invalidate();
    assert.equal(await oldSession,null);
    // Two valid reads return in reverse order, with identical revisions.
    let release;
    const slow=reader.read(()=>new Promise(resolve=>{release=resolve;}));
    assert.deepEqual(await reader.read(()=>b.resumeTrial()),resume);
    release(resume);
    assert.equal(await slow,null);
    const healed=await b.consume(...heal);
    assert.equal(healed.hero.hp,round.outcome.hero.hp+10);
    assert.equal(healed.hero.attack,25);
    assert.deepEqual(resume.hero,healed.hero);
    assert.deepEqual(await a.resumeTrial(),resume);
    assert.deepEqual(await a.consume(...args),receipt);
    const after=await snapshot();
    assert.deepEqual([after.doses,after.revision,after.remaining],[2,2,11]);
    assert.deepEqual(after.game_state.belt,[null,null,null,null,null,null,null]);
    assert.deepEqual(await trialRound(first,id,cmd),round);
    const next={...cmd,operation:uuid(),revision:1};
    const result=await trialRound(first,id,next);
    assert.equal(result.outcome.hero.attack,25);
    assert.equal(result.outcome.hero.hp,healed.hero.hp-(100-round.outcome.hero.hp));
    assert.deepEqual(await b.consume(...heal),healed);
    assert.deepEqual(await trialRound(second,id,next),result);
    const latest=await b.resumeTrial();
    assert.deepEqual(latest.hero,result.outcome.hero);
    assert.equal(latest.revision,2);
    const lateHit=reader.read(()=>resume);
    context.revision=2;
    assert.equal(await lateHit,null); // same stock, old strike
    assert.deepEqual(await reader.read(()=>latest),latest);
    console.log('PASS #466 trial view: owner, invalidation, reordered reads, stale strike and stale stock');
    assert.equal((await snapshot()).remaining,10);
    assert.equal(await check((await snapshot()).game_state,id),'matched');
  } finally { Math.random=random; }
  console.log('PASS #466 trial doses: attack 20 to 25, heal once, full HP, stale round, rollback, two devices, lost reply');
}

async function scenario() {
  assert.match((await one(first,'SHOW server_version')).server_version,/^17\./);
  assert.equal((await one(first,`SELECT count(*)::int n FROM pg_trigger
    WHERE tgrelid='public.players'::regclass AND NOT tgisinternal AND tgenabled='O'`)).n,11);
  for (const [file,lab] of [['stage8-consumable-registry.sql','stock'],
    ['stage8-belt-attempt.sql','attempt'],['stage8-vip-refill.sql','vip']]) {
    const install=fixture(file);
    await assert.rejects(first.query(install),new RegExp(lab+'_lab_only'));
    await first.query('ROLLBACK');
    await first.query(`SET territory.${lab}_lab='synthetic'`);
    await first.query(install);
  }
  const sql=fixture('stage8-stock-provenance.sql');
  await assert.rejects(first.query(sql),/provenance_lab_only/);
  await first.query('ROLLBACK');
  await first.query("SET territory.provenance_lab='synthetic'");
  await first.query(sql);
  await second.query("SET territory.provenance_lab='synthetic'; SET territory.vip_lab='synthetic'; SET territory.transfer_lab='synthetic'");
  await first.query("SET territory.transfer_lab='synthetic'");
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
  if (history) return measureHistory();
  const daily=await dailyProof();
  await assert.rejects(applyDaily(first,other,daily.ticket),/daily_unavailable/);
  await assert.rejects(applyDaily(first,owner,uuid()),/daily_unavailable/);
  for (const role of ['anon','authenticated','service_role']) {
    await second.query('SET ROLE '+role);
    await assert.rejects(recoverDaily(second,owner,daily.day),/permission denied/);
    await assert.rejects(check(state,owner,second),/permission denied/);
    await assert.rejects(second.query('SELECT * FROM stock_lab.openings'),/permission denied/);
    await assert.rejects(second.query('SELECT * FROM stock_lab.movements'),/permission denied/);
    await assert.rejects(second.query('SELECT * FROM stock_lab.reconcile_detail($1,$2)',[owner,state]),/permission denied/);
    await assert.rejects(applyDaily(second,owner,daily.ticket),/permission denied/);
    await assert.rejects(second.query('SELECT * FROM stock_lab.daily_claims'),/permission denied/);
    await assert.rejects(second.query('SELECT * FROM stock_lab.daily_history'),/permission denied/);
    await assert.rejects(second.query('SELECT stock_lab.claim_day($1,current_date)',[owner]),/permission denied/);
    await assert.rejects(second.query('SELECT * FROM stock_lab.daily_awards'),/permission denied/);
    await second.query('RESET ROLE');
  }
  await fault('UPDATE stock_lab.openings SET owner=$1',[other],'missing_evidence');
  await fault('UPDATE stock_lab.openings SET revoked_at=now()',[],'revoked_evidence');
  await fault("UPDATE stock_lab.openings SET valid_until=now()-interval '1 hour'",[],'expired_evidence');
  await fault("UPDATE stock_lab.openings SET belt=jsonb_set(belt,'{0,qty}','6')",[],'invalid_opening');
  // Inventory-only scenario with no Trials opening or combat state.
  const fight=(await battles.start(uuid(),'stock_only_8')).id;
  await assert.rejects(applyDaily(first,owner,daily.ticket),/daily_fight_pending/);
  const debit=uuid();
  await battles.consume(fight,debit,0,0,'belt_0');
  await battles.finish(fight);
  const spent=await read();
  assert.equal(await check(spent.game_state),'matched');
  const grant=uuid();
  const lot={...potion,id:'earned',qty:3};
  await first.query(`INSERT INTO attempt_lab.awards(id,fight,player,vip_tier,lot)
    VALUES($1,$2,$3,3,$4)`,[grant,fight,owner,lot]);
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
    [grant],'unproven_award',{verified_revision:'1',failed_operation:grant});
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
    [grant],'unproven_award',{verified_revision:'1',failed_operation:grant});
  await fault(`UPDATE attempt_lab.settled SET receipt='{"changed":true}' WHERE award_id=$1`,
    [grant],'unproven_movement');
  await fault("UPDATE stock_lab.stock SET bag='[]'",[],'registry_conflict');
  await fault(`UPDATE stock_lab.receipts SET request='{"action":"return"}' WHERE operation=$1`,
    [debit],'unproven_movement');
  assert.deepEqual(await read(),paid);
  assert.equal(await check(paid.game_state),'matched');
  await assert.rejects(applyDaily(second,owner,daily.ticket),/daily_fight_pending/);
  const vip=await refill(first,owner,fight);
  assert.equal(vip.changed,true);
  assert.match(vip.proof,/^[a-f0-9]{64}$/);
  const filled=await read();
  assert.equal(filled.revision,3);
  assert.equal(await check(filled.game_state),'matched');
  assert.equal(await check(paid.game_state),'snapshot_conflict');
  assert.deepEqual(await refill(second,owner,fight),vip);
  await fault(`UPDATE attempt_lab.settled SET receipt=receipt-'proof' WHERE fight=$1`,
    [fight],'unproven_movement');
  await fault(`UPDATE stock_lab.movements SET old_bag='[]' WHERE revision=3`,[],'unproven_movement');
  const back={action:'return',index:0,revision:3,operation:uuid()};
  // Receipt insertion is the last write. Its failure must also remove the
  // captured movement and restore the original belt, bag and revision.
  await first.query(`CREATE FUNCTION stock_lab.reject_test_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'test_receipt_failure'; END $$;
    CREATE TRIGGER reject_test_receipt BEFORE INSERT ON stock_lab.receipts FOR EACH ROW
    WHEN (current_setting('territory.proof_fault',true)='on') EXECUTE FUNCTION stock_lab.reject_test_receipt();
    SET territory.proof_fault='on'`);
  await assert.rejects(transfer(first,owner,back),/test_receipt_failure/);
  await first.query("SET territory.proof_fault='off'");
  assert.deepEqual(await read(),filled);
  assert.equal((await one(first,'SELECT count(*)::int n FROM stock_lab.movements')).n,1);
  const result=await transfer(first,owner,back);
  const returned=await read();
  assert.equal(await check(returned.game_state),'matched');
  assert.equal(returned.belt[0],null);
  const equip={action:'equip',index:returned.bag.findIndex(i=>i.type==='potion'),revision:4,operation:uuid()};
  await transfer(second,owner,equip);
  const equipped=await read();
  assert.equal(equipped.revision,5);
  assert.equal(await check(equipped.game_state),'matched');
  assert.deepEqual(await one(first,'SELECT * FROM stock_lab.reconcile_detail($1,$2)',[owner,equipped.game_state]),
    {verdict:'matched',verified_revision:'5',failed_operation:null});
  assert.deepEqual(await transfer(second,owner,back),result);
  assert.deepEqual(await read(),equipped);
  await fault(`UPDATE stock_lab.movements SET new_bag=jsonb_set(new_bag,'{0,qty}','999')
    WHERE revision=4`,[],'unproven_movement',{verified_revision:'3',failed_operation:back.operation});
  await fault("UPDATE stock_lab.receipts SET result=result-'proof' WHERE operation=$1",
    [back.operation],'unproven_movement');
  await fault('DELETE FROM stock_lab.movements WHERE revision=5',[],'unproven_movement');
  assert.equal((await one(first,'SELECT count(*)::int n FROM stock_lab.movements')).n,3);
  await exerciseDaily(daily,equipped);
  await recoveryProof(daily);
  await restartProof('before');
  await restartProof('after');
  const exhausted=await trialProof();
  await roundProof();
  await doseProof('revoke');
  await doseProof('rollback');
  await doseProof('abandon');
  await doseProof(true);
  await doseProof();
  await first.query(`CREATE FUNCTION attempt_lab.fail_chest() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test_chest_failure'; END $$;
    CREATE TRIGGER fail_chest BEFORE INSERT ON territory_private.trial_chest_v1 FOR EACH ROW
    WHEN (current_setting('territory.chest_fault',true)='on') EXECUTE FUNCTION attempt_lab.fail_chest()`);
  const vault=readFileSync('supabase/migrations/20261109224945_trial_chest_vault_v1.sql','utf8');
  const start=vault.indexOf('CREATE OR REPLACE FUNCTION territory_private.roll_trial_chest_v1');
  const stop=vault.indexOf('REVOKE ALL ON FUNCTION public.territory_trial_chest_open_v1',start);
  assert.ok(start>0 && stop>start);
  await first.query(vault.slice(start,stop));
  await first.query(fixture('stage8-trial-open.sql'));
  await first.query(`CREATE TRIGGER fail_open BEFORE UPDATE ON territory_private.trial_chest_v1 FOR EACH ROW
    WHEN (current_setting('territory.chest_fault',true)='on') EXECUTE FUNCTION attempt_lab.fail_chest()`);
  await first.query(`CREATE FUNCTION attempt_lab.fail_defeat() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test_defeat_failure'; END $$;
    CREATE TRIGGER fail_defeat AFTER UPDATE ON attempt_lab.fights FOR EACH ROW
    WHEN (NEW.finished AND current_setting('territory.defeat_fault',true)='on')
    EXECUTE FUNCTION attempt_lab.fail_defeat()`);
  for (const stones of [6,50]) await waveProof(stones,'defeated');
  console.log('PASS #466 defeat: atomic close, rollback, replay, two devices, no prize, successor preserved, cold recovery');
  await waveProof(50,null,true);
  await waveProof(49,'won',false,true);
  for (const n of [35,48,49,50]) await waveProof(n,n>=49?'won':'out_of_stones');
  console.log('PASS #466 atomic win: final debit, reservation rollback, lost process, abandon and finish');
  console.log('PASS #466 vault: one opening, two devices, lost response, rollback, late win, receipt tamper, equip');
  console.log('PASS #466 sealed chest: boss proof, last stone, one reservation, two devices, rollback, lost reply');
  console.log('PASS #466 waves: 35 intermediate loss, 48 boss alive, 49 last stone win, 50 spare, two devices');
  console.log('PASS #125/#466 restart: process exit before/after COMMIT, receipt 1 with stock 2, no automatic retry');
  // End of this disposable scenario. Matching mirrors alone are not proof.
  await first.query('UPDATE stock_lab.openings SET revoked_at=now() WHERE owner=$1',[owner]);
  await assert.rejects(transferOrRefresh(second,owner,{...back,operation:uuid()}),
    /transfer_refresh_unverified/);
  await ownerSaveProof(exhausted);
  await stockRegressions({connect,one,attempts,stock,transfer,refill});
  console.log('PASS #466 VIP, return, equip, replay, missing proof, altered lots');
  console.log('PASS #125/#466 read-only: opening, debit, award, concurrent commit, stale snapshot, gaps, revoked evidence, equal-total lot swaps');
}
try {
  if (process.argv[2]==='--restart-child') await restartChild(process.argv[3],process.argv[4]);
  else if (process.argv[2]==='--dose-child') {
    const {id,heal}=JSON.parse(readFileSync(0,'utf8'));
    await first.query("SET territory.trial_lab='synthetic'");
    await attempts(first,id,stock).consume(...heal);
    process.exit(0);
  } else if (process.argv[2]==='--open-child') {
    const [id,stamp]=JSON.parse(readFileSync(0,'utf8'));
    await first.query("SET territory.trial_lab='synthetic'");
    await first.query("SELECT set_config('request.test_uid',$1,false)",[id]);
    await first.query('SELECT attempt_lab.open_chest(10,$1)',[stamp]);
    process.exit(0);
  } else if (process.argv[2]==='--reload-child') {
    await first.query("SET territory.trial_lab='synthetic'");
    const {id,fight}=JSON.parse(readFileSync(0,'utf8'));
    await attempts(first,id,stock).restartTrial(fight,36,2);
    process.exit(0);
  } else if (process.argv[2]==='--round-child') {
    await first.query("SET territory.trial_lab='synthetic'");
    const {id,last}=JSON.parse(readFileSync(0,'utf8'));
    Math.random=()=>0.70;
    await trialRound(first,id,last);
    process.exit(0);
  } else if (process.argv[2]==='--strike-child') {
    await first.query("SET territory.trial_lab='synthetic'");
    await first.query('SELECT attempt_lab.strike($1,$2,$3,$4)',JSON.parse(readFileSync(0,'utf8')));
    process.exit(0);
  } else await scenario();
} finally { await first.end(); await second.end(); }
