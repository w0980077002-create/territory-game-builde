// Synthetic only. No Supabase connection, provider calls, player data or SDK.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { build } from 'esbuild';

const out = await build({entryPoints:['supabase/functions/cave-video/handler.ts'], write:false, format:'esm'});
const {handleVideo} = await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].contents).toString('base64'));
const waitModule = await build({entryPoints:['src/game/caveVideoWait.ts'],write:false,format:'esm'});
const {waitForVideo} = await import('data:text/javascript;base64,'+Buffer.from(waitModule.outputFiles[0].contents).toString('base64'));
const timers = new Map();
const realTimers = {setTimeout,clearTimeout,performance};
let now=0;
try {
  globalThis.performance = {now:()=>now};
  globalThis.setTimeout = (fn,delay) => { timers.set(delay,fn); return delay; };
  globalThis.clearTimeout = id => timers.delete(id);
  let finish, slow=0;
  const late = waitForVideo(0,()=>new Promise(resolve => { finish=resolve; }),()=>slow++);
  timers.get(180000)();
  assert.equal(slow,1);
  finish();
  assert.equal(await late,'done');
  assert.equal(timers.size,0);
  now=12000;
  let rejectLate;
  const hung = waitForVideo(0,()=>new Promise((_,reject)=>{rejectLate=reject;}),()=>{});
  timers.get(588000)();
  assert.equal(await hung,'expired');
  rejectLate(Error('late SDK rejection'));
  await new Promise(setImmediate);
  assert.equal(timers.size,0);
  await assert.rejects(waitForVideo(0,()=>Promise.reject(Error('skip')),()=>{}),/skip/);
  await assert.rejects(waitForVideo(0,()=>{throw Error('sync');},()=>{}),/sync/);
  assert.equal(timers.size,0);
  const suspended=waitForVideo(0,()=>new Promise(resolve=>{finish=resolve;}),()=>{});
  now=600000;
  finish();
  assert.equal(await suspended,'expired');
  assert.equal(await waitForVideo(0,()=>assert.fail('expired SDK launch'),()=>{}),'expired');
  assert.equal(timers.size,0);
} finally { Object.assign(globalThis,realTimers); }
const db = new PGlite();
const owner = randomUUID(), other = randomUUID();
const query = async (sql,params=[]) => (await db.query(sql,params)).rows[0];
await db.exec(`
  CREATE SCHEMA territory_private;
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE TABLE public.players(id uuid PRIMARY KEY, telegram_id bigint, banned boolean DEFAULT false);
  INSERT INTO public.players(id,telegram_id) VALUES ('${owner}',1),('${other}',2);
`);
const stones = readFileSync('supabase/staged/territory_dark_stones_20261030.sql','utf8');
await db.exec(stones.slice(0,stones.indexOf('-- The player')));
await db.exec(`INSERT INTO territory_private.dark_stones_v1(player_id) SELECT id FROM public.players;`);
await db.exec(readFileSync('supabase/staged/territory_cave_video_v1.sql','utf8'));
const sql = 'SELECT public.territory_cave_video_v1($1,$2,$3,$4,$5) result';
// Create a legacy non-valued receipt using the original deployed function.
const legacyCall=async(action,attempt=null,event=null)=>(await query(sql,[action,action==='postback'?null:other,'123',attempt,event])).result;
const legacy=(await legacyCall('start')).attempt;
assert.equal((await legacyCall('done',legacy)).state,'pending');
assert.equal((await legacyCall('postback',legacy,'non_valued')).state,'paid');
const legacyReceipt=await query('SELECT * FROM territory_private.cave_video_v1 WHERE id=$1',[legacy]);
const legacyBalance=(await query('SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=$1',[other])).balance;
await db.exec(readFileSync('supabase/staged/territory_cave_video_valued_v2.sql','utf8'));
assert.equal((await legacyCall('postback',legacy,'valued')).state,'paid');
assert.equal((await legacyCall('done',legacy)).state,'paid');
assert.deepEqual(await query('SELECT * FROM territory_private.cave_video_v1 WHERE id=$1',[legacy]),legacyReceipt);
assert.equal((await query('SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=$1',[other])).balance,legacyBalance);
for (const role of ['anon','authenticated']) {
  await db.exec('SET ROLE '+role);
  await assert.rejects(query(sql,['start',owner,'123',null,null]),/permission denied/);
  await db.exec('RESET ROLE');
}
const api = {
  enabled:true, zone:'123', secret:randomUUID(),
  identify:async token => token==='session' ? owner : token==='other' ? other : null,
  call:async a => (await query(sql,[a.action,a.account,a.zone_id,a.attempt,a.event_type])).result,
};
const path='https://example.invalid/functions/v1/cave-video';
const post=(action,attempt,token='session',uid=owner)=>handleVideo(new Request(path,{
  method:'POST',headers:{Authorization:'Bearer '+token},body:JSON.stringify({owner:uid,action,attempt}),
}),api);
const act=async(...args)=>(await post(...args)).json();
const callback=(id,event='valued',key=api.secret,zone=api.zone)=>
  handleVideo(new Request(path+'/postback?'+new URLSearchParams({key,zone,ymid:id,reward:event})),api);
