import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { build } from 'esbuild';

const compiled = await build({entryPoints:['src/game/combatV1/service.ts'], bundle:true,
  platform:'node', format:'esm', write:false, logLevel:'silent'});
const {executeCombatCommand,parseCombatCommand} = await import('data:text/javascript;base64,' +
  Buffer.from(compiled.outputFiles[0].text).toString('base64'));

const clone = process.argv.includes('--live-triggers');
const target = new URL(clone ? process.env.STAGE8_TEST_DATABASE_URL : process.env.CLASSIC_TEST_DATABASE_URL);
assert.equal(target.hostname, '127.0.0.1');
assert.equal(target.pathname, clone ? '/territory_stage8_ci' : '/territory_classic_ci');
assert(!target.search && !target.hash);
const connect = async () => {
  const client = new pg.Client({connectionString: target.href});
  await client.connect();
  return client;
};
const db = await connect();
const one = async (sql, args) => (await db.query(sql, args)).rows[0];
const owner = randomUUID();
const other = randomUUID();
const session = randomUUID();
const item = {id:'batch', type:'potion', name:'Health', rarity:'rare', qty:5,
  effect:{stat:'hp',value:10,duration:'instant'}, expiresAt:'2020-01-01'};
const belt = [item, {...item,id:'split',qty:1}, {...item,id:'locked'}, null,null,null,null];

const player = async id => {
  const client = await connect();
  client.identity=id;
  await client.query('SET ROLE service_role');
  return client;
};
const drink = async (client, revision, operation=randomUUID(), slot=0, id='batch',battle=session) => {
  const rpc = async (name,args) => (await client.query(
    'SELECT public.'+name+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') receipt',args)).rows[0].receipt;
  const repository = {
    context: (user,cmd) => rpc('territory_combat_context_v1',[user,cmd]),
    commit: (user,cmd,context,result) => rpc('territory_classic_consume_v1',[user,cmd,context,result]),
  };
  return executeCombatCommand(repository,client.identity,
    {action:'advance',sessionId:battle,revision,operationId:operation,consumable:{slot,item:id}},randomUUID);
};
const snapshot = () => one(`SELECT game_state,updated_at::text,state,revision,spent,
  (SELECT count(*)::int FROM territory_private.combat_operations_v1) AS uses
  FROM public.players p JOIN territory_private.combat_sessions_v1 s ON s.player_id=p.id
  JOIN territory_private.classic_belts_v1 USING(session_id) WHERE p.id=$1`,[owner]);
