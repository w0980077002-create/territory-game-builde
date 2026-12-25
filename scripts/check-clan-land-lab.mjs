import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const db=new PGlite();
const read=p=>readFileSync(p,'utf8');
const id=n=>'10000000-0000-0000-0000-'+String(n).padStart(12,'0');
const A=id(1), B=id(2), C=id(3), D=id(4), E=id(5), F=id(6), CA=id(11), CB=id(12);
const q=async(s,args=[]) => (await db.query(s,args)).rows;
async function claim(actor,op,region,revision) {
  await q("SELECT set_config('request.jwt.claim.sub',$1,false)",[actor??'']);
  await q('BEGIN');
  try {
    await q('SET LOCAL ROLE authenticated');
    const result=(await q('SELECT territory_clan_land_lab.claim_neutral($1::uuid,$2,$3::bigint) AS value',[op,region,revision]))[0].value;
    await q('COMMIT');
    return result;
  } catch(e) { await q('ROLLBACK'); throw e; }
}
async function snapshot(actor,role='authenticated') {
  await q("SELECT set_config('request.jwt.claim.sub',$1,false)",[actor??'']);
  await q('BEGIN');
  try {
    await q(role==='anon'?'SET LOCAL ROLE anon':'SET LOCAL ROLE authenticated');
    const result=(await q('SELECT territory_clan_land_lab.ownership_snapshot() AS value'))[0].value;
    await q('COMMIT');
    return result;
  } catch(e) { await q('ROLLBACK'); throw e; }
}
const land=(region_id,status,revision=0,owner_name=null,owner_tag=null,protected_until_ms=null,protection=protected_until_ms===null?'none':'active')=>({region_id,status,revision,owner_name,owner_tag,protection,protected_until_ms});
const shield=async region=>(await q('SELECT (extract(epoch FROM protected_until)*1000)::bigint AS ms FROM territory_clan_land_lab.regions WHERE region_id=$1',[region]))[0].ms;
try {
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT nullif(current_setting(''request.jwt.claim.sub'',true),'''')::uuid';
    CREATE TABLE public.players(id uuid PRIMARY KEY,banned boolean NOT NULL DEFAULT false, gold bigint NOT NULL DEFAULT 123, game_state jsonb NOT NULL DEFAULT '{"keep":true}'::jsonb);`);
  // Actual existing clan schema in a throwaway DB, never a production connection.
  await db.exec(read('supabase/migrations/20261017_clans_schema_v1.sql'));
  for(const player of [A,B,C,D,E,F]) await q('INSERT INTO public.players(id,banned) VALUES($1,$2)',[player,player===F]);
  await q("INSERT INTO clans(id,name,tag,leader_id,treasury_gold) VALUES($1,'North','N',$2,1000),($3,'South','S',$4,2000)",[CA,A,CB,B]);
  for(const [clan,player,role] of [[CA,A,'leader'],[CB,B,'leader'],[CA,C,'deputy'],[CA,D,'member'],[CB,F,'deputy']])
    await q('INSERT INTO clan_members(clan_id,player_id,role) VALUES($1,$2,$3)',[clan,player,role]);
  const beforePlayers=await q('SELECT * FROM players ORDER BY id');
  const beforeClans=await q('SELECT * FROM clans ORDER BY id');
  const beforeMembers=await q('SELECT * FROM clan_members ORDER BY player_id');
  await db.exec(read('supabase/staged/territory_clan_land_lab.sql'));
  assert.equal((await q("SELECT has_schema_privilege('authenticated','territory_clan_land_lab','USAGE') AS ok"))[0].ok,false);
  assert.equal((await q("SELECT has_function_privilege('authenticated','territory_clan_land_lab.claim_neutral(uuid,text,bigint)','EXECUTE') AS ok"))[0].ok,false);
  for(const role of ['authenticated','anon']) {
    assert.equal((await q("SELECT has_function_privilege($1,'territory_clan_land_lab.ownership_snapshot()','EXECUTE') AS ok",[role]))[0].ok,false);
  }
  for(const fn of ['open_contest(uuid,text,bigint)','bind_contest_war(uuid,bigint)','accept_contest(uuid)','start_contest_war(uuid)','settle_contest(uuid)','cancel_contest(uuid)']) {
    assert.equal((await q("SELECT has_function_privilege('authenticated',$1,'EXECUTE') AS ok",['territory_clan_land_lab.'+fn]))[0].ok,false);
  }
  // The harness alone enables RPC execution; staged SQL exposes nothing.
  await db.exec('GRANT USAGE ON SCHEMA territory_clan_land_lab TO authenticated; GRANT EXECUTE ON FUNCTION territory_clan_land_lab.claim_neutral(uuid,text,bigint) TO authenticated; GRANT EXECUTE ON FUNCTION territory_clan_land_lab.ownership_snapshot() TO authenticated');
  await assert.rejects(snapshot(A,'anon'),/permission denied/);
  for(const actor of [null,E,F]) await assert.rejects(snapshot(actor),/land_permission/);
  assert.deepEqual(await snapshot(D),['lab_north','lab_pass','lab_watch'].map(region=>land(region,'neutral')));
  assert.equal((await q("SELECT has_table_privilege('authenticated','territory_clan_land_lab.regions','UPDATE') AS ok"))[0].ok,false);
  await assert.rejects(claim(null,id(20),'lab_north',0),/land_bad_request/);
  for(const actor of [D,E,F]) await assert.rejects(claim(actor,id(20),'lab_north',0),/land_permission/);
  await assert.rejects(claim(A,id(20),'not_a_region',0),/land_unknown_region/);
  const start=Number((await q('SELECT (extract(epoch FROM clock_timestamp())*1000)::bigint AS ms'))[0].ms);
  const first=await claim(A,id(21),'lab_north',0);
  const northShield=Number(await shield('lab_north'));
  const finish=Number((await q('SELECT (extract(epoch FROM clock_timestamp())*1000)::bigint AS ms'))[0].ms);
  assert.ok(northShield>=start+86400000-1 && northShield<=finish+86400000+1,'Server 24-hour shield');
  assert.deepEqual(first,{region_id:'lab_north',owner_clan_id:CA,revision:1,operation_id:id(21)});
  assert.deepEqual(await claim(A,id(21),'lab_north',0),first);
  assert.equal(Number(await shield('lab_north')),northShield,'Replay cannot extend protection');
  await assert.rejects(claim(A,id(21),'lab_pass',0),/land_operation_conflict/);
  await assert.rejects(claim(A,id(21),'lab_north',1),/land_operation_conflict/);
  await assert.rejects(claim(B,id(22),'lab_north',0),/land_stale_revision/);
  await assert.rejects(claim(B,id(22),'lab_north',1),/land_protected/);
  await assert.rejects(claim(A,id(29),'lab_north',1),/land_not_neutral/);
  await assert.rejects(claim(C,id(23),'lab_pass',0),/land_daily_limit/);
  const second=await claim(B,id(24),'lab_pass',0);
  const passShield=Number(await shield('lab_pass'));
  const savedRegions=await q('SELECT * FROM territory_clan_land_lab.regions ORDER BY region_id');
  const savedReceipts=await q('SELECT * FROM territory_clan_land_lab.receipts ORDER BY actor_id');
  assert.deepEqual(await snapshot(D),[
    land('lab_north','own',1,'North','N',northShield),land('lab_pass','other',1,'South','S',passShield),land('lab_watch','neutral')
  ]);
  assert.deepEqual(await snapshot(B),[
    land('lab_north','other',1,'North','N',northShield),land('lab_pass','own',1,'South','S',passShield),land('lab_watch','neutral')
  ]);
  assert.deepEqual(await q('SELECT * FROM territory_clan_land_lab.regions ORDER BY region_id'),savedRegions);
  assert.deepEqual(await q('SELECT * FROM territory_clan_land_lab.receipts ORDER BY actor_id'),savedReceipts);
  // Boundary tested with DB clock fixtures, never a client clock.
  await q("UPDATE territory_clan_land_lab.regions SET protected_until=clock_timestamp()-interval '1 second' WHERE region_id='lab_north'");
  const expiredMs=Number(await shield('lab_north'));
  assert.deepEqual((await snapshot(B))[0],land('lab_north','other',1,'North','N',expiredMs,'expired'));
  await assert.rejects(claim(B,id(22),'lab_north',1),/land_not_neutral/);
  assert.deepEqual(await claim(A,id(21),'lab_north',0),first);
  assert.equal(Number(await shield('lab_north')),expiredMs,'Replay after expiration cannot re-arm shield');
  assert.equal(second.owner_clan_id,CB);
  assert.equal((await q('SELECT count(*)::int AS n FROM territory_clan_land_lab.receipts'))[0].n,2);
  assert.deepEqual(await q('SELECT * FROM players ORDER BY id'),beforePlayers);
  assert.deepEqual(await q('SELECT * FROM clans ORDER BY id'),beforeClans);
  assert.deepEqual(await q('SELECT * FROM clan_members ORDER BY player_id'),beforeMembers);
  assert.equal((await q("SELECT owner_clan_id FROM territory_clan_land_lab.regions WHERE region_id='lab_watch'"))[0].owner_clan_id,null);
  // Inject a receipt failure: update and receipt must roll back together.
  await q("UPDATE territory_clan_land_lab.receipts SET claim_day=claim_day-1");
  await db.exec("CREATE FUNCTION territory_clan_land_lab.reject_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture_reject'; END $$; CREATE TRIGGER fixture_reject BEFORE INSERT ON territory_clan_land_lab.receipts FOR EACH ROW EXECUTE FUNCTION territory_clan_land_lab.reject_receipt()");
  await assert.rejects(claim(C,id(25),'lab_watch',0),/fixture_reject/);
  assert.equal((await q("SELECT revision::int AS rev FROM territory_clan_land_lab.regions WHERE region_id='lab_watch'"))[0].rev,0);
  assert.equal(await shield('lab_watch'),null,'Rollback must remove pending shield');
  await db.exec('DROP TRIGGER fixture_reject ON territory_clan_land_lab.receipts');
  assert.equal((await claim(C,id(25),'lab_watch',0)).owner_clan_id,CA);
  // Deleted owner does not turn an occupied land into a claimable neutral land.
  await q('DELETE FROM public.clans WHERE id=$1',[CB]);
  assert.deepEqual((await snapshot(A))[1],land('lab_pass','unavailable',1));
  await assert.rejects(snapshot(B),/land_permission/);
  await assert.rejects(claim(A,id(27),'lab_pass',1),/land_not_neutral/);
  console.log('Clan land lab PASS: read-only snapshots, orphan fail-closed, ACL, membership, version conflict, ownership, shared UTC quota, replay, rollback, unchanged player/clan rows.');
  await db.exec(read('supabase/staged/territory_clan_expansion_lab.sql'));
  for(const fn of ['request_alliance(uuid,uuid)','respond_alliance(uuid,boolean)','end_alliance(uuid)','begin_fortification(uuid,text,bigint)','complete_fortification(uuid)','expansion_snapshot(int)'])
    assert.equal((await q("SELECT has_function_privilege('authenticated',$1,'EXECUTE') AS ok",['territory_clan_land_lab.'+fn]))[0].ok,false);
  console.log('Clan expansion lab SQL and ACL PASS');
} finally { await db.close(); }