const balance=async()=> (await query('SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=$1',[owner])).balance;
const advance=()=>db.exec("UPDATE territory_private.cave_video_v1 SET started=started-interval '11 seconds'");
assert.equal((await handleVideo(new Request(path),{...api,enabled:false})).status,503);
assert.equal((await post('start',null,'invalid')).status,401);
assert.equal((await post('start',null,'other')).status,403);
assert.equal((await post('postback')).status,403);
assert.equal((await act('status')).remaining,3);
const id=(await act('start')).attempt;
assert.equal((await act('start')).state,'pending');
assert.equal((await act('done',id,'other',other)).state,'unavailable');
assert.equal((await act('done',id)).state,'pending');
assert.equal((await callback(id,'bad')).status,403);
assert.equal((await callback(id,'valued','bad')).status,403);
assert.equal((await callback(id,'valued',randomUUID())).status,403);
assert.equal((await callback(id,'valued',api.secret,'999')).status,403);
assert.equal(await balance(),5);
assert.equal((await callback(id)).status,200);
assert.equal((await act('check',id)).state,'paid');
await callback(id);
assert.equal((await act('done',id)).state,'paid');
assert.equal(await balance(),6);
await advance();
const cancelled=(await act('start')).attempt;
await act('cancel',cancelled);
await callback(cancelled);
assert.equal((await act('done',cancelled)).state,'expired');
await advance();
const expired=(await act('start')).attempt;
await db.exec("UPDATE territory_private.cave_video_v1 SET started=started-interval '11 minutes'");
await callback(expired);
assert.equal((await act('done',expired)).state,'expired');
// Non-valued is recorded but cannot award or consume one of the three rewards.
await advance();
const unpaid=(await act('start')).attempt;
assert.equal((await callback(unpaid,'non_valued')).status,200);
assert.equal((await act('done',unpaid)).state,'unpaid');
await callback(unpaid,'non_valued');
assert.equal((await act('check',unpaid)).state,'unpaid');
assert.deepEqual(await act('status'),{state:'ready',remaining:2});
assert.equal((await act('start')).state,'cooldown');
assert.equal(await balance(),6);
assert.deepEqual(await query('SELECT network,paid_day,closed FROM territory_private.cave_video_v1 WHERE id=$1',[unpaid]),
  {network:'non_valued',paid_day:null,closed:false});
// After the existing 10-second start cooldown, a fresh attempt can start
// while the old one remains open for a possible late valued callback.
await advance();
const promoted=(await act('start')).attempt;
assert.ok(promoted && promoted!==unpaid);
assert.equal((await act('start')).state,'pending');
assert.equal((await act('done',promoted)).state,'pending');
await callback(promoted,'non_valued');
assert.equal((await act('check',promoted)).state,'unpaid');
assert.equal(await balance(),6);
// Prepare a third unpaid receipt for the expired-window regression.
await advance();
const lateExpired=(await act('start')).attempt;
await callback(lateExpired,'non_valued');
assert.equal((await act('done',lateExpired)).state,'unpaid');
await db.query("UPDATE territory_private.cave_video_v1 SET started=started-interval '11 minutes' WHERE id=$1",[lateExpired]);
await callback(lateExpired,'valued');
assert.equal((await act('check',lateExpired)).state,'expired');
assert.equal(await balance(),6);
// A correctly valued callback on an old attempt may arrive during a new ad,
// but the wallet lock still owns the daily quota across all attempts.
await advance();
const valuedFirst=(await act('start')).attempt;
assert.equal((await act('status')).state,'pending');
await callback(unpaid,'valued');
assert.equal((await act('check',unpaid)).state,'paid');
await callback(unpaid,'non_valued');
await callback(unpaid,'valued');
assert.equal(await balance(),7);
assert.equal((await act('status')).state,'pending');
await callback(valuedFirst,'valued');
await callback(valuedFirst,'non_valued');
assert.equal(await balance(),7);
assert.equal((await act('done',valuedFirst)).state,'paid');
assert.equal((await query('SELECT network FROM territory_private.cave_video_v1 WHERE id=$1',[valuedFirst])).network,'valued');
assert.equal(await balance(),8);
// A different old unpaid attempt can receive valued but must not create
// a fourth reward, even when the provider or client repeats the callback.
await callback(promoted,'valued');
assert.equal((await act('check',promoted)).state,'limit');
assert.equal((await act('done',promoted)).state,'limit');
await callback(promoted,'valued');
assert.equal(await balance(),8);
assert.deepEqual(await query('SELECT network,paid_day FROM territory_private.cave_video_v1 WHERE id=$1',[promoted]),{network:'valued',paid_day:null});
assert.equal((await act('start')).state,'limit');
// Move beyond the grace window before simulating the next UTC day.
await db.query("UPDATE territory_private.cave_video_v1 SET started=started-interval '11 minutes' WHERE id=$1",[promoted]);
await db.exec("UPDATE territory_private.cave_video_v1 SET paid_day=paid_day-1");
assert.equal((await act('status')).remaining,3);
await callback(id);
assert.equal(await balance(),8);
await db.close();
console.log('PASS Cave video: valued-only, unpaid/cooldown/retry, non-valued expiry, late promotion during another attempt, late valued at quota, no downgrade, legacy receipt, both event orders, owner, roles, disabled, wrong zone/key, cancel, replay, UTC cap');
