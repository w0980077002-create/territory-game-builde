/** Destructive fixture for a disposable PostgreSQL database. Never point at production. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { adventureEdge } from './fixtures/adventure-edge.mjs';

const connection = process.env.ADVENTURE_TEST_DATABASE_URL;
const target = connection ? new URL(connection) : null;
if (!target || !['postgres:', 'postgresql:'].includes(target.protocol)
  || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
  || !['/territory_adventure_ci','/territory_adventure_clone_ci'].includes(target.pathname) || target.search || target.hash) {
  throw new Error('ADVENTURE_TEST_DATABASE_URL must identify local disposable territory_adventure_ci');
}
const isClone = target.pathname === '/territory_adventure_clone_ci';
const runeCave = process.env.RUNE_CAVE_TEST === '1';
const run = promisify(execFile);
async function sql(statement, app = 'adventure-ci') {
  try {
    const { stdout } = await run('psql', ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-d', connection, '-c', statement],
      { env: { ...process.env, PGAPPNAME: app }, maxBuffer: 4 * 1024 * 1024 });
    return stdout.trim();
  } catch (e) { throw new Error(String(e.stderr || e.message)); }
}
async function file(path) {
  await run('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', connection, '-f', path], { env: process.env, maxBuffer: 4 * 1024 * 1024 });
}
const quote = x => "'" + String(x).replaceAll("'", "''") + "'";
const json = x => `${quote(JSON.stringify(x))}::jsonb`;
const scalar = async statement => JSON.parse(await sql(statement));
const player = '10000000-0000-4000-8000-000000000001';
const loser = '10000000-0000-4000-8000-000000000002';
const noLevel = '10000000-0000-4000-8000-000000000003';
const op = n => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const fighter = { stats: { hp: 1000, maxHp: 1000, attack: 100, defense: 4, critChance: 0, dodgeChance: 0, blockChance: 0 }, ownership: { heroLevel: 1, skills: {}, runes: {}, passives: {} }, loadout: { skills: [], passives: [] } };
const weak = { ...fighter, stats: { ...fighter.stats, hp: 1, maxHp: 1, attack: 1 } };
const enemy = { ...fighter, stats: { ...fighter.stats, hp: runeCave ? 101 : 10, maxHp: runeCave ? 101 : 10, attack: 1 } };
const rules = { stepMs: 10, maxDurationMs: 10000, approachMs: 20, attackIntervalMs: 200, basicWindupMs: 20, basicMultiplier: 1, defenseFactor: 0.5, magicDefenseFactor: 0.2, minimumDamage: 1, critMultiplier: 2, blockMultiplier: 0, maxEnergy: 100, initialEnergy: 100, energyPerSecond: 0, modeDamageMultiplier: { pve: 1, boss: 1, pvp: 1 } };
const save = { player: { gold: 50, xp: 90, level: 1, xpToNext: 100, maxEnergy: 20, stats: { hp: 100, maxHp: 100, attack: 20, defense: 5 }, equipped: { weapon: { id: 'old' } } }, inventory: [{ id: 'old' }], battleStones: 10, vip: 7, redGems: 45, achievements: [{ id: 'old' }] };
const noLevelSave = structuredClone(save); noLevelSave.player.xp = 0; noLevelSave.battleStones = 0;

// Refuse to reuse any database that already contains application data.
assert.equal(await sql("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p')"), '0', 'test database must be empty');
await sql(`DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF; END $$;
 CREATE SCHEMA auth;
 CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('request.test_uid',true),'')::uuid $$;
 CREATE TABLE public.players(id uuid PRIMARY KEY,banned boolean DEFAULT false,game_state jsonb,gold integer,gems integer,xp integer,level integer,max_energy integer,updated_at timestamptz DEFAULT clock_timestamp());
 CREATE FUNCTION public.test_touch_player() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at:=clock_timestamp(); RETURN NEW; END $$;
 CREATE TRIGGER test_player_timestamp BEFORE UPDATE ON public.players FOR EACH ROW EXECUTE FUNCTION public.test_touch_player();
 GRANT SELECT,UPDATE ON public.players TO service_role;
 INSERT INTO public.players(id,game_state,gold,gems,xp,level,max_energy) VALUES
 (${quote(player)},${json(save)},50,9,90,1,20),(${quote(loser)},${json(save)},50,9,90,1,20),
 (${quote(noLevel)},${json(noLevelSave)},50,9,0,1,20);`);
for (const path of ['supabase/staged/territory_v1_combat_completion.sql', 'supabase/staged/territory_v1_adventure_settlement.sql', 'supabase/staged/territory_v1_combat_profiles_reconciliation.sql', 'supabase/staged/territory_dark_stones_20261030.sql', 'supabase/staged/territory_v1_adventure_cutover_mode.sql', 'supabase/staged/territory_v1_adventure_cached_client_guard_v2.sql', 'supabase/staged/territory_v1_adventure_in_game_gate_v3.sql']) await file(path);
if (isClone) {
 // Live-equivalent function baseline, synthetic schema/data. The guarded patch
 // validates exact pg_get_functiondef hashes before changing any function.
 await sql(`DROP TABLE territory_private.cave_canary_v1;
   ALTER TABLE territory_private.combat_config_v1 DROP COLUMN starts_enabled, DROP COLUMN canary_only;`);
 await file('scripts/fixtures/c1-live-function-baseline.sql');
 await file('supabase/staged/territory_c1_live_guarded_patch_DRAFT_20261031.sql');
 assert.equal(await sql('SELECT starts_enabled OR NOT canary_only FROM territory_private.combat_config_v1 WHERE id'), 'f');
 await assert.rejects(file('supabase/staged/territory_c1_live_guarded_patch_DRAFT_20261031.sql'),/C1 live drift/);
 await sql('UPDATE territory_private.combat_config_v1 SET starts_enabled=true,canary_only=false WHERE id');
}
// The clone fixture verifies exact historical C1 function digests. Patch the
// disposable normal-mode database, never modify the historical rollback canary.
if (!isClone) {
 await file('supabase/staged/territory_cave_stone_refund_on_defeat_20261106.sql');
 await file('supabase/staged/territory_cave_stone_refund_on_defeat_20261106.sql'); // idempotent
}
if (runeCave) {
 for (const path of ['supabase/staged/territory_rune_slots_v1.sql','supabase/staged/territory_rune_battle_snapshot_v1.sql','supabase/staged/territory_rune_effects_v1.sql','supabase/staged/territory_rune_cave_integration_v1.sql']) await file(path);
 assert.equal(await sql('SELECT enabled FROM territory_private.rune_cave_config_v1'),'f');
 await sql(`SET ROLE service_role; SELECT public.territory_runes_admin_set_level_v1(${quote(player)},'axe_storm_r1',3,${quote(op(100))},'synthetic cave test')`);
 const slots=Array.from({length:15},(_,i)=>({slotId:`rune_slot_${String(i+1).padStart(2,'0')}`,runeId:i===1?'axe_storm_r1':null}));
 await sql(`SET ROLE authenticated; SET request.test_uid=${quote(player)}; SELECT public.territory_runes_save_v1(${quote(op(101))},0,${json(slots)})`);
 await sql('UPDATE territory_private.rune_cave_config_v1 SET enabled=true');
}
assert.deepEqual(await scalar(`SELECT game_state FROM public.players WHERE id=${quote(player)}`), save, 'installation leaves the old save untouched');
await sql(`INSERT INTO territory_private.combat_profile_attestations_v1(player_id,source_game_state,source_player_level,fighter,equipped_item_ids,legacy_equipped_ids,evidence_reference,reviewed_by)
 VALUES (${quote(player)},${json(save)},1,${json(fighter)},'{}',ARRAY['old']::text[],'synthetic evidence','test reviewer'),
 (${quote(loser)},${json(save)},1,${json(weak)},'{}',ARRAY['old']::text[],'synthetic evidence','test reviewer'),
 (${quote(noLevel)},${json(noLevelSave)},1,${json(fighter)},'{}',ARRAY['old']::text[],'synthetic evidence','test reviewer');`);
const prepared = await scalar(`SET ROLE service_role; SELECT public.territory_combat_prepare_profile_v1(${quote(player)})`);
assert.equal(prepared.status, 'ready');
assert.equal((await scalar(`SET ROLE service_role; SELECT public.territory_combat_prepare_profile_v1(${quote(loser)})`)).status, 'ready');
assert.equal((await scalar(`SET ROLE service_role; SELECT public.territory_combat_prepare_profile_v1(${quote(noLevel)})`)).status, 'ready');
await sql(`INSERT INTO territory_private.combat_encounters_v1(encounter_id,mode,stage,enemy,enabled,approval_reference)
 VALUES ('s1','pve',1,${json(enemy)},true,'synthetic'),('s2','pve',2,${json(enemy)},true,'synthetic');
 INSERT INTO territory_private.adventure_rewards_v1(stage,encounter_id,enabled,gold,xp,approval_reference)
 VALUES (1,'s1',true,15,20,'synthetic'),(2,'s2',true,15,20,'synthetic');
 UPDATE territory_private.combat_config_v1 SET catalog=${json({skills:[],runes:[],passives:[]})},rules=${json(rules)},enabled=true,settlement_ready=true,approval_reference='synthetic';`);
// The new authenticated cutover route is disabled per-account until both
// the reviewed profile and enabled stage exist.
assert.deepEqual(await scalar(`SET ROLE authenticated; SET request.test_uid=${quote(player)}; SELECT public.territory_adventure_mode_v1()`), {enabled:false}, 'Old cached Telegram clients must remain on legacy');
assert.deepEqual(await scalar(`SET ROLE authenticated; SET request.test_uid=${quote(player)}; SELECT public.territory_adventure_mode_v2(true)`), {enabled:true}, 'Updated canary client can enter verified server stage');
assert.deepEqual(await scalar(`SET ROLE authenticated; SET request.test_uid=${quote(player)}; SELECT public.territory_adventure_mode_v2(false)`), {enabled:false}, 'No opt-in remains legacy');
assert.deepEqual(await scalar(`SET ROLE authenticated; SET request.test_uid=${quote(player)}; SELECT public.territory_adventure_mode_v3()`), {enabled:true},
  'All authenticated players with verified profiles can enter the normal game campaign');
assert.deepEqual(await scalar(`SET ROLE authenticated; SET request.test_uid=''; SELECT public.territory_adventure_mode_v3()`), {enabled:false},
  'Unidentified clients never receive server campaign readiness');
const built = await build({ entryPoints: ['src/game/combatV1/service.ts'], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' });
const { executeCombatCommand } = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
const invocation = (name, args) => `public.${name}(${args.map((x, i) => i === 0 ? `${quote(x)}::uuid` : json(x)).join(',')})`;
const repo = {
  async context(p, c) { return scalar(`SET ROLE service_role; SELECT ${invocation('territory_combat_context_v1', [p,c])}`); },
  async commit(p, c, x, r) { return scalar(`SET ROLE service_role; SELECT ${invocation('territory_combat_commit_v1', [p,c,x,r])}`); },
};
const execute = (p,c,repository=repo) => executeCombatCommand(repository,p,c,() => 12);
if (runeCave) {
 await sql(`DELETE FROM territory_private.rune_ownership_v1 WHERE player_id=${quote(player)} AND rune_id='axe_storm_r1'`);
 await assert.rejects(execute(player,{action:'start',operationId:op(105),encounterId:'s1',control:'auto'}),/rune_battle_unverified_ownership/);
 assert.equal(await sql(`SELECT count(*) FROM territory_private.combat_sessions_v1 WHERE player_id=${quote(player)}`),'0');
 assert.equal(await sql(`SELECT count(*) FROM territory_private.dark_stones_v1 WHERE player_id=${quote(player)}`),'0');
 assert.equal(await sql(`SELECT count(*) FROM territory_private.rune_battle_snapshots_v1 WHERE player_id=${quote(player)}`),'0');
 await sql(`SET ROLE service_role; SELECT public.territory_runes_admin_set_level_v1(${quote(player)},'axe_storm_r1',3,${quote(op(106))},'synthetic cave test')`);
}
await assert.rejects(execute(player,{action:'start',operationId:op(1),encounterId:'s2',control:'auto'}), /adventure_stage_locked/);
const startCommand={action:'start',operationId:op(2),encounterId:'s1',control:'auto'};
const [start,startReplay]=await Promise.all([execute(player,startCommand),execute(player,startCommand)]);
assert.deepEqual(startReplay,start,'two devices replay one start UUID');
if (runeCave) {
 assert.equal(start.state.input.serverRuneEffects.battleId,start.session_id);
 assert.equal(start.state.input.serverRuneEffects.damage_bonus_bp,300);
 const empty=Array.from({length:15},(_,i)=>({slotId:`rune_slot_${String(i+1).padStart(2,'0')}`,runeId:null}));
 await sql(`SET ROLE authenticated; SET request.test_uid=${quote(player)}; SELECT public.territory_runes_save_v1(${quote(op(102))},1,${json(empty)})`);
 await sql(`SET ROLE service_role; SELECT public.territory_runes_admin_set_level_v1(${quote(player)},'axe_storm_r1',0,${quote(op(103))},'synthetic cave test')`);
 assert.deepEqual((await execute(player,{action:'resume',sessionId:start.session_id})).state.input.serverRuneEffects,start.state.input.serverRuneEffects);
}
assert.equal(start.start_save.battle_stones,10);
assert.equal(await sql(`SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=${quote(player)}`),'4');
assert.equal((await scalar(`SELECT game_state FROM public.players WHERE id=${quote(player)}`)).battleStones,10);
assert.deepEqual(await execute(player,{action:'start',operationId:op(2),encounterId:'s1',control:'auto'}),start);
await assert.rejects(execute(player,{action:'start',operationId:op(12),encounterId:'s1',control:'auto'}),/combat_active_session_exists/);
await sql(`UPDATE territory_private.combat_sessions_v1 SET cursor_ms=cursor_ms-1000 WHERE session_id=${quote(start.session_id)};
 UPDATE territory_private.adventure_rewards_v1 SET items='[{"id":"unapproved"}]' WHERE stage=1;`);
const cmd = {action:'advance',operationId:op(3),sessionId:start.session_id,revision:0};
await assert.rejects(execute(player,cmd), /adventure_reward_not_ready/);
assert.equal(await sql(`SELECT revision FROM territory_private.combat_sessions_v1 WHERE session_id=${quote(start.session_id)}`), '0', 'failed settlement rolls back the terminal combat update');
await sql("UPDATE territory_private.adventure_rewards_v1 SET items='[]' WHERE stage=1");

// Compute both moves from the same authoritative revision, then run commits on
// two simultaneous psql connections. The first holds the player row long enough
// to observe the second blocked on a PostgreSQL lock.
const contextA = await repo.context(player,cmd);
const cmdB = {...cmd,operationId:op(4)};
const contextB = await repo.context(player,cmdB);
let releaseA;
const firstHasLock = new Promise(resolve => { releaseA=resolve; });
async function waitFor(query) {
  for (let n=0;n<100;n++) {
    if (await sql(query) === '1') return;
    await new Promise(resolve => setTimeout(resolve,50));
  }
  throw new Error('concurrent PostgreSQL sessions did not reach expected state');
}
const concurrentRepo = {
  async context(_p,c) { return c.operationId===cmd.operationId ? contextA : contextB; },
  async commit(p,c,x,r) {
    const call = invocation('territory_combat_commit_v1',[p,c,x,r]);
    if (c.operationId===cmd.operationId) {
      const pending = sql(`BEGIN; SET LOCAL ROLE service_role; DO $$ BEGIN PERFORM 1 FROM public.players WHERE id=${quote(p)} FOR UPDATE; PERFORM pg_sleep(8); END $$; SELECT ${call}; COMMIT`, 'adventure-lock-holder');
      await waitFor("SELECT count(*) FROM pg_stat_activity WHERE application_name='adventure-lock-holder' AND wait_event='PgSleep'");
      releaseA();
      return JSON.parse(await pending);
    }
    await firstHasLock;
    const pending = sql(`BEGIN; SET LOCAL ROLE service_role; SELECT ${call}; COMMIT`, 'adventure-lock-waiter');
    await waitFor("SELECT count(*) FROM pg_stat_activity WHERE application_name='adventure-lock-waiter' AND wait_event_type='Lock'");
    return JSON.parse(await pending);
  },
};
const attempts=await Promise.allSettled([execute(player,cmd,concurrentRepo),execute(player,cmdB,concurrentRepo)]);
assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1);
assert.equal(attempts.filter(x=>x.status==='rejected').length,1);
assert.match(String(attempts.find(x=>x.status==='rejected').reason),/combat_revision_conflict/);
const won=attempts.find(x=>x.status==='fulfilled').value;
assert.equal(won.state.status,'hero_won'); assert.equal(won.settlement.reward.gold,15); assert.equal(won.settlement.reward.xp,20);
if (!isClone) assert.equal(won.settlement.dark_stone_refunded,false,'victory consumes one entry stone');
if (runeCave) assert.ok(won.events.some(e=>e.actor==='hero' && e.type==='impact' && e.value===101),'rune effect changes actual server damage');
assert.equal(won.settlement.unlocked_stage,2);
assert.deepEqual(await execute(player,cmd),won, 'retry must return the committed receipt');
assert.deepEqual((await execute(player,{action:'resume',sessionId:start.session_id})).settlement,won.settlement);
const row=await scalar(`SELECT row_to_json(p) FROM public.players p WHERE id=${quote(player)}`);
assert.equal(row.gold,65); assert.equal(row.xp,10); assert.equal(row.level,2);
assert.deepEqual(row.game_state.inventory,save.inventory); assert.deepEqual(row.game_state.player.equipped,save.player.equipped);
assert.equal(row.game_state.vip,7); assert.equal(row.game_state.redGems,45); assert.deepEqual(row.game_state.achievements,save.achievements);
assert.equal(await sql(`SELECT count(*) FROM territory_private.adventure_settlements_v1 WHERE session_id=${quote(start.session_id)}`),'1');
const progressAs = id => scalar(`SET ROLE authenticated; SET request.test_uid=${quote(id)}; SELECT public.territory_adventure_progress_v1()`);
const progress=await progressAs(player);
assert.deepEqual(progress,{completed_stage:1,unlocked_stage:2,dark_stones:4,active_session_id:null});
const next=await execute(player,{action:'start',operationId:op(7),encounterId:'s2',control:'auto'});
assert.equal(next.state.input.stage,2,'next stage starts immediately after level-up');
const profile=await scalar(`SELECT fighter FROM territory_private.combat_profiles_v1 WHERE player_id=${quote(player)}`);
assert.equal(profile.ownership.heroLevel,2); assert.equal(profile.stats.attack,105); assert.equal(profile.stats.maxHp,1020);
// Same operation UUIDs across two accounts. A second token for A models a
// reconnect. No identity from the command body may reach either service RPC.
const beforeEdge = await scalar(`SELECT row_to_json(p) FROM public.players p WHERE id=${quote(player)}`);
const edge = await adventureEdge(repo, new Map([
  ['a', {id:player}], ['a2', {id:player}], ['b', {id:noLevel}],
  ['rejected', {id:player, error:new Error('synthetic Auth failure')}],
]));
// Auth errors must win even if getUser also returns the real fixture owner.
// Cover both the separate prepare branch and replay of a committed receipt.
for (const command of [{action:'prepare'}, cmd]) {
  assert.deepEqual(await edge('rejected', command, 401), {error:'combat_auth_required'});
}
console.log('PASS #125 Auth error with non-null user denies prepare and replay before any RPC');
for (const token of [null, 'unknown']) {
  assert.deepEqual(await edge(token, cmd, 401), {error:'combat_auth_required'});
}
assert.deepEqual(await edge('b', {...cmd, playerId:player}, 409), {error:'combat_invalid_command'});
assert.deepEqual(await edge('a2', cmd), won);
assert.deepEqual(await edge('b', cmd, 409), {error:'combat_session_not_found'});
assert.deepEqual(await edge('b', {action:'resume',sessionId:start.session_id}, 409), {error:'combat_session_not_found'});
assert.deepEqual(await edge('a', startCommand), start);
const noLevelStart=await edge('b', startCommand);
assert.notEqual(noLevelStart.session_id, start.session_id);
assert.equal((await progressAs(player)).active_session_id, next.session_id);
assert.equal((await progressAs(noLevel)).active_session_id, noLevelStart.session_id);
await assert.rejects(sql(`SET ROLE authenticated; SET request.test_uid=${quote(noLevel)};
 SELECT public.territory_combat_context_v1(${quote(player)},${json(cmd)})`), /permission denied/);
await assert.rejects(sql(`SET ROLE authenticated; SET request.test_uid=${quote(noLevel)};
 SELECT receipt FROM territory_private.combat_operations_v1`), /permission denied/);
assert.deepEqual(await edge('b', startCommand), noLevelStart);
assert.deepEqual(await edge('a', {action:'resume',sessionId:noLevelStart.session_id}, 409), {error:'combat_session_not_found'});
assert.equal((await edge('b', {action:'resume',sessionId:noLevelStart.session_id})).session_id,noLevelStart.session_id);
assert.equal(noLevelStart.start_save.battle_stones,0,'Cave does not require ordinary stones');
assert.equal(await sql(`SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=${quote(noLevel)}`),'4');
await sql(`UPDATE territory_private.combat_sessions_v1 SET cursor_ms=cursor_ms-1000 WHERE session_id=${quote(noLevelStart.session_id)}`);
const otherCommand={...cmd,sessionId:noLevelStart.session_id};
const noLevelWin=await edge('b',otherCommand);
assert.deepEqual(await edge('b',otherCommand),noLevelWin);
assert.deepEqual(await edge('b',cmd,409),{error:'combat_operation_reused'});
assert.deepEqual(await edge('a2',cmd),won);
assert.deepEqual(await scalar(`SELECT row_to_json(p) FROM public.players p WHERE id=${quote(player)}`),beforeEdge);
assert.equal(await sql(`SELECT count(*) FROM territory_private.adventure_settlements_v1
  WHERE session_id IN (${quote(start.session_id)},${quote(noLevelStart.session_id)})`),'2');
console.log('PASS #125 C1 Edge + PG17: synthetic Auth, two subjects, shared operation IDs, reconnect, isolated receipts');
assert.equal(noLevelWin.settlement.game_state.player.level,1);
const noLevelNext=await execute(noLevel,{action:'start',operationId:op(10),encounterId:'s2',control:'auto'});
assert.equal(noLevelNext.state.input.stage,2,'next stage starts immediately without level-up');
await sql(`UPDATE public.players SET game_state=jsonb_set(game_state,'{player,equipped,weapon,id}','"tampered"') WHERE id=${quote(noLevel)};
 UPDATE territory_private.combat_sessions_v1 SET cursor_ms=cursor_ms-1000 WHERE session_id=${quote(noLevelNext.session_id)}`);
const finishChanged={action:'advance',operationId:op(11),sessionId:noLevelNext.session_id,revision:0};
const changedWin=await execute(noLevel,finishChanged);
assert.equal(changedWin.state.status,'hero_won');
assert.equal(changedWin.settlement.game_state.player.equipped.weapon.id,'tampered');
assert.equal(changedWin.settlement.wallet_gold,80);
assert.deepEqual(await execute(noLevel,finishChanged),changedWin,'replayed receipt cannot duplicate payout');
assert.equal(await sql(`SELECT count(*) FROM territory_private.adventure_settlements_v1 WHERE session_id=${quote(noLevelNext.session_id)}`),'1');
assert.equal((await scalar(`SELECT projection FROM territory_private.combat_profile_sources_v1 WHERE player_id=${quote(noLevel)}`)).equipped.weapon.id,'old');
assert.equal(await sql(`SELECT territory_private.combat_profile_is_current_v1(${quote(noLevel)})`),'f');
await assert.rejects(execute(noLevel,{action:'start',operationId:op(13),encounterId:'s2',control:'auto'}),/combat_profile_needs_reconciliation/);
// The second synthetic player loses a genuine engine fight; no win reward is paid.
const strongEnemy={...fighter,stats:{...fighter.stats,attack:1000}};
await sql(`UPDATE territory_private.combat_encounters_v1 SET enemy=${json(strongEnemy)} WHERE encounter_id='s1'`);
const lostStart=await execute(loser,{action:'start',operationId:op(5),encounterId:'s1',control:'auto'});
await sql(`UPDATE territory_private.combat_sessions_v1 SET cursor_ms=cursor_ms-1000 WHERE session_id=${quote(lostStart.session_id)}`);
const lost=await execute(loser,{action:'advance',operationId:op(6),sessionId:lostStart.session_id,revision:0});
assert.equal(lost.state.status,'enemy_won'); assert.equal(lost.settlement.reward.gold,0); assert.equal(lost.settlement.reward.xp,0);
if (!isClone) {
 assert.equal(lost.settlement.dark_stone_refunded,true,'defeat returns entry stone in durable receipt');
 assert.equal(await sql(`SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=${quote(loser)}`),'5','defeat refunds the stone charged at start');
 assert.deepEqual((await execute(loser,{action:'resume',sessionId:lostStart.session_id})).settlement,lost.settlement);
 assert.equal(await sql(`SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=${quote(loser)}`),'5','retry cannot duplicate refund');

}
assert.deepEqual(await scalar(`SELECT game_state FROM public.players WHERE id=${quote(loser)}`),save,'a defeat grants no gold/XP');
// A real zero balance must reject before creating any new session/receipt.
await sql(`UPDATE territory_private.dark_stones_v1 SET balance=0 WHERE player_id=${quote(loser)}`);
const depletedBefore=await scalar(`SELECT game_state FROM public.players WHERE id=${quote(loser)}`);
await assert.rejects(execute(loser,{action:'start',operationId:op(20),encounterId:'s1',control:'auto'}),/combat_no_dark_stones/);
assert.deepEqual(await scalar(`SELECT game_state FROM public.players WHERE id=${quote(loser)}`),depletedBefore);
assert.equal(await sql(`SELECT count(*) FROM territory_private.combat_operations_v1 WHERE player_id=${quote(loser)} AND operation_id=${quote(op(20))}`),'0');
await sql(`UPDATE territory_private.dark_stones_v1 SET balance=4 WHERE player_id=${quote(loser)}`);

// Install the staged cave wallet/RPC against this disposable PG17 database.
// The unique partial index is the invariant that lets the RPC return one ID.
// Dark Stone RPC was installed before starting any fixture fights.
assert.equal((await progressAs(player)).active_session_id,next.session_id, 'owner can recover active session after device loss');
assert.equal((await progressAs(noLevel)).active_session_id,null, 'finished session is not active');
assert.equal((await progressAs(loser)).active_session_id,null, 'another player cannot see the active ID');
await assert.rejects(execute(noLevel,{action:'resume',sessionId:next.session_id}),/combat_session_not_found/);
await assert.rejects(execute(player,{action:'resume',sessionId:'30000000-0000-4000-8000-000000000099'}),/combat_session_not_found/);
await assert.rejects(sql(`INSERT INTO territory_private.combat_sessions_v1(player_id,encounter_id,state,cursor_ms)
 SELECT player_id,encounter_id,state #- '{input,serverRuneEffects}',cursor_ms FROM territory_private.combat_sessions_v1 WHERE session_id=${quote(next.session_id)}`),/combat_one_active_session_v1/);
assert.equal(await sql(`SELECT count(*) FROM territory_private.combat_sessions_v1 WHERE player_id=${quote(player)} AND state->>'status'='fighting'`),'1');
// A server-side start-only gate must drain active fights and preserve receipts.
await sql('UPDATE territory_private.combat_config_v1 SET starts_enabled=false WHERE id=true');
const stonesBefore=await sql(`SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=${quote(loser)}`);
await assert.rejects(execute(loser,{action:'start',operationId:op(14),encounterId:'s1',control:'auto'}),/combat_starts_paused/);
assert.equal(await sql(`SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=${quote(loser)}`),stonesBefore, 'paused start never debits');
assert.deepEqual(await execute(player,{action:'start',operationId:op(7),encounterId:'s2',control:'auto'}),next,'old start receipt remains replayable');
assert.equal((await execute(player,{action:'resume',sessionId:next.session_id})).state.status,'fighting');
await sql(`UPDATE territory_private.combat_sessions_v1 SET cursor_ms=cursor_ms-1000 WHERE session_id=${quote(next.session_id)}`);
const drained=await execute(player,{action:'advance',operationId:op(15),sessionId:next.session_id,revision:0});
assert.equal(drained.state.status,'hero_won');
assert.deepEqual(await execute(player,{action:'advance',operationId:op(15),sessionId:next.session_id,revision:0}),drained);
assert.equal(await sql(`SELECT count(*) FROM territory_private.adventure_settlements_v1 WHERE session_id=${quote(next.session_id)}`),'1');
await sql('UPDATE territory_private.combat_config_v1 SET starts_enabled=true,canary_only=true WHERE id=true');
await assert.rejects(execute(player,{action:'start',operationId:op(16),encounterId:'s1',control:'auto'}),/combat_canary_not_allowed/);
await assert.rejects(sql(`SET ROLE authenticated; INSERT INTO territory_private.cave_canary_v1 VALUES(${quote(player)},'forged')`),/permission denied/);
await sql(`INSERT INTO territory_private.cave_canary_v1 VALUES(${quote(loser)},'synthetic case')`);
const canaryBefore=Number(await sql(`SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=${quote(loser)}`));
const canaryCmd={action:'start',operationId:op(17),encounterId:'s1',control:'auto'};
const canaryStart=await execute(loser,canaryCmd);
assert.deepEqual(await execute(loser,canaryCmd),canaryStart);
assert.equal(Number(await sql(`SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=${quote(loser)}`)),canaryBefore-1);
if (isClone) {
 await file('supabase/staged/territory_c1_pause_new_starts_DRAFT_20261031.sql');
 await assert.rejects(file('supabase/staged/territory_c1_restore_functions_DRAFT_20261031.sql'),/requires drained sessions/);
} else await sql('UPDATE territory_private.combat_config_v1 SET starts_enabled=false WHERE id=true');
assert.equal((await execute(loser,{action:'resume',sessionId:canaryStart.session_id})).state.status,'fighting');
await sql(`UPDATE territory_private.combat_sessions_v1 SET cursor_ms=cursor_ms-1000 WHERE session_id=${quote(canaryStart.session_id)}`);
const canaryFinish={action:'advance',operationId:op(18),sessionId:canaryStart.session_id,revision:0};
const canaryResult=await execute(loser,canaryFinish);
assert.equal(canaryResult.state.status,'enemy_won');
assert.deepEqual(await execute(loser,canaryFinish),canaryResult);
if (!isClone) {
 assert.equal(Number(await sql(`SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=${quote(loser)}`)),canaryBefore,'canary defeat returns entry stone');
 assert.equal(canaryResult.settlement.dark_stone_refunded,true);
 assert.deepEqual((await execute(loser,{action:'resume',sessionId:canaryStart.session_id})).settlement,canaryResult.settlement);
 assert.equal(Number(await sql(`SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=${quote(loser)}`)),canaryBefore,'canary replay cannot duplicate refund');

} else assert.equal(Number(await sql(`SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=${quote(loser)}`)),canaryBefore-1,'historical clone preserves pre-refund semantics');
// Eight individually stale owners simulate accounts that never called prepare.
// Clone only synthetic fixture records, never production data.
for (let i=1;i<=8;i++) {
 const id=`40000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
 await sql(`INSERT INTO public.players(id,banned,game_state,gold,gems,xp,level,max_energy,updated_at)
  SELECT ${quote(id)},banned,game_state,gold,gems,xp,level,max_energy,updated_at FROM public.players WHERE id=${quote(player)};
  WITH a AS (INSERT INTO territory_private.combat_profile_attestations_v1(player_id,source_game_state,source_player_level,fighter,equipped_item_ids,legacy_equipped_ids,evidence_reference,reviewed_by)
    SELECT ${quote(id)},a.source_game_state,a.source_player_level,a.fighter,a.equipped_item_ids,a.legacy_equipped_ids,'synthetic evidence','reviewer'
    FROM territory_private.combat_profile_sources_v1 src JOIN territory_private.combat_profile_attestations_v1 a ON a.attestation_id=src.attestation_id WHERE src.player_id=${quote(player)} RETURNING attestation_id)
  INSERT INTO territory_private.combat_profiles_v1(player_id,version,verified,fighter,equipped_item_ids,legacy_equipped_ids,approval_reference)
    SELECT ${quote(id)},h.version,h.verified,h.fighter,h.equipped_item_ids,h.legacy_equipped_ids,a.attestation_id::text FROM territory_private.combat_profiles_v1 h CROSS JOIN a WHERE h.player_id=${quote(player)};
  INSERT INTO territory_private.combat_profile_sources_v1(player_id,attestation_id,projection,fighter)
    SELECT ${quote(id)},h.approval_reference::uuid,src.projection,src.fighter FROM territory_private.combat_profile_sources_v1 src JOIN territory_private.combat_profiles_v1 h ON h.player_id=${quote(id)} WHERE src.player_id=${quote(player)};
  UPDATE public.players SET game_state=jsonb_set(game_state,'{player,equipped,weapon,id}','"stale"') WHERE id=${quote(id)};`);
 assert.equal((await scalar(`SET ROLE service_role; SELECT territory_private.detect_combat_profile_v1(${quote(id)})`)).status,'reconciliation_required');
 assert.equal((await scalar(`SET ROLE service_role; SELECT territory_private.detect_combat_profile_v1(${quote(id)})`)).status,'reconciliation_required');
}
assert.equal(await sql("SELECT count(*) FROM territory_private.combat_profile_reconciliation_v1 WHERE player_id::text LIKE '40000000-%'"),'8');
await assert.rejects(sql(`SET ROLE authenticated; SELECT territory_private.detect_combat_profile_v1(${quote(player)})`),/permission denied/);
if (isClone) {
 const beforeRollback=await scalar(`SELECT jsonb_build_object('players',(SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM public.players p),'wallets',(SELECT jsonb_agg(to_jsonb(w) ORDER BY player_id) FROM territory_private.dark_stones_v1 w),'receipts',(SELECT count(*) FROM territory_private.adventure_settlements_v1),'operations',(SELECT count(*) FROM territory_private.combat_operations_v1))`);
 await file('supabase/staged/territory_c1_restore_functions_DRAFT_20261031.sql');
 assert.deepEqual(await scalar(`SELECT jsonb_build_object('players',(SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM public.players p),'wallets',(SELECT jsonb_agg(to_jsonb(w) ORDER BY player_id) FROM territory_private.dark_stones_v1 w),'receipts',(SELECT count(*) FROM territory_private.adventure_settlements_v1),'operations',(SELECT count(*) FROM territory_private.combat_operations_v1))`),beforeRollback);
 assert.deepEqual(await execute(loser,canaryFinish),canaryResult, 'terminal receipt replay survives phase B');
 assert.equal((await execute(loser,{action:'resume',sessionId:canaryStart.session_id})).state.status,'enemy_won');
 await assert.rejects(execute(loser,{action:'start',operationId:op(19),encounterId:'s1',control:'auto'}),/combat_not_enabled/);
 await assert.rejects(file('supabase/staged/territory_c1_restore_functions_DRAFT_20261031.sql'),/refuses changed functions/);
}
console.log('PostgreSQL 17 PASS: owner-scoped recovery, unique active session, reviewed synthetic profile, locked stages, engine victory/loss, rollback and retry, durable receipts, preserved save and real concurrent lock contention.');

// The new client PvE bridge shares the existing progress/wallet; exercise its
// row locks with independent PostgreSQL connections, beyond serialized PGlite.
await file('supabase/staged/territory_cave_client_pve_v1.sql');
const cavePlayer = '60000000-0000-4000-8000-000000000001';
await sql(`INSERT INTO public.players(id,banned,game_state,gold,gems,xp,level,max_energy)
  SELECT ${quote(cavePlayer)},false,game_state,gold,gems,xp,level,max_energy FROM public.players WHERE id=${quote(player)}`);
const caveCall = statement => scalar(`SET ROLE authenticated; SET request.test_uid=${quote(cavePlayer)}; SELECT ${statement}`);
const caveStart = (id, floor=1) => caveCall(`public.territory_cave_pve_start_v1(${quote(id)},${floor})`);
const caveFinish = (id, won) => caveCall(`public.territory_cave_pve_finish_v1(${quote(id)},${won})`);
const firstCaveRun = '70000000-0000-4000-8000-000000000001';
const beforeCave = await scalar(`SELECT to_jsonb(p) FROM public.players p WHERE id=${quote(cavePlayer)}`);
const entrances = await Promise.all(Array.from({length:6},()=>caveStart(firstCaveRun)));
assert.ok(entrances.every(r=>r.active_run_id===firstCaveRun && r.dark_stones===4), 'concurrent duplicate start: one debit');
const finishes = await Promise.all(Array.from({length:6},()=>caveFinish(firstCaveRun,true)));
assert.ok(finishes.every(r=>r.completed_stage===1 && r.unlocked_stage===2 && r.dark_stones===4 && r.run_status==='won'), 'concurrent duplicate finish: one floor');
const secondCaveRun = '70000000-0000-4000-8000-000000000002';
const thirdCaveRun = '70000000-0000-4000-8000-000000000003';
const competing = await Promise.allSettled([caveStart(secondCaveRun,1),caveStart(thirdCaveRun,2)]);
assert.equal(competing.filter(r=>r.status==='fulfilled').length,1,'two devices cannot create two active attempts');
assert.match(competing.find(r=>r.status==='rejected').reason.message,/cave_run_in_progress/);
const activeCaveRun = competing.find(r=>r.status==='fulfilled').value.active_run_id;
assert.equal((await caveFinish(firstCaveRun,true)).active_run_id,activeCaveRun,'old receipt keeps the new active run visible');
const outcomes = await Promise.all([caveFinish(activeCaveRun,true),caveFinish(activeCaveRun,false)]);
assert.equal(outcomes[0].run_status,outcomes[1].run_status,'first terminal outcome wins across connections');
assert.equal(outcomes[0].dark_stones,outcomes[1].dark_stones,'no conflicting refund after a win');
assert.deepEqual(await scalar(`SELECT to_jsonb(p) FROM public.players p WHERE id=${quote(cavePlayer)}`),beforeCave,'client PvE never changes the hero, live inventory or premium wallet');
assert.equal(await sql(`SELECT count(*) FROM territory_private.cave_client_runs_v1 WHERE player_id=${quote(cavePlayer)} AND status='active'`),'0');
console.log('Cave client PvE PostgreSQL 17 PASS: six concurrent starts/finishes, two-device contention, won/lost race, old receipt and unchanged player snapshot.');
