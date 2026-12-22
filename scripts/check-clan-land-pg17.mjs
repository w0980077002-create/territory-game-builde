import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';

const url=process.env.CLAN_LAND_TEST_DATABASE_URL;
assert.ok(url,'Explicit disposable database URL required');
const parsed=new URL(url);
assert.equal(parsed.protocol,'postgresql:');
assert.equal(parsed.hostname,'127.0.0.1');
assert.equal(parsed.port,'5432');
assert.equal(parsed.pathname,'/territory_clan_land_ci');
assert.equal(parsed.username,'postgres');
assert.equal(parsed.search,'');
assert.equal(parsed.hash,'');
const clients=[0,1,2].map(()=>new pg.Client({connectionString:url,connectionTimeoutMillis:5000}));
const [admin,first,second]=clients;
const q=async(c,s,args=[]) => (await c.query(s,args)).rows;
const id=n=>'20000000-0000-0000-0000-'+String(n).padStart(12,'0');
const A=id(1),B=id(2),C=id(3),CA=id(11),CB=id(12);
const read=p=>readFileSync(p,'utf8');

async function beginActor(c,actor) {
  await c.query('BEGIN');
  await c.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[actor]);
  await c.query('SET LOCAL ROLE authenticated');
}
async function capture(c,op,region,rev=0) {
  return (await q(c,'SELECT territory_clan_land_lab.claim_neutral($1::uuid,$2,$3::bigint) AS value',[op,region,rev]))[0].value;
}
const settle=p=>p.then(value=>({value}),error=>({error}));
async function blockedBy(blocker,waiting) {
  const [pid1,pid2]=await Promise.all([blocker,waiting].map(c=>q(c,'SELECT pg_backend_pid() AS pid').then(r=>r[0].pid)));
  // Never query the waiting connection while its capture query is active.
  return {pid1,pid2};
}
async function waitLock(blockerPid,waitingPid) {
  for(let i=0;i<120;i++) {
    const [{blocked}]=await q(admin,'SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked',[blockerPid,waitingPid]);
    if(blocked)return;
    await delay(25);
  }
  assert.fail('Second session did not block on the expected first session');
}
async function clearLab() {
  await admin.query('TRUNCATE territory_clan_land_lab.receipts; UPDATE territory_clan_land_lab.regions SET owner_clan_id=NULL, revision=0, protected_until=NULL');
}
async function assertOwnership(region,clan,count=1) {
  const [row]=await q(admin,'SELECT owner_clan_id,revision::int AS revision FROM territory_clan_land_lab.regions WHERE region_id=$1',[region]);
  assert.deepEqual(row,{owner_clan_id:clan,revision:1});
  assert.equal((await q(admin,'SELECT count(*)::int AS n FROM territory_clan_land_lab.receipts'))[0].n,count);
}
function assertRetry(outcome) {
  assert.equal(outcome.error?.code,'55P03');
  assert.match(outcome.error?.message??'',/land_retry/);
}
async function runActor(c,actor,op,region) {
  await beginActor(c,actor);
  const outcome=await settle(capture(c,op,region));
  await c.query(outcome.error?'ROLLBACK':'COMMIT');
  return outcome;
}
async function busyRace({actor1,actor2,op1,op2,region1,region2}) {
  await beginActor(first,actor1);
  const a=await capture(first,op1,region1);
  // Under same-actor or same-clan legacy row locks the second request must
  // return retry *before* first can commit, not wait in a mixed lock order.
  const blocked=await runActor(second,actor2,op2,region2);
  assertRetry(blocked);
  await first.query('COMMIT');
  const b=await runActor(second,actor2,op2,region2);
  return {a,b};
}
async function race({actor1,actor2,op1,op2,region1,region2,rollback=false}) {
  await beginActor(first,actor1);
  await beginActor(second,actor2);
  const {pid1,pid2}=await blockedBy(first,second);
  const a=await capture(first,op1,region1);
  const b=settle(capture(second,op2,region2));
  // Assert actual PostgreSQL lock contention, not just Promise.all timing.
  try { await waitLock(pid1,pid2); }
  finally { await first.query(rollback?'ROLLBACK':'COMMIT'); }
  const outcome=await b;
  await second.query(outcome.error?'ROLLBACK':'COMMIT');
  return {a,b:outcome};
}
try {
  await Promise.all(clients.map(c=>c.connect()));
  for(const c of clients) await c.query("SET lock_timeout='12s'; SET statement_timeout='20s'");
  const [{version,db}]=await q(admin,"SELECT current_setting('server_version_num')::int AS version,current_database() AS db");
  assert.ok(version>=170000 && version<180000,'PostgreSQL 17 required');
  assert.equal(db,'territory_clan_land_ci');
  const [{n}]=await q(admin,"SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p')");
  assert.equal(n,0,'Refuse nonempty database');
  assert.equal((await q(admin,"SELECT count(*)::int AS n FROM pg_namespace WHERE nspname IN ('auth','territory_clan_land_lab')"))[0].n,0);
  await admin.query(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT nullif(current_setting(''request.jwt.claim.sub'',true),'''')::uuid';
    CREATE TABLE public.players(id uuid PRIMARY KEY,banned boolean NOT NULL DEFAULT false, gold bigint NOT NULL DEFAULT 123, game_state jsonb NOT NULL DEFAULT '{"keep":true}'::jsonb);`);
  await admin.query(read('supabase/migrations/20261017_clans_schema_v1.sql'));
  for(const actor of [A,B,C]) await q(admin,'INSERT INTO public.players(id) VALUES($1)',[actor]);
  await q(admin,"INSERT INTO public.clans(id,name,tag,leader_id,treasury_gold) VALUES($1,'North','N',$2,1000),($3,'South','S',$4,2000)",[CA,A,CB,B]);
  for(const [clan,actor,role] of [[CA,A,'leader'],[CB,B,'leader'],[CA,C,'deputy']])
    await q(admin,'INSERT INTO public.clan_members(clan_id,player_id,role) VALUES($1,$2,$3)',[clan,actor,role]);
  const originalPlayers=await q(admin,'SELECT * FROM public.players ORDER BY id');
  const originalClans=await q(admin,'SELECT * FROM public.clans ORDER BY id');
  const originalMembers=await q(admin,'SELECT * FROM public.clan_members ORDER BY player_id');
  await admin.query(read('supabase/staged/territory_clan_land_lab.sql'));
  assert.equal((await q(admin,"SELECT has_function_privilege('authenticated','territory_clan_land_lab.claim_neutral(uuid,text,bigint)','EXECUTE') AS ok"))[0].ok,false);
  await admin.query('GRANT USAGE ON SCHEMA territory_clan_land_lab TO authenticated; GRANT EXECUTE ON FUNCTION territory_clan_land_lab.claim_neutral(uuid,text,bigint) TO authenticated; GRANT EXECUTE ON FUNCTION territory_clan_land_lab.ownership_snapshot() TO authenticated');

  // Read-only snapshot must not expose uncommitted captures or block on writer rows.
  await beginActor(first,A);
  await capture(first,id(19),'lab_north');
  await beginActor(second,B);
  await second.query("SET LOCAL lock_timeout='500ms'");
  const snapshot=async c=>(await q(c,'SELECT territory_clan_land_lab.ownership_snapshot() AS value'))[0].value;
  assert.equal((await snapshot(second))[0].status,'neutral');
  await first.query('COMMIT');
  const committed=(await snapshot(second))[0];
  const [{ms}]=await q(admin,"SELECT (extract(epoch FROM protected_until)*1000)::bigint AS ms FROM territory_clan_land_lab.regions WHERE region_id='lab_north'");
  assert.deepEqual(committed,{region_id:'lab_north',revision:1,status:'other',owner_name:'North',owner_tag:'N',protection:'active',protected_until_ms:Number(ms)});
  assert.ok(committed.protected_until_ms>Number((await q(admin,'SELECT (extract(epoch FROM clock_timestamp())*1000)::bigint AS ms'))[0].ms));
  await second.query('COMMIT');
  // An untrusted caller cannot reuse the neutral claim path during or after a shield.
  await beginActor(second,B);
  assert.match((await settle(capture(second,id(18),'lab_north',1))).error?.message??'',/land_protected/);
  await second.query('ROLLBACK');
  await admin.query("UPDATE territory_clan_land_lab.regions SET protected_until=clock_timestamp()-interval '1 second' WHERE region_id='lab_north'");
  await beginActor(second,B);
  assert.equal((await snapshot(second))[0].protection,'expired');
  assert.match((await settle(capture(second,id(18),'lab_north',1))).error?.message??'',/land_not_neutral/);
  await second.query('ROLLBACK');
  const expiredBeforeReplay=await q(admin,"SELECT protected_until FROM territory_clan_land_lab.regions WHERE region_id='lab_north'");
  await beginActor(first,A);
  assert.equal((await capture(first,id(19),'lab_north')).owner_clan_id,CA);
  await first.query('COMMIT');
  assert.deepEqual(await q(admin,"SELECT protected_until FROM territory_clan_land_lab.regions WHERE region_id='lab_north'"),expiredBeforeReplay);
  await assertOwnership('lab_north',CA);
  await clearLab();
  console.log('PG17 PASS: snapshot sees only committed land and does not wait on claim writer');

  let result=await race({actor1:A,actor2:B,op1:id(21),op2:id(22),region1:'lab_north',region2:'lab_north'});
  assert.match(result.b.error?.message??'',/land_stale_revision/);
  await assertOwnership('lab_north',CA);
  console.log('PG17 PASS: competing clans, one owner and receipt');

  await clearLab();
  result=await busyRace({actor1:A,actor2:C,op1:id(23),op2:id(24),region1:'lab_north',region2:'lab_pass'});
  assert.match(result.b.error?.message??'',/land_daily_limit/);
  await assertOwnership('lab_north',CA);
  assert.equal((await q(admin,"SELECT owner_clan_id FROM territory_clan_land_lab.regions WHERE region_id='lab_pass'"))[0].owner_clan_id,null);
  console.log('PG17 PASS: two members share clan quota');

  await clearLab();
  result=await busyRace({actor1:A,actor2:A,op1:id(25),op2:id(25),region1:'lab_north',region2:'lab_north'});
  assert.deepEqual(result.b.value,result.a);
  await assertOwnership('lab_north',CA);
  console.log('PG17 PASS: same operation concurrent replay');

  await clearLab();
  result=await race({actor1:A,actor2:B,op1:id(26),op2:id(27),region1:'lab_north',region2:'lab_north',rollback:true});
  assert.equal(result.b.value?.owner_clan_id,CB);
  await assertOwnership('lab_north',CB);
  console.log('PG17 PASS: losing uncommitted transaction releases region');

  assert.deepEqual(await q(admin,'SELECT * FROM public.players ORDER BY id'),originalPlayers);
  assert.deepEqual(await q(admin,'SELECT * FROM public.clans ORDER BY id'),originalClans);
  assert.deepEqual(await q(admin,'SELECT * FROM public.clan_members ORDER BY player_id'),originalMembers);
  // Existing contribution path holds clan, then player, then member.
  // A claim must release its partial player/member locks before it returns
  // retry, so the pre-existing transaction can complete without a deadlock.
  await clearLab();
  await first.query('BEGIN');
  await first.query('SELECT id FROM public.clans WHERE id=$1 FOR UPDATE',[CA]);
  assertRetry(await runActor(second,A,id(31),'lab_north'));
  await first.query('SELECT id FROM public.players WHERE id=$1 FOR UPDATE NOWAIT',[A]);
  await first.query('SELECT player_id FROM public.clan_members WHERE player_id=$1 FOR UPDATE NOWAIT',[A]);
  await first.query('ROLLBACK');
  assert.equal((await runActor(second,A,id(31),'lab_north')).value?.owner_clan_id,CA);
  console.log('PG17 PASS: legacy clan-first path avoids partial-lock deadlock; retry succeeds');
  // Lifecycle fixture changes below are deliberate, not claims. The actual
  // production leave/transfer/disband RPC lock order remains a separate gate.
  async function deniedAfterMutation(mutation,params,actor,op) {
    await clearLab();
    await first.query('BEGIN');
    await first.query(mutation,params);
    const blocked=await runActor(second,actor,op,'lab_north');
    assertRetry(blocked);
    await first.query('COMMIT');
    const denied=await runActor(second,actor,op,'lab_north');
    assert.match(denied.error?.message??'',/land_permission/);
    assert.equal((await q(admin,'SELECT count(*)::int AS n FROM territory_clan_land_lab.receipts'))[0].n,0);
  }
  await deniedAfterMutation("UPDATE public.clan_members SET role='member' WHERE player_id=$1",[C],C,id(28));
  await deniedAfterMutation("DELETE FROM public.clan_members WHERE player_id=$1",[A],A,id(29));
  await deniedAfterMutation("DELETE FROM public.clans WHERE id=$1",[CB],B,id(30));
  assert.deepEqual(await q(admin,'SELECT * FROM public.players ORDER BY id'),originalPlayers);
  console.log('PG17 PASS: role revoked, membership removed, missing clan; no claims');

  // Run the repository's exact final staged lifecycle definitions, not SQL
  // substitutes. This harness is intentionally NOT a full stage1 install.
  const artifact=read('supabase/staged/territory_stage1_clans_install.sql');
  const names=['clan_event','clan_set_role','clan_transfer','clan_kick','clan_leave'];
  for (const name of names) {
    const start=artifact.lastIndexOf('CREATE OR REPLACE FUNCTION public.'+name+'(');
    const end=artifact.indexOf('$function$;',start);
    assert.ok(start>=0 && end>start,'Missing final staged RPC '+name);
    await admin.query(artifact.slice(start,end+'$function$;'.length));
  }
  await admin.query(`REVOKE ALL ON FUNCTION public.clan_event(uuid,text,text) FROM PUBLIC, anon, authenticated;
    REVOKE ALL ON FUNCTION public.clan_set_role(uuid,text), public.clan_transfer(uuid), public.clan_kick(uuid), public.clan_leave() FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.clan_set_role(uuid,text), public.clan_transfer(uuid), public.clan_kick(uuid), public.clan_leave() TO authenticated;`);
  const X=id(101),Y=id(102),Z=id(103),W=id(104),CD=id(111),CE=id(112);
  for(const actor of [X,Y,Z,W]) await q(admin,'INSERT INTO public.players(id) VALUES($1)',[actor]);
  await q(admin,"INSERT INTO public.clans(id,name,tag,leader_id) VALUES($1,'East','E',$2),($3,'West','W',$4)",[CD,X,CE,W]);
  for(const [clan,actor,role] of [[CD,X,'leader'],[CD,Y,'deputy'],[CD,Z,'member'],[CE,W,'leader']])
    await q(admin,'INSERT INTO public.clan_members(clan_id,player_id,role) VALUES($1,$2,$3)',[clan,actor,role]);
  const lifecyclePlayers=await q(admin,'SELECT * FROM public.players ORDER BY id');
  async function callRpc(c,actor,sql,args=[]) {
    await beginActor(c,actor);
    try { await q(c,sql,args); await c.query('COMMIT'); }
    catch (e) { await c.query('ROLLBACK'); throw e; }
  }
  async function view(c,actor) {
    await beginActor(c,actor);
    try { const data=await snapshot(c); await c.query('COMMIT'); return data; }
    catch(e) { await c.query('ROLLBACK'); throw e; }
  }
  await clearLab();
  // Actual demotion holds a legacy member row: concurrent claim fails
  // fast, and after commit the old captain cannot capture.
  await beginActor(first,X);
  await q(first,"SELECT public.clan_set_role($1,'member')",[Y]);
  assertRetry(await runActor(second,Y,id(120),'lab_north'));
  await first.query('COMMIT');
  assert.match((await runActor(second,Y,id(120),'lab_north')).error?.message??'',/land_permission/);
  await callRpc(first,X,"SELECT public.clan_set_role($1,'deputy')",[Y]);
  assert.equal((await runActor(second,Y,id(120),'lab_north')).value?.owner_clan_id,CD);
  // Actual transfer does not transfer ownership away from the clan.
  await beginActor(first,X);
  await q(first,'SELECT public.clan_transfer($1)',[Y]);
  assertRetry(await runActor(second,X,id(121),'lab_pass'));
  await first.query('COMMIT');
  assert.match((await runActor(second,X,id(121),'lab_pass')).error?.message??'',/land_permission/);
  assert.equal((await view(second,Y))[0].status,'own');
  // Actual kick removes access while retaining the land and receipt.
  await callRpc(first,Y,'SELECT public.clan_kick($1)',[X]);
  await assert.rejects(view(second,X),/land_permission/);
  assert.match((await runActor(second,X,id(122),'lab_pass')).error?.message??'',/land_permission/);
  await assertOwnership('lab_north',CD);
  // Actual non-leader leave removes access. Do not assert unrelated legacy
  // role ordering; the ownership feature must not rewrite it.
  await callRpc(first,Z,'SELECT public.clan_leave()');
  await assert.rejects(view(second,Z),/land_permission/);
  await assertOwnership('lab_north',CD);
  console.log('PG17 PASS: actual staged demote, transfer, kick, leave preserve clan land');

  // Actual disband before capture: pending mutation returns retry;
  // rollback restores capture eligibility.
  await beginActor(first,W);
  await q(first,'SELECT public.clan_leave()');
  assertRetry(await runActor(second,W,id(123),'lab_pass'));
  await first.query('ROLLBACK');
  // Reverse order: disband must wait for a claim's clan lock.
  await beginActor(first,W);
  await capture(first,id(123),'lab_pass');
  await beginActor(second,W);
  const pids=await blockedBy(first,second);
  const leaving=settle(q(second,'SELECT public.clan_leave()'));
  try { await waitLock(pids.pid1,pids.pid2); }
  finally { await first.query('COMMIT'); }
  const departed=await leaving;
  await second.query(departed.error?'ROLLBACK':'COMMIT');
  assert.ifError(departed.error);
  const orphan=(await view(second,Y)).find(row=>row.region_id==='lab_pass');
  assert.deepEqual(orphan,{region_id:'lab_pass',revision:1,status:'unavailable',owner_name:null,owner_tag:null,protection:'none',protected_until_ms:null});
  await assert.rejects(view(second,W),/land_permission/);
  await beginActor(second,Y);
  assert.match((await settle(capture(second,id(124),'lab_pass',1))).error?.message??'',/land_not_neutral/);
  await second.query('ROLLBACK');
  await assertOwnership('lab_pass',CE,2);
  assert.deepEqual(await q(admin,'SELECT * FROM public.players ORDER BY id'),lifecyclePlayers);
  console.log('PG17 PASS: actual staged disband rollback and claim-before-disband race; orphan remains occupied');
} finally {
  // Closing each session rolls back its transaction even on assertion failure.
  await Promise.allSettled(clients.map(c=>c.end()));
}
