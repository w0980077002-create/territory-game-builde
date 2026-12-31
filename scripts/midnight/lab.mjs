// Disposable PG17 + real Edge handler. Only the auth service and PostgREST
// transport are substituted. No connection string, deployed project or live clock.
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { createClient } from '@supabase/supabase-js';
import assert from 'node:assert/strict';

const name = 'midnight-qa-' + process.pid;
const players = Array.from({length:16}, (_,i) => '00000000-0000-4000-9000-' + String(i+1).padStart(12,'0'));
const file = 'supabase/staged/midnight-2027/';
const sql = async query => (await promisify(execFile)('docker',['exec',name,'psql','-U','postgres','-XAtq','-v','ON_ERROR_STOP=1','-c',query])).stdout.trim();
const enable = flag => sql('update territory_private.midnight_2027 set enabled='+flag);
const clock = time => sql("update test_time set t='"+time+"'");
const remove = () => { try {execFileSync('docker',['rm','-f',name],{stdio:'ignore'});}catch{} };
const reply = data => Response.json(data);
const endpoint = 'http://127.0.0.1:18927';
let handler;
const transport = async (url, init) => {
  if (String(url)===endpoint+'/auth/v1/user') {
    const token = new Headers(init.headers).get('authorization');
    const id=players.find((_,i)=>token==='Bearer fixture-'+i);
    return id ? reply({id}) : Response.json({message:'expired'}, {status:401});
  }
  assert.equal(String(url),endpoint+'/rest/v1/rpc/midnight_2027_pass');
  const {p_player,p_victory}=JSON.parse(init.body);
  assert.ok(players.includes(p_player) && typeof p_victory==='boolean');
  try {
    return reply(JSON.parse(await sql("set role service_role;select public.midnight_2027_pass('"+p_player+"',"+p_victory+")")));
  } catch (error) {
    if (!error.stderr?.includes('ERROR:  player_required')) throw error;
    return Response.json({code:'42501',message:'player_required'}, {status:403});
  }
};
async function install(){
  execFileSync('docker',['run','--network','none','--rm','-d','--name',name,'-e','POSTGRES_HOST_AUTH_METHOD=trust','postgres:17']);
  process.on('exit',remove);
  process.on('SIGTERM',()=>process.exit(0));
  process.on('SIGINT',()=>process.exit(0));
  for(let i=0;i<60;i++){
    try{execFileSync('docker',['exec',name,'pg_isready','-U','postgres','-h','127.0.0.1'],{stdio:'ignore'});break;}
    catch{await new Promise(r=>setTimeout(r,500))}
  }
  await sql("create role anon;create role authenticated;create role service_role;create table public.players(id uuid primary key,banned boolean default false);insert into public.players(id) values "+players.map(id=>"('"+id+"')").join(','));
  const ddl=readFileSync(file+'contract.sql','utf8');
  // Install the unchanged contract first. Freeze only its clock in the test DB.
  await sql(ddl);
  await sql("create table test_time(t timestamptz);insert into test_time values ('2027-01-01T00:00Z')");
  const fn=await sql("select pg_get_functiondef('public.midnight_2027_pass(uuid,boolean)'::regprocedure)");
  await sql(fn.replace('clock_timestamp()', '(select t from public.test_time)'));
  const env = {SUPABASE_URL:endpoint,SUPABASE_ANON_KEY:'local-anon',SUPABASE_SERVICE_ROLE_KEY:'local-service'};
  globalThis.Deno={env:{get:k=>env[k]},serve:fn=>{handler=fn}};
  globalThis.qaClient=(url,key,opts)=>createClient(url,key,{...opts,global:{fetch:transport}});
  const {outputFiles}=await build({entryPoints:[file+'index.ts'],platform:'node',bundle:true,format:'esm',write:false,
    plugins:[{name:'isolated-transport',setup(b){
      b.onResolve({filter:/^npm:/},args=>({path:args.path,namespace:'fixture'}));
      b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const createClient=globalThis.qaClient'}));
    }}]});
  await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].text).toString('base64'));
}
const run = async (index,action,expected=200) => {
  const res=await handler(new Request(endpoint,{method:'POST',headers:{authorization:'Bearer fixture-'+index},
    body:JSON.stringify(typeof action==='string'?{action}:action)}));
  assert.equal(res.status,expected);
  return res.ok ? res.json() : null;
};
// Keep a transaction open until the other connections have finished. A lock
// timeout measures contention in Postgres, independent of Docker startup time.
async function whileHeld(statement, checkOtherConnection) {
  const child = spawn('docker',['exec','-i',name,'psql','-U','postgres','-XAtq','-v','ON_ERROR_STOP=1']);
  const closed = once(child,'close');
  const lines = createInterface({input:child.stdout});
  child.stderr.pipe(process.stderr);
  try {
    child.stdin.write("begin; "+statement+";\n\\echo held\n");
    let ready = false;
    for await (const line of lines) {
      if (line === 'held') { ready = true; break; }
    }
    assert.ok(ready);
    await checkOtherConnection();
  } finally {
    child.stdin.end('rollback;\n');
    assert.equal((await closed)[0],0);
  }
}