let a,b,stranger;
try {
  assert.match((await one('SHOW server_version')).server_version,/^17\./);
  if (clone) {
    const triggers = await one(`SELECT count(*)::int n FROM pg_trigger
      WHERE tgrelid='public.players'::regclass AND NOT tgisinternal AND tgenabled='O'`);
    assert.equal(triggers.n,11);
    await db.query('GRANT SELECT ON public.players TO service_role');
  } else {
  assert.equal((await one("SELECT count(*)::int n FROM pg_tables WHERE schemaname='public'")).n,0);
  await db.query(`DO $$ BEGIN
    IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
    IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
    IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF;
  END $$;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('request.test_uid')::uuid $$;
  CREATE TABLE public.players(id uuid PRIMARY KEY, banned boolean DEFAULT false,
    level integer DEFAULT 1, arena_wins integer DEFAULT 100, game_state jsonb, updated_at timestamptz DEFAULT now()); GRANT SELECT ON public.players TO service_role;`);
  }
  for(const name of ['territory_v1_combat_completion','territory_v1_combat_profiles_reconciliation']){
    await db.query(readFileSync('supabase/staged/'+name+'.sql','utf8'));
  }
  const pilot = readFileSync('supabase/staged/territory_classic_pve_consumables_v1.sql','utf8');
  await assert.rejects(db.query(pilot),/combat_classic_isolated_only/);
  await db.query('ROLLBACK');
  await db.query("SET territory.classic_pilot='isolated'");
  await db.query(pilot);
  await db.query('INSERT INTO public.players(id,game_state,level,arena_wins) VALUES($1,$3,1,100),($2,$3,1,100)',
    [owner,other,{belt,inventory:[{id:'stored',type:'potion',qty:3}],vip:4,
      player:{level:1,gold:100000,gems:17,equipped:{},stats:{attack:10,defense:5,maxHp:100,critChance:0}},
      forgeMaterials:10000,battleStones:10}]);
  await db.query(`INSERT INTO territory_private.combat_profiles_v1(player_id,verified,fighter,approval_reference)
    SELECT id,true,'{}','synthetic' FROM public.players;
    UPDATE territory_private.combat_config_v1 SET enabled=true,settlement_ready=true,approval_reference='fixture';
    INSERT INTO territory_private.combat_encounters_v1(encounter_id,mode,stage,enabled,approval_reference)
    VALUES('territory_v1_trial_1','pve',1,true,'fixture');`);
  await db.query(`INSERT INTO territory_private.classic_stock_v1
    SELECT id,game_state->'belt',game_state->'inventory','synthetic verified fixture' FROM public.players WHERE id=$1`,[owner]);
  const engine = await build({entryPoints:['src/game/idleEngine/index.ts'],bundle:true,platform:'node',format:'esm',write:false});
  const {createIdleCombat} = await import('data:text/javascript;base64,'+Buffer.from(engine.outputFiles[0].text).toString('base64'));
  const fighter = {stats:{hp:10,maxHp:100,attack:10,defense:4,critChance:0,dodgeChance:0,blockChance:0},
    ownership:{heroLevel:1,skills:{},runes:{},passives:{}},loadout:{skills:[],passives:[]}};
  const rules = {stepMs:10,maxDurationMs:60000,approachMs:20000,attackIntervalMs:200,basicWindupMs:20,
    basicMultiplier:1,defenseFactor:0.5,magicDefenseFactor:0.2,minimumDamage:1,critMultiplier:2,blockMultiplier:0,
    maxEnergy:100,initialEnergy:100,energyPerSecond:0,modeDamageMultiplier:{pve:1,boss:1,pvp:1}};
  const state=createIdleCombat({seed:22,stage:1,mode:'pve',control:'manual',hero:fighter,enemy:fighter,
    rules,catalog:{skills:[],runes:[],passives:[]}});
  await db.query(`INSERT INTO territory_private.combat_sessions_v1(session_id,player_id,encounter_id,state,cursor_ms)
    VALUES($1,$2,'territory_v1_trial_1',$3,floor(extract(epoch FROM clock_timestamp())*1000))`,[session,owner,state]);
  a=await player(owner);
  b=await player(owner);
  stranger=await player(other);
  const before=await snapshot();
  assert.equal(before.game_state.belt[0].qty,5);
  const command={action:'advance',sessionId:session,revision:0,operationId:randomUUID()};
  for (const dose of [{slot:-1,item:'batch'},{slot:0,item:'batch',value:100},{slot:7,item:'batch'},null]) {
    assert.throws(()=>parseCombatCommand({...command,consumable:dose}),/combat_invalid_command/);
  }
  await db.query("UPDATE public.players SET game_state=game_state||$2::jsonb WHERE id=$1",[owner,{xp:42,loot:["reward"]}]);
  const confirmed=await snapshot();
  await db.query('SET ROLE authenticated');
  await assert.rejects(db.query('SELECT * FROM territory_private.classic_stock_v1'),/permission denied/);
  await assert.rejects(db.query('SELECT public.territory_classic_consume_v1(null,null,null,null)'),/permission denied/);
  await db.query('RESET ROLE');
  await assert.rejects(drink(stranger,0),/combat_session_not_found/);
  await assert.rejects(drink(a,0,randomUUID(),2,'locked'),/classic_slot_unavailable/);
  await assert.rejects(drink(a,0,randomUUID(),0,'replaced'),/classic_invalid_charge/);
  await db.query("ALTER TABLE territory_private.combat_operations_v1 ADD CONSTRAINT simulate_failure CHECK (false)");
  await assert.rejects(drink(a,0),/simulate_failure/);
  assert.deepEqual(await snapshot(),confirmed);
  await db.query('ALTER TABLE territory_private.combat_operations_v1 DROP CONSTRAINT simulate_failure');
  const ids=[randomUUID(),randomUUID()];
  const race=await Promise.allSettled([drink(a,0,ids[0]),drink(b,0,ids[1])]);
  const winner=race.findIndex(r=>r.status==='fulfilled');
  assert(winner>=0);
  assert.match(race[1-winner].reason.message,/combat_revision_conflict/);
  await a.end();
  a=await player(owner);
  assert.deepEqual(await drink(a,0,ids[winner]),race[winner].value);
  await assert.rejects(drink(a,1,ids[winner]),/combat_operation_reused/);
  const after=await snapshot();
  assert.equal(after.state.actors.hero.stats.hp,20);
  assert.equal(after.game_state.belt[0].qty,4);
  assert.equal(after.uses,1);
  for(const key of ['belt','inventory']) {
    await assert.rejects(db.query('UPDATE public.players SET game_state=jsonb_set(game_state,$1,$2) WHERE id=$3',
      [[key],JSON.stringify([]),owner]),/classic_stock_conflict/);
  }
  assert.deepEqual(await snapshot(),after);
  const same=randomUUID();
  const retries=await Promise.all([drink(a,1,same),drink(b,1,same)]);
  assert.deepEqual(retries[0],retries[1]);
  for(let revision=2;revision<5;revision++) await drink(a,revision);
  const final=await snapshot();
  assert.equal(final.state.actors.hero.stats.hp,60);
  assert.equal(final.game_state.belt[0],null);
  assert.equal(final.uses,5);
  assert.deepEqual(final.game_state.inventory,before.game_state.inventory);
  await assert.rejects(drink(b,5,randomUUID(),1,'split'),/classic_charge_limit/);
  assert.deepEqual(await snapshot(),final);
  assert.equal(final.game_state.xp,42);
  assert.deepEqual(final.game_state.loot,['reward']);
  assert.deepEqual(await drink(b,0,ids[winner]),race[winner].value);
  assert.deepEqual(await snapshot(),final);
  // A second encounter uses a different attested belt, with a permanent attack buff.
  await db.query("UPDATE territory_private.combat_sessions_v1 SET state=jsonb_set(state,'{status}',to_jsonb('enemy_won'::text))");
  const stage=randomUUID();
  const buff=[{...item,type:'elixir',qty:1,effect:{stat:'attack',value:7,duration:'battle'}},null,null,null,null,null,null];
  await db.query('UPDATE territory_private.classic_stock_v1 SET belt=$1',[JSON.stringify(buff)]);
  await db.query("UPDATE public.players SET game_state=jsonb_set(game_state,'{belt}',$1) WHERE id=$2",[JSON.stringify(buff),owner]);
  await db.query(`INSERT INTO territory_private.combat_encounters_v1(encounter_id,mode,stage,enabled,approval_reference)
    VALUES('territory_v1_stage_1','pve',1,true,'fixture')`);
  await db.query(`INSERT INTO territory_private.combat_sessions_v1(session_id,player_id,encounter_id,state,cursor_ms)
    VALUES($1,$2,'territory_v1_stage_1',$3,floor(extract(epoch FROM clock_timestamp())*1000))`,[stage,owner,state]);
  const boosted=await drink(a,0,randomUUID(),0,'batch',stage);
  assert.equal(boosted.state.actors.hero.stats.attack,17);
  assert.equal(boosted.belt[0],null);
  const resumed=await one("SELECT public.territory_combat_context_v1($1,$2) AS context",
    [owner,{action:'resume',sessionId:stage}]);
  assert.deepEqual(resumed.context.session.state,boosted.state);
  console.log('PASS #466 PG17: owner, locked slot, rollback, concurrent sessions, replay after reconnect, legacy save, five-dose cap');
} finally {
  await Promise.all([db,a,b,stranger].filter(Boolean).map(c=>c.end()));
}
