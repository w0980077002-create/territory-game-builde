// #125/#466. Only called by the disposable PG17 eleven-trigger harness.
// These are generic stage encounters. Trial floors have a separate trusted
// coordinator, strike ledger and cross-attempt dose budget.
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';

export async function stockRegressions(context) {
  for (const run of [registry, admission, transfers, vip]) {
    const first=await context.connect();
    try {
      const second=await context.connect();
      try {
        await Promise.all([first,second].map(db=>db.query("SET territory.provenance_lab='synthetic'")));
        await run(first,second,context);
      } finally { await second.end(); }
    } finally { await first.end(); }
  }
}

async function registry(a,b,{connect}) {
  const owner = uuid(), other = uuid();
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

  await a.query('INSERT INTO public.players(id,level,game_state) VALUES($1,1,$3),($2,1,$3)',[owner,other,opening]);
  // Independent fixture evidence. No SELECT from client-controlled game_state.
  await a.query(`INSERT INTO stock_lab.stock(owner,evidence,belt,bag)
    VALUES($1,$2,$3,stock_lab.project($4,false))`,[owner,uuid(),JSON.stringify(belt),JSON.stringify(bag)]);
  for(const role of ['anon','authenticated','service_role']) {
    await b.query('SET ROLE '+role);
    await assert.rejects(debit(b,uuid(),0),/permission denied/);
    await assert.rejects(b.query('SELECT * FROM stock_lab.stock'),/permission denied/);
    await b.query('RESET ROLE');
  }
  const before = await read();
  await assert.rejects(debit(a,uuid(),0,other),/stock_revision/);
  await assert.rejects(debit(a,uuid(),0,owner,-1),/stock_invalid_slot/);
  await assert.rejects(debit(a,uuid(),0,owner,0,'batch-b'),/stock_invalid_slot/);
  await a.query('BEGIN');
  await debit(a,uuid(),0);
  await a.query('ROLLBACK');
  assert.deepEqual(await read(),before);
  const op = uuid();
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
  const outcomes = await Promise.allSettled([debit(a,uuid(),1),debit(b,uuid(),1)]);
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
  const reopened=await connect();
  try { assert.deepEqual(await debit(reopened,op,0),replies[0]); }
  finally { await reopened.end(); }
  await asPlayer(owner);
  await assert.rejects(cas(final,valid),/stock_conflict/);
  await b.query('RESET ROLE');
  await assert.rejects(debit(a,uuid(),2),/stock_invalid_slot/);
  assert.deepEqual(await read(),final);
  console.log('PASS #125/#466 PG17: two writers, replay, restart, rollback, stale saves, permissions, 7 stored + 2 spent');
}

async function admission(first,second,{connect,one,attempts,stock}) {
  const owner=uuid(), other=uuid();
  const potion={id:'belt_0',type:'potion',qty:4,name:'Health',rarity:'rare',effect:{stat:'hp',value:10}};
  const belt=[potion,{...potion,id:'split',qty:2},{...potion,id:'locked'},null,null,null,null];
  const state={belt,inventory:[],player:{level:1,gold:100000,gems:17,equipped:{},
    stats:{attack:10,defense:5,maxHp:100,critChance:0}},forgeMaterials:10000,battleStones:10};
  await first.query(`INSERT INTO public.players(id,level,arena_wins,game_state)
    VALUES ($1,1,100,$3),($2,1,100,$3)`,[owner,other,state]);
  await first.query(`INSERT INTO stock_lab.stock(owner,evidence,belt,bag) VALUES ($1,$2,$3,'[]')`,
    [owner,uuid(),JSON.stringify(belt)]);
  const a=attempts(first,owner,stock), b=attempts(second,owner,stock);
  const startA=uuid(), startB=uuid();
  const [start,resume]=await Promise.all([a.start(startA,'stage_8'),b.start(startB,'stage_8')]);
  assert.equal(start.id,resume.id);
  const id=start.id;
  await assert.rejects(b.start(uuid(),'stage_9'),/attempt_active/);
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
    assert.equal((await client.start(uuid(),'stage_8')).id,id);
    await assert.rejects(client.consume(id,uuid(),5,1,'split'),/attempt_limit/);
    await client.finish(id);
    await assert.rejects(client.consume(id,uuid(),5,1,'split'),/attempt_missing/);
    assert.deepEqual(await client.consume(id,op,0,0,potion.id),results[0]);
    for (const key of [startA,startB])
      await assert.rejects(client.start(key,'stage_8'),/attempt_closed_or_changed/);
    // A key used in the ledger before this session must not count as a
    // charge here, even when the old request has exactly the same arguments.
    const oldOp=uuid();
    await stock.debit(reopened,owner,oldOp,5,2,'locked');
    const next=await client.start(uuid(),'stage_2');
    await assert.rejects(client.consume(next.id,oldOp,5,2,'locked'),/attempt_operation_reused/);
    assert.notEqual(next.id,id);
    assert.equal(next.opening[1].qty,1);
    await assert.rejects(client.consume(next.id,op,0,0,potion.id),/attempt_operation_reused/);
    // A WebView disappears without finish and loses its local attempt id.
    const lost=uuid();
    const revision=6;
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
  assert.equal(remaining[2].qty,3);
  assert.equal((await one(first,'SELECT count(*)::int n FROM attempt_lab.uses WHERE player=$1',[owner])).n,6);
  console.log('PASS #466 admission: two clients, rollback, replay, restart, fifth allowed, sixth refused, closed fight, explicit abandon');
}

async function transfers(first,second,{connect,one,attempts,stock,transfer}) {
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
    FOR EACH ROW WHEN (current_setting('territory.fail_transfer',true)='yes') EXECUTE FUNCTION stock_lab.fail_receipt();
    SET territory.fail_transfer='yes'`);
  await assert.rejects(transfer(first,owner,put),/simulated_receipt_failure/);
  await first.query("SET territory.fail_transfer='no'");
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
  const session=attempts(first,owner,stock);
  const fight=await session.start(uuid(),'stage_12');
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
}

async function vip(first,second,{connect,one,attempts,stock,refill}) {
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
  const battles=attempts(first,owner,stock);
  const start=async()=> (await battles.start(uuid(),'stage_8')).id;
  const settle=(id,tier,outcome='paid_win')=>first.query(`INSERT INTO attempt_lab.settled
    (fight,settlement_id,outcome,vip_tier) VALUES($1,$2,$3,$4)`,[id,uuid(),outcome,tier]);
  const enable=db=>db.query("SET territory.vip_lab='synthetic'");
  await Promise.all([enable(first),enable(second)]);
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
}