async function checkContention() {
  const read = "select public.midnight_2027_pass('"+players[0]+"',false)";
  const claim = "select public.midnight_2027_pass('"+players[0]+"',true)";
  const limited = "set lock_timeout='350ms'; ";
  const writes = [
    "update public.players set banned=true where id='"+players[0]+"'",
    'update territory_private.midnight_2027 set enabled=false',
  ];
  for (const write of writes) {
    await whileHeld(write, async () => {
      const rows = await Promise.all(Array.from({length:8}, () => sql(limited+read)));
      assert.ok(rows.every(row => JSON.parse(row).active));
      await assert.rejects(sql(limited+claim), /lock timeout/);
    });
  }
  await whileHeld(read, () => sql(limited+"begin; "+writes.join('; ')+"; rollback"));
  assert.equal(await sql('select count(*) from territory_private.midnight_2027_pass'),'0');
  console.log('PASS PG17: status and writes independent both ways, victories still serialized');
}

async function check(){
  assert.equal(await sql("select current_setting('server_version_num')::int/10000"),'17');
  for(const role of ['anon','authenticated','service_role']){
    assert.equal(await sql("select has_function_privilege('"+role+"','public.midnight_2027_pass(uuid,boolean)','execute')"),role==='service_role'?'t':'f');
    assert.equal(await sql("select has_table_privilege('"+role+"','territory_private.midnight_2027_pass','INSERT,UPDATE,DELETE')"),'f');
  }
  await run(99,'guard',401);
  for(const body of [{action:'status',owner:players[1]},{action:'guard',won:true},{action:'guard',now:0},'win'])await run(0,body,400);
  assert.deepEqual(await run(0,'guard'),{visible:false});
  await enable(true);
  for (const action of ['status','charge','guard']) await run(15,action,403);
  await assert.rejects(sql("set role service_role;select public.midnight_2027_pass('"+players[15]+"',true)"),/player_required/);
  await clock('2026-12-31T21:59:59.999Z');
  assert.equal((await run(0,'guard')).active,false);
  await clock('2026-12-31T22:00:00Z');
  await checkContention();
  const loss=await run(0,'charge');
  assert.equal(loss.active,true);
  assert.equal(loss.closes-loss.opens,7*86400000);
  assert.equal(loss.receipt,null);
  assert.equal(loss.defenders,0);
  assert.equal(loss.hits.filter(h=>h.actor==='enemy').reduce((a,h)=>a+h.damage,0),100);
  const wins=await Promise.all(Array.from({length:24}, () => run(0,'guard')));
  const a=wins[0];
  assert.ok(a.receipt && wins.every(w => w.receipt===a.receipt && w.defenders===1));
  assert.equal(a.hits.filter(h=>h.actor==='hero').reduce((n,h)=>n+h.damage,0),100);
  assert.equal((await run(0,'status')).receipt,a.receipt);
  assert.equal((await run(1,'status')).receipt,null);
  assert.equal((await run(1,'status')).defenders,1);
  await clock('2027-01-07T21:59:59.999Z');
  assert.equal((await run(1,'guard')).defenders,2);
  await clock('2027-01-07T22:00:00Z');
  const end=await run(2,'guard');
  assert.ok(!end.active && !end.receipt && end.defenders===2);
  assert.equal((await run(0,'status')).receipt,a.receipt);
  await enable(false);
  assert.deepEqual(await run(0,'status'),{visible:false});
  await enable(true);
  assert.equal((await run(0,'status')).receipt,a.receipt);
  await assert.rejects(sql("update territory_private.midnight_2027 set opens=opens+interval '1 day'"));
  console.log('PASS PG17, Edge handler, auth fixture, two clients, defeat/retry, disabled, rollback, Kyiv boundaries and catch-up');
}
await install();
await sql("update public.players set banned=true where id='"+players[15]+"'");
if(process.argv.includes('--serve')){
  const {serve}=await import('./preview.mjs');
  await enable(true);
  await serve(handler,players);
}else await check();
