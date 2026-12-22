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
} finally {
  // Closing each session rolls back its transaction even on assertion failure.
  await Promise.allSettled(clients.map(c=>c.end()));
}
