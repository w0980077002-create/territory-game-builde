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

  // New isolated fixtures: reservation and trusted binding only. No actual
  // matchmaking or settlement call, no mutation of legacy war rows by the lab.
  await clearLab();
  const G=id(201),H=id(202),I=id(203),J=id(204),GA=id(211),GB=id(212),GC=id(213);
  for(const actor of [G,H,I,J]) await q(admin,'INSERT INTO public.players(id) VALUES($1)',[actor]);
  await q(admin,"INSERT INTO public.clans(id,name,tag,leader_id) VALUES($1,'Gold','G',$2),($3,'Blue','B',$4),($5,'Copper','C',$6)",[GA,G,GB,H,GC,I]);
  for(const [clan,actor,role] of [[GA,G,'leader'],[GB,H,'leader'],[GC,I,'leader'],[GA,J,'member']])
    await q(admin,'INSERT INTO public.clan_members(clan_id,player_id,role) VALUES($1,$2,$3)',[clan,actor,role]);
  for(const role of ['authenticated','anon']) {
    for(const fn of ['open_contest(uuid,text,bigint)','bind_contest_war(uuid,bigint)','accept_contest(uuid)','start_contest_war(uuid)','settle_contest(uuid)','cancel_contest(uuid)'])
      assert.equal((await q(admin,"SELECT has_function_privilege($1,$2,'EXECUTE') AS ok",[role,'territory_clan_land_lab.'+fn]))[0].ok,false);
  }
  await admin.query('GRANT EXECUTE ON FUNCTION territory_clan_land_lab.open_contest(uuid,text,bigint),territory_clan_land_lab.accept_contest(uuid) TO authenticated');
  const open=async(c,op,region,rev=1)=>(await q(c,'SELECT territory_clan_land_lab.open_contest($1,$2,$3) AS value',[op,region,rev]))[0].value;
  async function reserve(c,actor,op,region,rev=1) {
    await beginActor(c,actor);
    const result=await settle(open(c,op,region,rev));
    await c.query(result.error?'ROLLBACK':'COMMIT');
    return result;
  }
  const bind=async(op,war)=>(await q(admin,'SELECT territory_clan_land_lab.bind_contest_war($1,$2) AS value',[op,war]))[0].value;
  const err=(outcome,code)=>assert.match(outcome.error?.message??'',new RegExp(code));
  const [oldWar]=await q(admin,`INSERT INTO public.clan_wars(war_key,clan_a,clan_b,started_at,ends_at)
    VALUES ('lab-old',$1,$2,clock_timestamp()-interval '2 hours',clock_timestamp()+interval '1 hour') RETURNING id`,[GA,GB]);
  assert.equal((await runActor(first,H,id(221),'lab_north')).value?.owner_clan_id,GB);
  await admin.query("UPDATE territory_clan_land_lab.receipts SET claim_day=claim_day-1");
  assert.equal((await runActor(first,H,id(222),'lab_pass')).value?.owner_clan_id,GB);
  err(await reserve(second,J,id(223),'lab_north'),'land_permission');
  err(await reserve(second,G,id(223),'lab_north',2),'land_stale_revision');
  err(await reserve(second,H,id(223),'lab_north'),'land_not_contestable');
  err(await reserve(second,G,id(223),'lab_north'),'land_protected');
  await admin.query("UPDATE territory_clan_land_lab.regions SET protected_until=clock_timestamp()-interval '1 second' WHERE owner_clan_id IS NOT NULL");
  // Pending lock conflict with competing clans, no overlap.
  await beginActor(first,G);
  assert.equal(await open(first,id(224),'lab_north'),id(224));
  assertRetry(await reserve(second,I,id(225),'lab_north'));
  await first.query('COMMIT');
  err(await reserve(second,I,id(225),'lab_north'),'land_contest_busy');
  const [original]=await q(admin,'SELECT * FROM territory_clan_land_lab.contests WHERE operation_id=$1',[id(224)]);
  assert.equal((await reserve(second,G,id(224),'lab_north')).value,id(224));
  assert.deepEqual((await q(admin,'SELECT * FROM territory_clan_land_lab.contests WHERE operation_id=$1',[id(224)]))[0],original);
  err(await reserve(second,G,id(224),'lab_pass'),'land_operation_conflict');
  await assert.rejects(bind(id(224),oldWar.id),/land_consent_required/);
  await assert.rejects(callRpc(second,G,'SELECT territory_clan_land_lab.accept_contest($1)',[id(224)]),/land_permission/);
  await assert.rejects(callRpc(second,I,'SELECT territory_clan_land_lab.accept_contest($1)',[id(224)]),/land_permission/);
  await callRpc(second,H,'SELECT territory_clan_land_lab.accept_contest($1)',[id(224)]);
  await assert.rejects(bind(id(224),oldWar.id),/land_war_mismatch/);
  // An expired pending reservation does not extend on retry and can be replaced.
  await q(admin,"UPDATE territory_clan_land_lab.contests SET opened_at=clock_timestamp()-interval '20 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE operation_id=$1",[id(224)]);
  await assert.rejects(bind(id(224),oldWar.id),/land_contest_expired/);
  assert.equal((await reserve(second,G,id(224),'lab_north')).value,id(224));
  assert.equal((await reserve(second,G,id(226),'lab_north')).value,id(226));
  assert.equal((await q(admin,'SELECT state FROM territory_clan_land_lab.contests WHERE operation_id=$1',[id(224)]))[0].state,'expired');
  assert.equal((await reserve(second,G,id(227),'lab_pass')).value,id(227));
  await callRpc(second,H,'SELECT territory_clan_land_lab.accept_contest($1)',[id(226)]);
  const accepted=await q(admin,'SELECT accepted_at FROM territory_clan_land_lab.contests WHERE operation_id=$1',[id(226)]);
  await callRpc(second,H,'SELECT territory_clan_land_lab.accept_contest($1)',[id(226)]);
  assert.deepEqual(await q(admin,'SELECT accepted_at FROM territory_clan_land_lab.contests WHERE operation_id=$1',[id(226)]),accepted);
  await callRpc(second,H,'SELECT territory_clan_land_lab.accept_contest($1)',[id(227)]);
  // A normal authenticated client cannot attach even a known valid war.
  await beginActor(second,G);
  await assert.rejects(q(second,'SELECT territory_clan_land_lab.bind_contest_war($1,$2)',[id(226),oldWar.id]),/permission denied/);
  await second.query('ROLLBACK');
  const createWar=async(a,b,score=0)=>(await q(admin,`INSERT INTO public.clan_wars(war_key,clan_a,clan_b,started_at,ends_at,score_a)
    VALUES ('lab-new',$1,$2,clock_timestamp(),clock_timestamp()+interval '24 hours',$3) RETURNING id`,[a,b,score]))[0].id;
  const wrong=await createWar(GA,GC);
  const scored=await createWar(GA,GB,1);
  const struck=await createWar(GA,GB);
  await q(admin,'INSERT INTO public.clan_war_strikes(war_id,clan_id,player_id,score) VALUES($1,$2,$3,10)',[struck,GA,G]);
  const war=await createWar(GB,GA);
  await assert.rejects(bind(id(226),wrong),/land_war_mismatch/);
  await assert.rejects(bind(id(226),scored),/land_war_mismatch/);
  await assert.rejects(bind(id(226),struck),/land_war_mismatch/);
  await assert.rejects(bind(id(226),oldWar.id),/land_war_mismatch/);
  const originalWars=await q(admin,'SELECT * FROM public.clan_wars ORDER BY id');
  const originalRegions=await q(admin,'SELECT * FROM territory_clan_land_lab.regions ORDER BY region_id');
  const originalReceipts=await q(admin,'SELECT * FROM territory_clan_land_lab.receipts ORDER BY actor_id,operation_id');
  const contestPlayers=await q(admin,'SELECT * FROM public.players ORDER BY id');
  const contestClans=await q(admin,'SELECT * FROM public.clans ORDER BY id');
  // Lock order: trusted callback fails fast when the real war is locked.
  await first.query('BEGIN');
  await q(first,'SELECT id FROM public.clan_wars WHERE id=$1 FOR UPDATE',[war]);
  await assert.rejects(bind(id(226),war),e=>e.code==='55P03');
  await first.query('ROLLBACK');
  // Revalidate old captain's permission after reservation.
  await q(admin,"UPDATE public.clan_members SET role='member' WHERE player_id=$1",[G]);
  await assert.rejects(bind(id(226),war),/land_permission/);
  await q(admin,"UPDATE public.clan_members SET role='leader' WHERE player_id=$1",[G]);
  // Rollback does not consume a valid war or change reservation.
  await admin.query('BEGIN');
  assert.equal(await bind(id(226),war),war);
  await admin.query('ROLLBACK');
  assert.equal((await q(admin,'SELECT state FROM territory_clan_land_lab.contests WHERE operation_id=$1',[id(226)]))[0].state,'pending');
  assert.equal(await bind(id(226),war),war);
  assert.equal(await bind(id(226),war),war);
  await assert.rejects(bind(id(226),wrong),/land_operation_conflict/);
  await assert.rejects(bind(id(227),war),/land_war_already_bound/);
  err(await reserve(second,I,id(228),'lab_north'),'land_contest_busy');
  assert.deepEqual(await q(admin,'SELECT * FROM public.clan_wars ORDER BY id'),originalWars);
  assert.deepEqual(await q(admin,'SELECT * FROM territory_clan_land_lab.regions ORDER BY region_id'),originalRegions);
  assert.deepEqual(await q(admin,'SELECT * FROM territory_clan_land_lab.receipts ORDER BY actor_id,operation_id'),originalReceipts);
  assert.deepEqual(await q(admin,'SELECT * FROM public.players ORDER BY id'),contestPlayers);
  assert.deepEqual(await q(admin,'SELECT * FROM public.clans ORDER BY id'),contestClans);
  console.log('PG17 PASS: contest reservation, shield, race, expiry, auth, exact one-war binding and rollback; no ownership/war changes');

  // Install just the exact existing war RPCs and the columns they require in
  // this disposable database. No edits to existing staged install or rules.
  for(const name of ['clan_xp_add','clan_war_strike','clan_war_resolve_if_done']) {
    const start=artifact.lastIndexOf('CREATE OR REPLACE FUNCTION public.'+name+'(');
    const end=artifact.indexOf('$function$;',start);
    assert.ok(start>=0 && end>start,'Missing staged RPC '+name);
    await admin.query(artifact.slice(start,end+'$function$;'.length));
  }
  await admin.query(`ALTER TABLE public.players ADD COLUMN attack int NOT NULL DEFAULT 10, ADD COLUMN level int NOT NULL DEFAULT 15;
    ALTER TABLE public.clan_wars ADD COLUMN clan_a_name text NOT NULL DEFAULT '', ADD COLUMN clan_b_name text NOT NULL DEFAULT '';
    REVOKE ALL ON FUNCTION public.clan_xp_add(uuid,int), public.clan_war_resolve_if_done(), public.clan_war_strike(uuid) FROM PUBLIC,anon,authenticated;
    GRANT EXECUTE ON FUNCTION public.clan_war_strike(uuid) TO authenticated;`);
  const startWar=async op=>(await q(admin,'SELECT territory_clan_land_lab.start_contest_war($1) AS value',[op]))[0].value;
  const finish=async op=>(await q(admin,'SELECT territory_clan_land_lab.settle_contest($1) AS value',[op]))[0].value;
  const cancel=async op=>(await q(admin,'SELECT territory_clan_land_lab.cancel_contest($1) AS value',[op]))[0].value;
  const snapshotCore=async()=>({
    players:await q(admin,'SELECT * FROM public.players ORDER BY id'),
    clans:await q(admin,'SELECT * FROM public.clans ORDER BY id'),
    wars:await q(admin,'SELECT * FROM public.clan_wars ORDER BY id'),
    strikes:await q(admin,'SELECT * FROM public.clan_war_strikes ORDER BY id'),
    receipts:await q(admin,'SELECT * FROM territory_clan_land_lab.receipts ORDER BY actor_id,operation_id'),
  });
  // Exact resolver sees fixture-ended war, with original server-generated strikes.
  // The test advances BOTH recorded deadlines together, not the live clock.
  async function expireWar(warId,op) {
    await delay(20);
    const [row]=await q(admin,"UPDATE public.clan_wars SET ends_at=clock_timestamp()-interval '1 millisecond' WHERE id=$1 RETURNING ends_at",[warId]);
    await q(admin,'UPDATE territory_clan_land_lab.contests SET war_ends_at=(SELECT ends_at FROM public.clan_wars WHERE id=$1) WHERE operation_id=$2',[warId,op]);
    assert.ok(row.ends_at);
    await admin.query('SELECT public.clan_war_resolve_if_done()');
  }
  // Cancelled/expired callback idempotency; active wars cannot be cancelled.
  const cancelled=await cancel(id(224));
  assert.equal(cancelled.outcome,'cancelled');
  assert.deepEqual(await cancel(id(224)),cancelled);
  await assert.rejects(cancel(id(226)),/land_war_not_cancelled/);
  await assert.rejects(finish(id(226)),/land_war_unresolved/);
  await assert.rejects(startWar(id(227)),/land_match_busy/);
  await beginActor(second,G);
  for(const fn of ['start_contest_war','settle_contest','cancel_contest']) {
    await assert.rejects(q(second,'SELECT territory_clan_land_lab.'+fn+'($1)',[id(226)]),/permission denied|current transaction is aborted/);
  }
  await second.query('ROLLBACK');
  // Remove conflicting fixture-only wars so the exact strike function sees
  // the one bound active war. No lab callback writes these legacy records.
  await q(admin,"UPDATE public.clan_wars SET status='cancelled' WHERE id<>$1 AND status='active'",[war]);
  await delay(20);
  await callRpc(second,G,'SELECT public.clan_war_strike($1)',[GA]);
  await expireWar(war,id(226));
  const [{winner}]=await q(admin,'SELECT winner FROM public.clan_wars WHERE id=$1',[war]);
  assert.equal(winner,GA);
  // A forged aggregate or mismatching winner is rejected even by the trusted callback.
  await q(admin,'UPDATE public.clan_wars SET score_a=score_a+1 WHERE id=$1',[war]);
  await assert.rejects(finish(id(226)),/land_war_score_mismatch/);
  await q(admin,'UPDATE public.clan_wars SET score_a=score_a-1 WHERE id=$1',[war]);
  const coreBefore=await snapshotCore();
  await admin.query('BEGIN');
  assert.equal((await finish(id(226))).outcome,'captured');
  await admin.query('ROLLBACK');
  assert.equal((await q(admin,"SELECT owner_clan_id FROM territory_clan_land_lab.regions WHERE region_id='lab_north'"))[0].owner_clan_id,GB);
  // Concurrent settlement callback cannot double-transfer.
  await first.query('BEGIN');
  const captureReceipt=(await q(first,'SELECT territory_clan_land_lab.settle_contest($1) AS value',[id(226)]))[0].value;
  await assert.rejects(finish(id(226)),e=>e.code==='55P03');
  await first.query('COMMIT');
  assert.equal(captureReceipt.outcome,'captured');
  assert.equal(captureReceipt.owner_clan_id,GA);
  assert.equal(captureReceipt.revision,2);
  assert.deepEqual(await finish(id(226)),captureReceipt);
  assert.deepEqual(await snapshotCore(),coreBefore,'settlement cannot award legacy XP/rating/currency twice');
  const north=(await view(second,G)).find(row=>row.region_id==='lab_north');
  assert.equal(north.status,'own');
  assert.equal(north.protection,'active');
  assert.equal(north.revision,2);

  // Real dedicated start callback shares the normal match lock and persists
  // names/time; no duplicate war on replay or failed bind.
  await q(admin,"INSERT INTO public.clan_war_signups(war_key,clan_id,rating) VALUES ('lab-test',$1,1000)",[GA]);
  await assert.rejects(startWar(id(227)),/land_match_busy/);
  await q(admin,'DELETE FROM public.clan_war_signups WHERE clan_id=$1',[GA]);
  const warsBeforeStart=await q(admin,'SELECT * FROM public.clan_wars ORDER BY id');
  await q(admin,"UPDATE public.clan_members SET role='member' WHERE player_id=$1",[H]);
  await assert.rejects(startWar(id(227)),/land_permission/);
  assert.deepEqual(await q(admin,'SELECT * FROM public.clan_wars ORDER BY id'),warsBeforeStart);
  await q(admin,"UPDATE public.clan_members SET role='leader' WHERE player_id=$1",[H]);
  await first.query('BEGIN');
  await first.query('SELECT pg_advisory_xact_lock(174901,2)');
  await assert.rejects(startWar(id(227)),e=>e.code==='55P03');
  await first.query('ROLLBACK');
  const defendedWar=await startWar(id(227));
  assert.equal(await startWar(id(227)),defendedWar);
  const [created]=await q(admin,'SELECT clan_a_name,clan_b_name,status FROM public.clan_wars WHERE id=$1',[defendedWar]);
  assert.deepEqual(created,{clan_a_name:'Gold',clan_b_name:'Blue',status:'active'});
  await delay(20);
  await callRpc(second,H,'SELECT public.clan_war_strike($1)',[GB]);
  await expireWar(defendedWar,id(227));
  const defendedBefore=await snapshotCore();
  const defended=await finish(id(227));
  assert.equal(defended.outcome,'defended');
  assert.equal(defended.owner_clan_id,GB);
  assert.equal(defended.revision,1);
  assert.deepEqual(await snapshotCore(),defendedBefore);
  // A draw and cancellation release reservation without altering territory.
  assert.equal((await reserve(second,G,id(230),'lab_pass')).value,id(230));
  await callRpc(second,H,'SELECT territory_clan_land_lab.accept_contest($1)',[id(230)]);
  const drawWar=await startWar(id(230));
  await expireWar(drawWar,id(230));
  const draw=await finish(id(230));
  assert.equal(draw.outcome,'draw');
  assert.equal(draw.owner_clan_id,GB);
  assert.equal(draw.revision,1);
  assert.equal((await reserve(second,G,id(231),'lab_pass')).value,id(231));
  await callRpc(second,H,'SELECT territory_clan_land_lab.accept_contest($1)',[id(231)]);
  const cancelWar=await startWar(id(231));
  await q(admin,"UPDATE public.clan_wars SET status='cancelled' WHERE id=$1",[cancelWar]);
  const cancelReceipt=await cancel(id(231));
  assert.equal(cancelReceipt.outcome,'cancelled');
  assert.deepEqual(await finish(id(231)),cancelReceipt);
  const [{owner_clan_id,revision}]=await q(admin,"SELECT owner_clan_id,revision::int AS revision FROM territory_clan_land_lab.regions WHERE region_id='lab_pass'");
  assert.deepEqual({owner_clan_id,revision},{owner_clan_id:GB,revision:1});
  assert.equal((await reserve(second,G,id(232),'lab_pass')).value,id(232));
  await callRpc(second,H,'SELECT territory_clan_land_lab.accept_contest($1)',[id(232)]);
  const staleWar=await startWar(id(232));
  await delay(20);
  await callRpc(second,G,'SELECT public.clan_war_strike($1)',[GA]);
  await expireWar(staleWar,id(232));
  // Simulated revision change by another server operation: stale win must not transfer.
  await q(admin,"UPDATE territory_clan_land_lab.regions SET revision=revision+1 WHERE region_id='lab_pass'");
  const stale=await finish(id(232));
  assert.equal(stale.outcome,'stale');
  assert.equal(stale.owner_clan_id,GB);
  assert.equal(stale.revision,2);
  assert.equal((await q(admin,"SELECT has_function_privilege('authenticated','territory_clan_land_lab.contest_snapshot()','EXECUTE') AS ok"))[0].ok,false);
  await admin.query('GRANT EXECUTE ON FUNCTION territory_clan_land_lab.contest_snapshot() TO authenticated');
  async function history(c,actor) {
    await beginActor(c,actor);
    try { const result=(await q(c,'SELECT territory_clan_land_lab.contest_snapshot() AS value'))[0].value; await c.query('COMMIT'); return result; }
    catch(e) { await c.query('ROLLBACK'); throw e; }
  }
  const historyG=await history(second,G),historyH=await history(second,H);
  assert.equal(historyG.find(row=>row.id===id(226)).outcome,'captured');
  assert.equal(historyH.find(row=>row.id===id(226)).side,'defender');
  assert.equal(historyG.find(row=>row.id===id(231)).state,'cancelled');
  assert.deepEqual(await history(second,I),[]);
  await assert.rejects(history(second,W),/land_permission/);
  assert.ok(historyG.every(row=>!('actor_id' in row) && !('owner_clan_id' in row)));
  assert.equal((await reserve(second,G,id(233),'lab_pass',2)).value,id(233));
  await callRpc(second,H,'SELECT territory_clan_land_lab.accept_contest($1)',[id(233)]);
  const orphanWar=await startWar(id(233));
  await delay(20);
  await callRpc(second,G,'SELECT public.clan_war_strike($1)',[GA]);
  await expireWar(orphanWar,id(233));
  // Simulated existing clan deletion after legacy resolution.
  await q(admin,'DELETE FROM public.clans WHERE id=$1',[GB]);
  const orphanReceipt=await finish(id(233));
  assert.equal(orphanReceipt.outcome,'orphan');
  assert.equal(orphanReceipt.owner_clan_id,GB);
  assert.equal(orphanReceipt.revision,2);
  assert.equal((await view(second,G)).find(row=>row.region_id==='lab_pass').status,'unavailable');
  assert.deepEqual(await finish(id(233)),orphanReceipt);
  console.log('PG17 PASS: full opt-in territory war, actual server strikes/resolver, transfer, draw, defense, cancellation, concurrent replay and no double rewards');

  // Expansion is installed AFTER all base war tests: additive and isolated.
  await admin.query(read('supabase/staged/territory_clan_expansion_lab.sql'));
  const sigs=['expansion_captain()','request_alliance(uuid,uuid)','respond_alliance(uuid,boolean)','end_alliance(uuid)',
    'begin_fortification(uuid,text,bigint)','complete_fortification(uuid)','expansion_snapshot(int)'];
  for(const sig of sigs) for(const role of ['authenticated','anon'])
    assert.equal((await q(admin,"SELECT has_function_privilege($1,$2,'EXECUTE') AS ok",[role,'territory_clan_land_lab.'+sig]))[0].ok,false);
  await admin.query(`GRANT EXECUTE ON FUNCTION territory_clan_land_lab.request_alliance(uuid,uuid),
    territory_clan_land_lab.respond_alliance(uuid,boolean),territory_clan_land_lab.end_alliance(uuid),
    territory_clan_land_lab.begin_fortification(uuid,text,bigint),territory_clan_land_lab.complete_fortification(uuid),
    territory_clan_land_lab.expansion_snapshot(int) TO authenticated`);
  for(const table of ['alliances','fortification_builds','season_ledger','season_scored_pairs'])
    assert.equal((await q(admin,"SELECT has_table_privilege('authenticated',$1,'INSERT') AS ok",['territory_clan_land_lab.'+table]))[0].ok,false);
  await clearLab();
  const K=id(301),L=id(302),M=id(303),N=id(304),O=id(305),CK=id(311),CL=id(312),CM=id(313),CN=id(314);
  for(const actor of [K,L,M,N,O]) await q(admin,'INSERT INTO public.players(id) VALUES($1)',[actor]);
  for(const [clan,actor,name,tag] of [[CK,K,'Iron','IRON'],[CL,L,'Oak','OAK'],[CM,M,'Falcon','FALC'],[CN,N,'Stone','STONE']]) {
    await q(admin,'INSERT INTO public.clans(id,name,tag,leader_id) VALUES($1,$2,$3,$4)',[clan,name,tag,actor]);
    await q(admin,"INSERT INTO public.clan_members(clan_id,player_id,role) VALUES($1,$2,'leader')",[clan,actor]);
  }
  await q(admin,"INSERT INTO public.clan_members(clan_id,player_id,role) VALUES($1,$2,'member')",[CK,O]);
  async function expCall(c,actor,fn,args=[]) {
    await beginActor(c,actor);
    const result=await settle(q(c,'SELECT territory_clan_land_lab.'+fn+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') AS value',args).then(rows=>rows[0].value));
    await c.query(result.error?'ROLLBACK':'COMMIT');
    return result;
  }
  const req=(actor,op,target)=>expCall(second,actor,'request_alliance',[op,target]);
  const response=(actor,op,yes)=>expCall(second,actor,'respond_alliance',[op,yes]);
  const end=(actor,op)=>expCall(second,actor,'end_alliance',[op]);
  const beginFort=(actor,op,region,rev=1)=>expCall(second,actor,'begin_fortification',[op,region,rev]);
  const completeFort=(actor,op)=>expCall(second,actor,'complete_fortification',[op]);
  const expSnapshot=async(actor,season=998)=>(await expCall(second,actor,'expansion_snapshot',[season])).value;
  assert.equal((await expSnapshot(K)).goals,null);
  assert.deepEqual((await expSnapshot(K)).titles,{first_capture:false,first_defense:false,fortress:false,season_veteran:false});
  const stablePlayers=await q(admin,'SELECT * FROM public.players ORDER BY id');
  const stableClans=await q(admin,'SELECT * FROM public.clans ORDER BY id');
  assert.equal((await runActor(first,K,id(321),'lab_north')).value?.owner_clan_id,CK);
  assert.equal((await runActor(first,L,id(322),'lab_pass')).value?.owner_clan_id,CL);
  assert.equal((await runActor(first,M,id(323),'lab_watch')).value?.owner_clan_id,CM);
  await admin.query("UPDATE territory_clan_land_lab.regions SET protected_until=clock_timestamp()-interval '1 second'");
  err(await req(O,id(324),CL),'land_permission');
  err(await req(K,id(324),CK),'land_bad_request');
  await beginActor(first,K);
  assert.equal((await q(first,'SELECT territory_clan_land_lab.request_alliance($1,$2) AS value',[id(324),CL]))[0].value,id(324));
  assertRetry(await req(L,id(325),CK));
  await first.query('COMMIT');
  assert.equal((await req(K,id(324),CL)).value,id(324));
  err(await req(L,id(325),CK),'land_alliance_busy');
  err(await response(K,id(324),true),'land_permission');
  err(await response(M,id(324),true),'land_permission');
  await first.query('BEGIN');
  await first.query('SELECT pg_advisory_xact_lock(174901,2)');
  assertRetry(await response(L,id(324),true));
  await first.query('ROLLBACK');
  assert.equal((await response(L,id(324),true)).value,'active');
  const allianceBefore=await q(admin,'SELECT * FROM territory_clan_land_lab.alliances WHERE operation_id=$1',[id(324)]);
  assert.equal((await response(L,id(324),true)).value,'active');
  assert.deepEqual(await q(admin,'SELECT * FROM territory_clan_land_lab.alliances WHERE operation_id=$1',[id(324)]),allianceBefore);
  err(await reserve(second,K,id(326),'lab_pass'),'land_allied');
  assert.equal((await req(K,id(327),CM)).value,id(327));
  assert.equal((await response(M,id(327),true)).value,'active');
  assert.equal((await req(K,id(328),CN)).value,id(328));
  err(await response(N,id(328),true),'land_alliance_limit');
  assert.equal((await end(K,id(327))).value,'ended');
  assert.equal((await response(N,id(328),true)).value,'active');
  assert.equal((await end(L,id(324))).value,'ended');
  assert.equal((await end(L,id(324))).value,'ended');
  // Ally acceptance may not overlap a pending territorial contest.
  assert.equal((await req(K,id(329),CL)).value,id(329));
  assert.equal((await reserve(second,K,id(330),'lab_pass')).value,id(330));
  err(await response(L,id(329),true),'land_alliance_conflict');
  assert.equal((await response(L,id(329),false)).value,'rejected');
  await q(admin,"UPDATE territory_clan_land_lab.contests SET opened_at=clock_timestamp()-interval '20 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE operation_id=$1",[id(330)]);
  assert.equal((await cancel(id(330))).outcome,'cancelled');
  const allied=(await expSnapshot(K)).alliances;
  assert.ok(allied.some(x=>x.state==='active'&&x.name==='Stone'));
  assert.ok((await expSnapshot(M)).alliances.every(x=>x.state!=='active'));
  assert.ok(allied.every(x=>!('actor_id' in x)));
  assert.deepEqual(await q(admin,'SELECT * FROM public.clans ORDER BY id'),stableClans);

  // Forts attach to ownership revision, no treasury or permanent shield stacking.
  err(await beginFort(O,id(331),'lab_north'),'land_permission');
  err(await beginFort(K,id(331),'lab_pass'),'land_stale_revision');
  await beginActor(first,K);
  assert.equal((await q(first,'SELECT territory_clan_land_lab.begin_fortification($1,$2,$3) AS value',[id(331),'lab_north',1]))[0].value,id(331));
  assertRetry(await beginFort(K,id(332),'lab_north'));
  await first.query('COMMIT');
  assert.equal((await beginFort(K,id(331),'lab_north')).value,id(331));
  err(await beginFort(K,id(332),'lab_north'),'land_fort_busy');
  err(await completeFort(K,id(331)),'land_fort_not_ready');
  err(await completeFort(L,id(331)),'land_permission');
  async function ready(op) {
    await q(admin,"UPDATE territory_clan_land_lab.fortification_builds SET started_at=clock_timestamp()-interval '13 hours',ready_at=clock_timestamp()-interval '1 minute' WHERE operation_id=$1",[op]);
  }
  await ready(id(331));
  const beforeClock=Number((await q(admin,'SELECT (extract(epoch FROM clock_timestamp())*1000)::bigint AS ms'))[0].ms);
  assert.equal((await completeFort(K,id(331))).value,1);
  const [shieldOne]=await q(admin,"SELECT (extract(epoch FROM protected_until)*1000)::bigint AS ms FROM territory_clan_land_lab.regions WHERE region_id='lab_north'");
  assert.ok(Number(shieldOne.ms)>=beforeClock+6*3600000-1);
  assert.equal((await completeFort(K,id(331))).value,1);
  assert.deepEqual((await q(admin,"SELECT (extract(epoch FROM protected_until)*1000)::bigint AS ms FROM territory_clan_land_lab.regions WHERE region_id='lab_north'"))[0],shieldOne);
  for(const [op,lvl] of [[id(332),2],[id(333),3]]) {
    assert.equal((await beginFort(K,op,'lab_north')).value,op);
    await ready(op);
    assert.equal((await completeFort(K,op)).value,lvl);
  }
  err(await beginFort(K,id(334),'lab_north'),'land_fort_max');
  assert.equal((await expSnapshot(K)).fortifications.find(x=>x.region_id==='lab_north').level,3);
  assert.equal((await expSnapshot(K)).titles.fortress,true);
  assert.equal((await expSnapshot(L)).titles.fortress,false);
  assert.equal((await beginFort(L,id(335),'lab_pass')).value,id(335));
  await ready(id(335));
  assert.equal((await reserve(second,K,id(336),'lab_pass')).value,id(336));
  err(await completeFort(L,id(335)),'land_contest_busy');
  await q(admin,"UPDATE territory_clan_land_lab.contests SET opened_at=clock_timestamp()-interval '20 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE operation_id=$1",[id(336)]);
  await cancel(id(336));
  assert.equal((await completeFort(L,id(335))).value,1);
  assert.deepEqual(await q(admin,'SELECT * FROM public.clans ORDER BY id'),stableClans);
  assert.deepEqual(await q(admin,'SELECT * FROM public.players ORDER BY id'),stablePlayers);

  // Existing calendar, real existing strike/resolver, additive score receipt.
  await q(admin,"INSERT INTO public.clan_seasons(id,started_at,ends_at) VALUES (998,clock_timestamp()-interval '1 day',clock_timestamp()+interval '1 day')");
  await admin.query("UPDATE territory_clan_land_lab.regions SET protected_until=clock_timestamp()-interval '1 second' WHERE region_id='lab_pass'");
  assert.equal((await reserve(second,K,id(337),'lab_pass')).value,id(337));
  await callRpc(second,L,'SELECT territory_clan_land_lab.accept_contest($1)',[id(337)]);
  assert.deepEqual((await expSnapshot(K)).goals,{points:0,rivals:0,captures:0,defenses:0});
  const seasonWar=await startWar(id(337));
  await delay(20);
  await callRpc(second,K,'SELECT public.clan_war_strike($1)',[CK]);
  await callRpc(second,K,'SELECT public.clan_war_strike($1)',[CK]);
  await callRpc(second,L,'SELECT public.clan_war_strike($1)',[CL]);
  await expireWar(seasonWar,id(337));
  const legacyBeforeSeason=await snapshotCore();
  // Rollover lock makes settlement retry; no partial ownership or points.
  await first.query('BEGIN');
  await first.query('SELECT pg_advisory_xact_lock(174901,1)');
  await assert.rejects(finish(id(337)),e=>e.code==='55P03');
  await first.query('ROLLBACK');
  assert.equal((await q(admin,"SELECT owner_clan_id FROM territory_clan_land_lab.regions WHERE region_id='lab_pass'"))[0].owner_clan_id,CL);
  assert.equal((await q(admin,'SELECT count(*)::int AS n FROM territory_clan_land_lab.season_ledger'))[0].n,0);
  const scoredResult=await finish(id(337));
  assert.equal(scoredResult.outcome,'captured');
  assert.deepEqual(await finish(id(337)),scoredResult);
  assert.deepEqual(await snapshotCore(),legacyBeforeSeason);
  assert.deepEqual((await expSnapshot(K)).goals,{points:3,rivals:1,captures:1,defenses:0});
  assert.equal((await expSnapshot(K)).titles.first_capture,true);
  assert.equal((await expSnapshot(L)).titles.first_capture,false);
  const newFort=(await expSnapshot(K)).fortifications.find(x=>x.region_id==='lab_pass');
  assert.deepEqual(newFort,{region_id:'lab_pass',revision:2,level:0,build_until_ms:null});
  err(await beginFort(L,id(338),'lab_pass'),'land_stale_revision');
  // Empty draw gives no points. Then a real two-sided draw credits both.
  await admin.query("UPDATE territory_clan_land_lab.regions SET protected_until=clock_timestamp()-interval '1 second' WHERE region_id='lab_watch'");
  assert.equal((await reserve(second,K,id(339),'lab_watch')).value,id(339));
  await callRpc(second,M,'SELECT territory_clan_land_lab.accept_contest($1)',[id(339)]);
  const emptySeasonWar=await startWar(id(339));
  await expireWar(emptySeasonWar,id(339));
  assert.equal((await finish(id(339))).outcome,'draw');
  assert.deepEqual((await expSnapshot(K)).standings,[{name:'Iron',tag:'IRON',points:3,captures:1,defenses:0,draws:0}]);
  assert.equal((await q(admin,'SELECT count(*)::int AS n FROM territory_clan_land_lab.season_scored_pairs'))[0].n,1);
  assert.deepEqual((await expSnapshot(K)).goals,{points:3,rivals:1,captures:1,defenses:0});
  assert.equal((await reserve(second,K,id(342),'lab_watch')).value,id(342));
  await callRpc(second,M,'SELECT territory_clan_land_lab.accept_contest($1)',[id(342)]);
  const drawSeasonWar=await startWar(id(342));
  await delay(20);
  await callRpc(second,K,'SELECT public.clan_war_strike($1)',[CK]);
  await callRpc(second,M,'SELECT public.clan_war_strike($1)',[CM]);
  // Fixture normalizes the random strike to a deterministic tie; resolver
  // and settlement still verify the actual persisted server rows.
  await q(admin,'UPDATE public.clan_war_strikes SET score=(SELECT score_a FROM public.clan_wars WHERE id=$1) WHERE war_id=$1 AND clan_id=$2',[drawSeasonWar,CM]);
  await q(admin,'UPDATE public.clan_wars SET score_b=score_a WHERE id=$1',[drawSeasonWar]);
  await expireWar(drawSeasonWar,id(342));
  assert.equal((await finish(id(342))).outcome,'draw');
  // Repeat pair on the same UTC day settles normally but cannot score again.
  assert.equal((await reserve(second,K,id(340),'lab_watch')).value,id(340));
  await callRpc(second,M,'SELECT territory_clan_land_lab.accept_contest($1)',[id(340)]);
  const defenseSeasonWar=await startWar(id(340));
  await delay(20);
  await callRpc(second,M,'SELECT public.clan_war_strike($1)',[CM]);
  await callRpc(second,M,'SELECT public.clan_war_strike($1)',[CM]);
  await callRpc(second,K,'SELECT public.clan_war_strike($1)',[CK]);
  await expireWar(defenseSeasonWar,id(340));
  assert.equal((await finish(id(340))).outcome,'defended');
  assert.deepEqual((await expSnapshot(K)).standings,[{name:'Iron',tag:'IRON',points:4,captures:1,defenses:0,draws:1},{name:'Falcon',tag:'FALC',points:1,captures:0,defenses:0,draws:1}]);
  assert.equal((await q(admin,'SELECT count(*)::int AS n FROM territory_clan_land_lab.season_scored_pairs'))[0].n,2);
  // Simulate passage of a UTC day only in the disposable scoring fixture.
  await q(admin,'UPDATE territory_clan_land_lab.season_scored_pairs SET score_day=score_day-1 WHERE operation_id=$1',[id(342)]);
  assert.equal((await reserve(second,K,id(343),'lab_watch')).value,id(343));
  await callRpc(second,M,'SELECT territory_clan_land_lab.accept_contest($1)',[id(343)]);
  const nextDefenseWar=await startWar(id(343));
  await delay(20);
  await callRpc(second,M,'SELECT public.clan_war_strike($1)',[CM]);
  await callRpc(second,M,'SELECT public.clan_war_strike($1)',[CM]);
  await callRpc(second,K,'SELECT public.clan_war_strike($1)',[CK]);
  await expireWar(nextDefenseWar,id(343));
  assert.equal((await finish(id(343))).outcome,'defended');
  const standings=(await expSnapshot(K)).standings;
  const ownGoals={points:4,rivals:2,captures:1,defenses:0};
  assert.deepEqual((await expSnapshot(K)).goals,ownGoals);
  assert.deepEqual((await expSnapshot(O)).goals,ownGoals,'Regular member sees clan goals');
  assert.deepEqual((await expSnapshot(M)).goals,{points:3,rivals:1,captures:0,defenses:1});
  assert.deepEqual((await expSnapshot(M)).titles,{first_capture:false,first_defense:true,fortress:false,season_veteran:false});
  assert.equal((await expSnapshot(K)).titles.season_veteran,false);
  assert.equal((await expSnapshot(K,999)).goals,null);
  assert.deepEqual(standings,[{name:'Iron',tag:'IRON',points:4,captures:1,defenses:0,draws:1},{name:'Falcon',tag:'FALC',points:3,captures:0,defenses:1,draws:1}]);
  assert.deepEqual((await expSnapshot(K,999)).standings,[]);
  // Archived calendar remains read-only and is never reset by this feature.
  await admin.query('UPDATE public.clan_seasons SET archived=true WHERE id=998');
  assert.equal((await expSnapshot(K)).season.archived,true);
  assert.deepEqual((await expSnapshot(K)).standings,standings);
  const hall=(await expSnapshot(K)).hall_of_fame;
  assert.deepEqual(hall,[{season_id:998,rank:1,name:'Iron',tag:'IRON',points:4},{season_id:998,rank:2,name:'Falcon',tag:'FALC',points:3}]);
  assert.equal((await reserve(second,K,id(341),'lab_watch')).value,id(341));
  await callRpc(second,M,'SELECT territory_clan_land_lab.accept_contest($1)',[id(341)]);
  const noSeasonWar=await startWar(id(341));
  await delay(20);
  await callRpc(second,M,'SELECT public.clan_war_strike($1)',[CM]);
  await callRpc(second,M,'SELECT public.clan_war_strike($1)',[CM]);
  await callRpc(second,K,'SELECT public.clan_war_strike($1)',[CK]);
  await expireWar(noSeasonWar,id(341));
  assert.equal((await finish(id(341))).outcome,'defended');
  assert.deepEqual((await expSnapshot(K)).standings,standings);
  assert.deepEqual(await q(admin,'SELECT * FROM public.players ORDER BY id'),stablePlayers);
  await q(admin,"UPDATE public.clans SET name='Iron renamed' WHERE id=$1",[CK]);
  assert.deepEqual((await expSnapshot(K)).hall_of_fame,hall);
  assert.deepEqual((await expSnapshot(K)).goals,ownGoals);
  assert.equal((await expSnapshot(K)).titles.fortress,true);
  // A dissolved ally no longer uses an active alliance slot; history remains.
  await q(admin,'DELETE FROM public.clans WHERE id=$1',[CN]);
  assert.ok((await expSnapshot(K)).alliances.some(a=>a.state==='unavailable'&&a.name===null));
  assert.equal((await req(K,id(344),CL)).value,id(344));
  assert.equal((await response(L,id(344),true)).value,'active');
  assert.equal((await req(K,id(345),CM)).value,id(345));
  assert.equal((await response(M,id(345),true)).value,'active');
  // Lab-only legacy matcher patch: exact original function plus one predicate.
  const matcherPatch=read('supabase/staged/territory_clan_allied_matchmaking_lab.sql');
  const originalStart=artifact.lastIndexOf('CREATE OR REPLACE FUNCTION public.clan_war_signup(');
  const originalEnd=artifact.indexOf('$function$;',originalStart)+'$function$;'.length;
  const originalMatch=artifact.slice(originalStart,originalEnd);
  const expectedPredicate="AND NOT EXISTS (SELECT 1 FROM territory_clan_land_lab.alliances a WHERE a.state='active'\n  AND a.clan_low=least(s.clan_id,p_clan) AND a.clan_high=greatest(s.clan_id,p_clan))";
  const patchStart=matcherPatch.indexOf('CREATE OR REPLACE FUNCTION public.clan_war_signup(');
  const patchEnd=matcherPatch.indexOf('$function$;',patchStart)+'$function$;'.length;
  assert.equal(matcherPatch.slice(patchStart,patchEnd).replace('\n'+expectedPredicate,''),originalMatch,'No unrelated changes to legacy matcher');
  await admin.query(matcherPatch);
  assert.equal((await q(admin,"SELECT has_function_privilege('authenticated','public.clan_war_signup(uuid)','EXECUTE') AS ok"))[0].ok,false);
  await admin.query('GRANT EXECUTE ON FUNCTION public.clan_war_signup(uuid) TO authenticated');
  const P=id(306),CP=id(315);
  await q(admin,'INSERT INTO public.players(id) VALUES($1)',[P]);
  await q(admin,"INSERT INTO public.clans(id,name,tag,leader_id) VALUES($1,'Cedar','CEDAR',$2)",[CP,P]);
  await q(admin,"INSERT INTO public.clan_members(clan_id,player_id,role) VALUES($1,$2,'leader')",[CP,P]);
  await callRpc(second,K,'SELECT public.clan_war_signup($1)',[CK]);
  await callRpc(second,L,'SELECT public.clan_war_signup($1)',[CL]);
  assert.equal((await q(admin,"SELECT count(*)::int AS n FROM public.clan_wars WHERE status='active' AND clan_a IN($1,$2) AND clan_b IN($1,$2)",[CK,CL]))[0].n,0);
  assert.equal((await q(admin,'SELECT count(*)::int AS n FROM public.clan_war_signups WHERE clan_id IN($1,$2)',[CK,CL]))[0].n,2);
  await callRpc(second,P,'SELECT public.clan_war_signup($1)',[CP]);
  const active=(await q(admin,"SELECT clan_a,clan_b FROM public.clan_wars WHERE status='active' AND (clan_a=$1 OR clan_b=$1)",[CP]));
  assert.equal(active.length,1);
  assert.ok([CK,CL].includes(active[0].clan_a===CP?active[0].clan_b:active[0].clan_a));
  console.log('PG17 PASS: allied matchmaking preserves normal match for non-allied clans');
  console.log('PG17 PASS: collective goals and historical achievements derive only from authoritative clan evidence');
  console.log('PG17 PASS: fair scoring (both sides, one pair/day), archived hall, allied lock/lifecycle, and existing war/fort regressions');

  // Combined review only: install the second staged product on the same disposable
  // database AFTER actual territory lifecycle fixtures. No production grants.
  await admin.query(`CREATE ROLE service_role; CREATE SCHEMA territory_private;
    GRANT USAGE ON SCHEMA territory_private TO authenticated,service_role;
    ALTER TABLE public.players ADD COLUMN telegram_id bigint, ADD COLUMN last_seen_at timestamptz DEFAULT now();`);
  await q(admin,'UPDATE public.players SET telegram_id=9001 WHERE id=$1',[K]);
  const stoneSource=read('supabase/staged/territory_dark_stones_20261030.sql');
  await admin.query(stoneSource.slice(0,stoneSource.indexOf('-- The player')));
  for(const file of ['territory_stars_v1.sql','territory_clan_style_lab.sql','territory_clan_style_stars_bridge_lab.sql'])
    await admin.query(read('supabase/staged/'+file));
  assert.equal((await q(admin,"SELECT has_function_privilege('authenticated','public.territory_clan_style_order_v1(text,uuid,uuid)','EXECUTE') AS ok"))[0].ok,false);
  assert.equal((await q(admin,"SELECT has_function_privilege('service_role','public.territory_stars_dispatch_payment_v2(text,uuid,bigint,text,int,text)','EXECUTE') AS ok"))[0].ok,false);
  await admin.query(`GRANT USAGE ON SCHEMA territory_clan_style_lab TO authenticated;
    GRANT EXECUTE ON FUNCTION territory_clan_style_lab.select_style(uuid,text,text,bigint) TO authenticated;
    GRANT EXECUTE ON FUNCTION public.territory_clan_style_order_v1(text,uuid,uuid),public.territory_clan_style_snapshot_v1() TO authenticated;
    GRANT EXECUTE ON FUNCTION public.territory_clan_style_precheckout_v1(uuid,bigint,text,int,text),
      public.territory_stars_dispatch_payment_v2(text,uuid,bigint,text,int,text),
      public.territory_stars_dispatch_refund_v2(text,bigint,text,int,text) TO service_role;
    UPDATE territory_clan_style_lab.settings SET sales_enabled=true;`);
  async function combinedRpc(role,actor,sql,args=[]){
    if(role==='authenticated')await beginActor(second,actor);
    else {await second.query('BEGIN');await second.query('SET LOCAL ROLE service_role');}
    try{const rows=await q(second,sql,args);await second.query('COMMIT');return rows[0].value;}
    catch(e){await second.query('ROLLBACK');throw e;}
  }
  const frozenRows=async(schema,tables)=>Object.fromEntries(await Promise.all(tables.map(async t=>[t,await q(admin,'SELECT to_jsonb(r) AS row FROM '+schema+'.'+t+' r ORDER BY to_jsonb(r)::text')])));
  const landRows=()=>frozenRows('territory_clan_land_lab',['regions','receipts','contests','alliances','fortification_builds','season_ledger','season_scored_pairs']);
  const styleRows=()=>frozenRows('territory_clan_style_lab',['orders','appearance','selection_receipts','payment_review']);
  const territoryBefore=await landRows(),coreCombinedBefore=await snapshotCore();
  const stonesBefore=await q(admin,'SELECT * FROM territory_private.dark_stones_v1');
  const buyerOrder=await combinedRpc('authenticated',K,'SELECT public.territory_clan_style_order_v1($1,$2,$3) AS value',['banner_sun',id(401),CK]);
  assert.equal(buyerOrder.amount,100);
  assert.equal(await combinedRpc('service_role',null,'SELECT public.territory_clan_style_precheckout_v1($1,$2,$3,$4,$5) AS value',[buyerOrder.orderId,9001,'XTR',100,'combined-checkout']),true);
  assert.deepEqual(await combinedRpc('service_role',null,'SELECT public.territory_stars_dispatch_payment_v2($1,$2,$3,$4,$5,$6) AS value',['clan_style',buyerOrder.orderId,9001,'XTR',100,'combined-charge']),{state:'paid'});
  assert.equal(Number(await combinedRpc('authenticated',K,'SELECT territory_clan_style_lab.select_style($1,$2,$3,$4) AS value',[id(402),'banner','banner_sun',0])),1);
  assert.deepEqual(await landRows(),territoryBefore,'Cosmetics must not mutate any territory/war/season row');
  assert.deepEqual(await snapshotCore(),coreCombinedBefore);
  assert.deepEqual(await q(admin,'SELECT * FROM territory_private.dark_stones_v1'),stonesBefore);
  const styleBefore=await styleRows();
  assert.equal((await end(K,id(344))).value,'ended');
  assert.deepEqual(await styleRows(),styleBefore,'Diplomacy must not mutate cosmetic ownership or orders');
  const landAfterAlliance=await landRows();
  assert.deepEqual(await combinedRpc('service_role',null,'SELECT public.territory_stars_dispatch_refund_v2($1,$2,$3,$4,$5) AS value',['combined-charge',9001,'XTR',100,null]),{state:'refunded'});
  const fallback=await combinedRpc('authenticated',K,'SELECT public.territory_clan_style_snapshot_v1() AS value');
  assert.equal(fallback.appearance.banner,null);assert.equal(fallback.appearance.revision,2);
  assert.deepEqual(await landRows(),landAfterAlliance,'Refund must not modify territory state');
  assert.deepEqual(await q(admin,'SELECT * FROM territory_private.dark_stones_v1'),stonesBefore);
  assert.deepEqual(await snapshotCore(),coreCombinedBefore);
  console.log('PG17 PASS: combined land/season + Stars purchase/equip/refund in one schema; diplomacy leaves cosmetic ledger intact');

  // Apply the owner-approved deadline policy only after all existing opt-in,
  // allied matchmaking and combined Stars checks. The same disposable PG17.
  await admin.query(read('supabase/staged/territory_clan_land_deadline_lab.sql'));
  for (const role of ['authenticated','anon','service_role']) {
    for (const fn of ['process_contest(uuid)','process_due_contests(integer)','has_due_contest(uuid)']) {
      assert.equal((await q(admin,"SELECT has_function_privilege($1,$2,'EXECUTE') AS ok",[role,'territory_clan_land_lab.'+fn]))[0].ok,false);
    }
  }
  // CREATE OR REPLACE + explicit revoke: restore only fixture API permissions.
  await admin.query(`GRANT EXECUTE ON FUNCTION territory_clan_land_lab.open_contest(uuid,text,bigint),
    territory_clan_land_lab.contest_snapshot(),territory_clan_land_lab.respond_alliance(uuid,boolean),
    territory_clan_land_lab.begin_fortification(uuid,text,bigint),territory_clan_land_lab.complete_fortification(uuid),
    public.clan_war_signup(uuid) TO authenticated;
    DELETE FROM public.clan_war_signups`); // old fixture snapshots have already been checked
  const TA=id(501),TB=id(502),TC=id(503),TD=id(504),TE=id(505),TCA=id(511),TCB=id(512),TCC=id(513),TCD=id(514),TCE=id(515);
  for(const [clan,actor,tag] of [[TCA,TA,'TCA'],[TCB,TB,'TCB'],[TCC,TC,'TCC'],[TCD,TD,'TCD'],[TCE,TE,'TCE']]) {
    await q(admin,'INSERT INTO public.players(id) VALUES($1)',[actor]);
    await q(admin,'INSERT INTO public.clans(id,name,tag,leader_id,rating) VALUES($1,$2,$2,$3,1000)',[clan,tag,actor]);
    await q(admin,"INSERT INTO public.clan_members(clan_id,player_id,role) VALUES($1,$2,'leader')",[clan,actor]);
  }
  for(const [region,owner] of [['lab_auto_a',TCB],['lab_auto_b',TCB],['lab_auto_c',TCD],['lab_auto_d',TCB],['lab_auto_e',TCB]]) {
    await q(admin,"INSERT INTO territory_clan_land_lab.regions(region_id,owner_clan_id,revision,protected_until) VALUES($1,$2,1,clock_timestamp()-interval '1 hour')",[region,owner]);
  }
  const opRow=async op=>(await q(admin,'SELECT * FROM territory_clan_land_lab.contests WHERE operation_id=$1',[op]))[0];
  const process=async(op,c=admin)=>(await q(c,'SELECT territory_clan_land_lab.process_contest($1) AS value',[op]))[0].value;
  const batch=async limit=>(await q(admin,'SELECT territory_clan_land_lab.process_due_contests($1) AS value',[limit]))[0].value;
  const accept=async(actor,op)=>callRpc(second,actor,'SELECT territory_clan_land_lab.accept_contest($1)',[op]);
  const due=async(op,old=false)=>q(admin,"UPDATE territory_clan_land_lab.contests SET opened_at=clock_timestamp()-CASE WHEN $2 THEN interval '50 hours' ELSE interval '25 hours' END,expires_at=clock_timestamp()-CASE WHEN $2 THEN interval '25 hours' ELSE interval '1 hour' END,next_attempt_at=NULL WHERE operation_id=$1",[op,old]);
  const regionRows=()=>q(admin,"SELECT * FROM territory_clan_land_lab.regions WHERE region_id LIKE 'lab_auto_%' ORDER BY region_id");
  const warCount=async()=>Number((await q(admin,'SELECT count(*) AS n FROM public.clan_wars'))[0].n);
  const ageCooldown=async op=>q(admin,"UPDATE territory_clan_land_lab.contests SET finished_at=clock_timestamp()-interval '25 hours' WHERE operation_id=$1",[op]); // fixture clock only
  const retryNow=async op=>q(admin,"UPDATE territory_clan_land_lab.contests SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE operation_id=$1",[op]);
  const release=async(op,age=true)=>{ const row=await opRow(op); await q(admin,"UPDATE public.clan_wars SET status='cancelled' WHERE id=$1",[row.war_id]); assert.equal((await cancel(op)).outcome,'cancelled'); if(age)await ageCooldown(op); };
  const openNew=async(op,actor=TA,region='lab_auto_a',rev=1)=>assert.equal((await reserve(second,actor,op,region,rev)).value,op);
  const empty=await regionRows();
  const firstOp=id(521);
  await openNew(firstOp);
  assert.equal((await q(admin,"SELECT expires_at-opened_at=interval '24 hours' AS ok FROM territory_clan_land_lab.contests WHERE operation_id=$1",[firstOp]))[0].ok,true);
  const hh=await history(second,TB);
  assert.ok(Number(hh.find(x=>x.id===firstOp).deadline_ms)>Date.now());
  assert.equal(hh.find(x=>x.id===firstOp).started_by_deadline,false);
  err(await reserve(second,TA,id(522),'lab_auto_c'),'land_contest_limit');
  // Weak friendly clan cannot reserve an incoming slot. Three independent
  // valid incoming challenges fit on distinct regions; fourth is rejected.
  await q(admin,'UPDATE public.clans SET rating=50 WHERE id=$1',[TCC]);
  err(await reserve(second,TC,id(523),'lab_auto_b'),'land_rating_mismatch');
  assert.equal(await opRow(id(523)),undefined);
  await q(admin,'UPDATE public.clans SET rating=1000 WHERE id=$1',[TCC]);
  const secondOp=id(523),thirdOp=id(537);
  await openNew(secondOp,TC,'lab_auto_b');
  await openNew(thirdOp,TD,'lab_auto_d');
  err(await reserve(second,TE,id(538),'lab_auto_e'),'land_contest_limit');
  assert.equal((await process(firstOp)).state,'waiting');
  await assert.rejects(startWar(firstOp),/land_consent_required/);
  await due(firstOp);
  await due(secondOp); await due(thirdOp);
  await assert.rejects(accept(TB,firstOp),/land_contest_expired/);
  await assert.rejects(cancel(firstOp),/land_contest_not_expired/);
  err(await reserve(second,TC,id(524),'lab_auto_a'),'land_contest_busy');
  await q(admin,'UPDATE public.players SET banned=true WHERE id=$1',[TB]);
  const beforeAuto=await warCount();
  await first.query('BEGIN');
  const started=await process(firstOp,first);
  assert.equal(started.state,'bound');
  assert.equal((await process(firstOp)).state,'retry');
  await first.query('COMMIT');
  const row=await opRow(firstOp);
  assert.equal(row.started_by_deadline,true);
  assert.equal(row.accepted_at,null);
  assert.equal(row.accepted_by,null);
  assert.ok(row.war_started_at>=row.expires_at);
  assert.equal(Number(row.war_id),started.war_id);
  assert.equal((await process(firstOp)).war_id,started.war_id);
  assert.equal(await warCount(),beforeAuto+1);
  assert.deepEqual(await regionRows(),empty);
  await q(admin,'UPDATE public.players SET banned=false WHERE id=$1',[TB]);
  await release(firstOp,false);
  err(await reserve(second,TA,id(539),'lab_auto_a'),'land_pair_cooldown');
  await ageCooldown(firstOp);
  // Oldest due shared opponent has priority even when it is retried out of order.
  assert.equal((await process(thirdOp)).reason,'land_match_busy');
  assert.equal((await process(secondOp)).state,'bound'); await release(secondOp);
  await retryNow(thirdOp);
  assert.equal((await process(thirdOp)).state,'bound'); await release(thirdOp);
  assert.deepEqual(await regionRows(),empty);
  // Race with early acceptance on a separate transaction. The worker cannot
  // see or supersede uncommitted consent and only one war materializes.
  const early=id(525);
  await openNew(early);
  await beginActor(first,TB);
  await q(first,'SELECT territory_clan_land_lab.accept_contest($1)',[early]);
  assert.equal((await process(early)).state,'retry');
  await first.query('COMMIT');
  const countEarly=await warCount();
  const earlyResult=await process(early);
  assert.equal(earlyResult.state,'bound');
  assert.equal((await opRow(early)).started_by_deadline,false);
  assert.equal((await process(early)).war_id,earlyResult.war_id);
  assert.equal(await warCount(),countEarly+1);
  await release(early);
  // If the accepting captain is banned before the early start, defer to the
  // deadline rather than allowing the defender to veto an automatic war.
  const revoked=id(536);
  await openNew(revoked); await accept(TB,revoked);
  await q(admin,'UPDATE public.players SET banned=true WHERE id=$1',[TB]);
  const revive=await process(revoked); assert.equal(revive.state,'retry');
  assert.equal(revive.reason,'land_permission');
  await due(revoked); assert.equal((await process(revoked)).state,'bound');
  assert.equal((await opRow(revoked)).started_by_deadline,true);
  await q(admin,'UPDATE public.players SET banned=false WHERE id=$1',[TB]);
  await release(revoked);
  // R6 exploit 1: ordinary queue predating the deadline is atomically
  // preempted on actual land start. New due signups and candidate selection
  // cannot create a new ordinary war for the defender.
  const busy=id(526); await openNew(busy);
  await q(admin,"INSERT INTO public.clan_war_signups(war_key,clan_id,rating) VALUES (to_char(now(),'IYYY-\"W\"IW'),$1,1000)",[TCB]);
  await due(busy);
  const busyCount=await warCount();
  await assert.rejects(callRpc(second,TB,'SELECT public.clan_war_signup($1)',[TCB]),/land_contest_due/);
  await assert.rejects(callRpc(second,TA,'SELECT public.clan_war_signup($1)',[TCA]),/land_contest_due/);
  await callRpc(second,TC,'SELECT public.clan_war_signup($1)',[TCC]);
  assert.equal(await warCount(),busyCount);
  assert.equal((await q(admin,'SELECT count(*)::int AS n FROM public.clan_war_signups WHERE clan_id=$1',[TCB]))[0].n,1);
  assert.equal((await q(admin,'SELECT count(*)::int AS n FROM public.clan_war_signups WHERE clan_id=$1',[TCC]))[0].n,1);
  await q(admin,'DELETE FROM public.clan_war_signups WHERE clan_id=$1',[TCC]); // independent fixture signup
  assert.equal((await process(busy)).state,'bound');
  assert.equal(await warCount(),busyCount+1);
  assert.equal((await q(admin,'SELECT count(*)::int AS n FROM public.clan_war_signups WHERE clan_id=$1',[TCB]))[0].n,0);
  await release(busy);
  // If a normal war is already active, preserve it and wait even after the
  // former grace deadline. No new queue or silent cancellation can evade it.
  const timeout=id(527); await openNew(timeout); await due(timeout);
  const ordinary=await createWar(TCB,TCD);
  const normalWar=(await q(admin,'SELECT * FROM public.clan_wars WHERE id=$1',[ordinary]))[0];
  const retry=await process(timeout);
  assert.equal(retry.reason,'land_match_busy'); assert.ok(retry.retry_after_ms>Date.now());
  assert.deepEqual(await process(timeout),retry);
  await due(timeout,true);
  const beforeTimeout=await warCount();
  assert.equal((await process(timeout)).reason,'land_match_busy');
  assert.equal((await opRow(timeout)).state,'pending');
  await assert.rejects(cancel(timeout),/land_contest_not_expired/);
  await assert.rejects(callRpc(second,TB,'SELECT public.clan_war_signup($1)',[TCB]),/land_contest_due/);
  assert.equal(await warCount(),beforeTimeout);
  assert.deepEqual((await q(admin,'SELECT * FROM public.clan_wars WHERE id=$1',[ordinary]))[0],normalWar);
  // Existing authoritative resolver, not worker, settles ordinary war.
  await q(admin,"UPDATE public.clan_wars SET ends_at=clock_timestamp()-interval '1 millisecond' WHERE id=$1",[ordinary]);
  await admin.query('SELECT public.clan_war_resolve_if_done()');
  assert.equal((await q(admin,'SELECT status FROM public.clan_wars WHERE id=$1',[ordinary]))[0].status,'resolved');
  await retryNow(timeout);
  assert.equal((await process(timeout)).state,'bound');
  assert.equal(await warCount(),beforeTimeout+1);
  await release(timeout);
  const rejectDue=async(op,reason,mutate,restore)=> {
    await openNew(op); await due(op); await mutate();
    const before=await regionRows(),count=await warCount();
    const res=await process(op);
    assert.equal(res.state,'cancelled'); assert.equal(res.reason,reason);
    assert.equal((await opRow(op)).war_id,null);
    assert.equal(await warCount(),count); assert.deepEqual(await regionRows(),before);
    await restore();
    err(await reserve(second,TA,id(540),'lab_auto_a'),'land_pair_cooldown');
    await ageCooldown(op);
  };
  await rejectDue(id(528),'land_rating_mismatch',()=>q(admin,'UPDATE public.clans SET rating=3000 WHERE id=$1',[TCB]),()=>q(admin,'UPDATE public.clans SET rating=1000 WHERE id=$1',[TCB]));
  await rejectDue(id(529),'land_stale_revision',()=>q(admin,"UPDATE territory_clan_land_lab.regions SET revision=2 WHERE region_id='lab_auto_a'"),()=>q(admin,"UPDATE territory_clan_land_lab.regions SET revision=1 WHERE region_id='lab_auto_a'"));
  await rejectDue(id(530),'land_protected',()=>q(admin,"UPDATE territory_clan_land_lab.regions SET protected_until=clock_timestamp()+interval '1 hour' WHERE region_id='lab_auto_a'"),()=>q(admin,"UPDATE territory_clan_land_lab.regions SET protected_until=clock_timestamp()-interval '1 hour' WHERE region_id='lab_auto_a'"));
  await rejectDue(id(531),'land_stale_revision',()=>q(admin,"UPDATE territory_clan_land_lab.regions SET owner_clan_id=$1 WHERE region_id='lab_auto_a'",[TCD]),()=>q(admin,"UPDATE territory_clan_land_lab.regions SET owner_clan_id=$1 WHERE region_id='lab_auto_a'",[TCB]));
  // The clan owns a due challenge even when its opening deputy loses authority.
  const deputy=id(506);
  await q(admin,'INSERT INTO public.players(id) VALUES($1)',[deputy]);
  for (const [n,change] of [
    [551,"UPDATE public.clan_members SET role='member' WHERE player_id=$1"],
    [552,'DELETE FROM public.clan_members WHERE player_id=$1'],
    [553,'UPDATE public.players SET banned=true WHERE id=$1'],
  ]) {
    const op=id(n);
    await q(admin,"INSERT INTO public.clan_members(clan_id,player_id,role) VALUES($1,$2,'deputy')",[TCA,deputy]);
    await openNew(op,deputy);
    err(await reserve(second,TC,id(n+10),'lab_auto_a'),'land_contest_busy');
    await q(admin,change,[deputy]);
    await due(op);
    const count=await warCount();
    const result=await process(op);
    assert.equal(result.state,'bound');
    assert.equal((await opRow(op)).actor_id,deputy);
    assert.equal((await process(op)).war_id,result.war_id);
    assert.equal(await warCount(),count+1);
    await release(op);
    await q(admin,'DELETE FROM public.clan_members WHERE player_id=$1',[deputy]);
  }
  // A banned deputy cannot substitute for a demoted leader.
  await q(admin,"INSERT INTO public.clan_members(clan_id,player_id,role) VALUES($1,$2,'deputy')",[TCA,deputy]);
  await rejectDue(id(554),'land_permission',()=>q(admin,"UPDATE public.clan_members SET role='member' WHERE player_id=$1",[TA]),()=>q(admin,"UPDATE public.clan_members SET role='leader' WHERE player_id=$1",[TA]));
  await q(admin,'DELETE FROM public.clan_members WHERE player_id=$1',[deputy]);
  // No captains remain.
  await rejectDue(id(541),'land_permission',()=>q(admin,"UPDATE public.clan_members SET role='member' WHERE player_id=$1",[TA]),()=>q(admin,"UPDATE public.clan_members SET role='leader' WHERE player_id=$1",[TA]));
  // R6 exploit 3: expired-by-clock pending remains an active reservation for
  // fortification and alliance. A valid war eventually starts without shield.
  const fort=id(542),ali=id(532),guarded=id(533);
  assert.equal((await beginFort(TB,fort,'lab_auto_a',1)).value,fort);
  await ready(fort);
  assert.equal((await req(TA,ali,TCB)).value,ali);
  await openNew(guarded); await due(guarded,true);
  const beforeGuarded=await regionRows();
  err(await completeFort(TB,fort),'land_contest_busy');
  err(await beginFort(TB,id(543),'lab_auto_a',1),'land_contest_busy');
  err(await response(TB,ali,true),'land_alliance_conflict');
  assert.deepEqual(await regionRows(),beforeGuarded);
  assert.equal((await process(guarded)).state,'bound');
  assert.deepEqual(await regionRows(),beforeGuarded);
  await release(guarded);
  assert.equal((await response(TB,ali,true)).value,'active');
  assert.equal((await end(TA,ali)).value,'ended');
  // The start guard still fails closed for an out-of-band alliance change.
  const forcedAlliance=id(544);
  assert.equal((await req(TA,forcedAlliance,TCB)).value,forcedAlliance);
  await rejectDue(id(545),'land_allied',()=>q(admin,"UPDATE territory_clan_land_lab.alliances SET state='active',changed_at=clock_timestamp() WHERE operation_id=$1",[forcedAlliance]),async()=>assert.equal((await end(TA,forcedAlliance)).value,'ended'));
  // Bounded server batch: two distinct eligible pairs, one per call.
  const batchA=id(534),batchB=id(535);
  await openNew(batchA); await openNew(batchB,TC,'lab_auto_c');
  await due(batchA); await due(batchB);
  const beforeBatch=await warCount();
  const one=await batch(1); assert.equal(one.length,1); assert.equal(one[0].state,'bound');
  const two=await batch(1); assert.equal(two.length,1); assert.equal(two[0].state,'bound');
  assert.notEqual(one[0].operation_id,two[0].operation_id);
  assert.equal(await warCount(),beforeBatch+2);
  assert.deepEqual(await batch(20),[]);
  await assert.rejects(batch(51),/land_bad_request/);
  await release(batchA); await release(batchB);
  // A failing op cannot roll back the next independent eligible war.
  const bad=id(546),good=id(547); await openNew(bad); await openNew(good,TC,'lab_auto_c');
  await due(bad); await due(good);
  await admin.query(`CREATE FUNCTION territory_clan_land_lab.fixture_fail_one() RETURNS trigger LANGUAGE plpgsql AS $fixture$
    BEGIN IF NEW.operation_id='${bad}'::uuid AND NEW.state='bound' THEN RAISE EXCEPTION 'fixture_failure'; END IF; RETURN NEW; END $fixture$;
    CREATE TRIGGER fixture_fail_one BEFORE UPDATE ON territory_clan_land_lab.contests FOR EACH ROW EXECUTE FUNCTION territory_clan_land_lab.fixture_fail_one()`);
  const beforeError=await warCount(), errors=await batch(2);
  assert.equal(errors.find(x=>x.operation_id===bad).state,'error');
  assert.equal(errors.find(x=>x.operation_id===good).state,'bound');
  assert.equal((await opRow(bad)).state,'pending');
  assert.equal((await opRow(bad)).war_id,null);
  assert.equal(await warCount(),beforeError+1);
  await admin.query('DROP TRIGGER fixture_fail_one ON territory_clan_land_lab.contests; DROP FUNCTION territory_clan_land_lab.fixture_fail_one()');
  assert.equal((await process(bad)).state,'bound');
  await release(bad); await release(good);
  console.log('PG17 PASS: 24h deadline auto-start, no fabricated consent, one war under races/replay, quotas, retry, invalid-state cancellation, no land at start');
  console.log('PG17 PASS R7: due ordinary signup preemption/candidate exclusion, existing war resolve then land, opening rating and pair cooldown, three incoming FIFO, pending fort/ally guards, batch error isolation');
} finally {
  // Closing each session rolls back its transaction even on assertion failure.
  await Promise.allSettled(clients.map(c=>c.end()));
}
