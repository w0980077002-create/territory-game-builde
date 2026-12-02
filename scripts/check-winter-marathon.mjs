import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { PGlite } from '@electric-sql/pglite';

const run = promisify(execFile);
const native = process.env.WINTER_TEST_DATABASE_URL;
if (native && !['127.0.0.1', 'localhost'].includes(new URL(native).hostname)) {
  throw new Error('Use a disposable local PostgreSQL database for this test');
}
const db = native ? null : new PGlite();
const base = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, base), 'utf8');
const sql = (query, quiet = false) => native
  ? run(process.env.WINTER_TEST_PSQL || 'psql', ['-XqAt', '-v', 'ON_ERROR_STOP=1', native, '-c', query])
    .then(({ stdout }) => quiet ? undefined : stdout.trim().split('\n').at(-1))
    : db.exec(query).then(results => {
    if (quiet) return undefined;
    const result = results.find(x => x.rows[0]?.value !== undefined)?.rows[0]?.value;
    return typeof result === 'object' ? JSON.stringify(result) : result;
  }, async error => {
    await db.exec('rollback; reset role;');
    throw error;
  });
const value = query => sql(`select (${query})::text as value`);
const privateTable = name => `territory_private.winter_marathon_${name}2026`;
const event = privateTable('');
const players = privateTable('players_');
const days = privateTable('days_');
const results = privateTable('results_');
const rewards = privateTable('rewards_');
const milestones = privateTable('milestones_');
const uid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const role = (id, statement) =>
  `begin; set local role authenticated; set local request.jwt.claim.sub='${uid(id)}'; ${statement}; commit;`;
const hit = id => sql(role(id, 'select public.territory_winter_marathon_hit_v1() as value'));
const hitWithReceipt = (id, request) => sql(role(id, `select public.territory_winter_marathon_hit_v2('${uid(request)}') as value`));
const state = async id => JSON.parse(await sql(role(id, 'select public.territory_winter_marathon_state_v1() as value')));
const presentation = async id => JSON.parse(await sql(role(id, 'select public.territory_winter_marathon_presentation_v1() as value')));
const claim = (id, token) => sql(role(id, `select public.territory_winter_marathon_claim_v1('${token}') as value`));
const token = id => value(`select updated_at from public.players where id='${uid(id)}'`);
const tick = () => sql('select territory_private.winter_marathon_tick_2026()', true);
const age = (id, seconds = 61) => sql(`update ${players} set recent_hits=array[
  clock_timestamp()-interval '${seconds} seconds'] where player_id='${uid(id)}'`, true);
const total = (column, table = rewards) => value(`select ${column} from ${table}`);
const nowDay = "(clock_timestamp() at time zone 'Europe/Kyiv')::date";
const tiers = [100, 90, 80, 70, 70, 60, 60, 60, 60, 60, 40, 40, 40, 40, 40, 30, 30, 30, 30, 30, 10];

// A lost hit acknowledgement must keep the same account-scoped request after
// a full client reload. Never replay an idempotent request on the old endpoint.
const clientCode = ts.transpileModule(
  read('src/game/winterMarathon.ts').replace('import.meta.env.BASE_URL', "'/'"),
  { compilerOptions:{ module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020 } },
).outputText;
const strikeStorage = new Map();
const mockCalls = [];
let mockResponse = { error:{code:'',message:'network disconnected'}, status:0 };
function loadStrikeClient() {
  const localStorage = {
    getItem:key=>strikeStorage.get(key)??null,
    setItem:(key,item)=>strikeStorage.set(key,item),
    removeItem:key=>strikeStorage.delete(key),
  };
  const module = {exports:{}};
  runInNewContext(clientCode,{module,exports:module.exports,AbortController,setTimeout,clearTimeout,localStorage,
    require(id) {
      if (id==='./auth') return {ensurePlayerSession:async()=>true};
      if (id==='./supabase') return {supabase:{rpc(name,args) {
        mockCalls.push([name,args.p_request_id]);
        return {abortSignal:async()=>mockResponse};
      }}};
      return {};
    },
  });
  return module.exports;
}
const player = uid(1);
const requestedStrike = '12345678-abcd-4fed-9876-123456789abc';
const firstClient = loadStrikeClient();
firstClient.keepWinterStrike(player,requestedStrike,true);
await assert.rejects(firstClient.hitWinterRaid(player,requestedStrike),/hit_unconfirmed/);
const reloadedClient = loadStrikeClient();
assert.equal(reloadedClient.readWinterStrike(player),requestedStrike);
assert.equal(reloadedClient.readWinterStrike(uid(2)),null);
mockResponse = {data:{hitDamage:1234},error:null,status:200};
assert.equal(await reloadedClient.hitWinterRaid(player,reloadedClient.readWinterStrike(player)),1234);
assert.deepEqual(mockCalls,Array(2).fill(['territory_winter_marathon_hit_v2',requestedStrike]));
reloadedClient.keepWinterStrike(player,requestedStrike,false);
assert.equal(loadStrikeClient().readWinterStrike(player),null);

try {
  await sql(`
    DO $$ BEGIN
      IF to_regclass('public.players') IS NOT NULL THEN RAISE EXCEPTION 'expected_disposable_db'; END IF;
    END $$;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF;
    END $$;
    create schema auth; create schema territory_private; create schema cron;
    create function auth.uid() returns uuid language sql stable
      as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    create table cron.job (name text primary key, schedule text, command text);
    create function cron.schedule(text,text,text) returns int language sql
      as $$insert into cron.job values ($1,$2,$3); select 1$$;
    create table public.players (
      id uuid primary key, display_name text, photo_url text, banned boolean not null default false,
      level int not null default 50, attack int not null default 500,
      game_state jsonb, gold int not null default 100, gems int not null default 10,
      updated_at timestamptz default clock_timestamp()
    );
    create function keep_consistent_wallet() returns trigger language plpgsql as $$
    begin
      if (new.game_state#>>'{player,gold}')::int <> new.gold
        or (new.game_state#>>'{player,gems}')::int <> new.gems
      then raise exception 'wallet_mismatch'; end if;
      return new;
    end $$;
    create trigger wallet before update on public.players for each row execute function keep_consistent_wallet();
    create table public.territory_resource_wallet (
      player_id uuid not null references public.players(id), resource_id text not null,
      quantity bigint not null check(quantity between 0 and 10000), primary key(player_id,resource_id)
    );
    create table territory_private.owner_test_bots_v1 (slot smallint primary key, player_id uuid unique, auto_mortarion boolean);
    create table public.territory_mortarion_2026 (id text, hp bigint);
    insert into public.territory_mortarion_2026 values ('mortarion_2026',123);
    insert into public.players(id,display_name,game_state)
      select ('00000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,'Hero '||i,
        '{"player":{"gold":100,"gems":10,"level":50,"equipped":{"weapon":{"id":"old-sword","level":50}}},
          "battleStones":5,"forgeMaterials":7,"inventory":[{"id":"legacy-item","qty":7},{"id":"gather-ore","qty":4}],"unrelated":{"x":2}}'
      from generate_series(1,40) i;
    insert into territory_private.owner_test_bots_v1 values (1,'${uid(30)}',false),(2,'${uid(31)}',true);
  `, true);
  await sql(read('supabase/staged/territory_winter_marathon_2026.sql'), true);
  await sql(read('supabase/staged/territory_winter_marathon_presentation_20261201.sql'), true);
  await sql(read('supabase/staged/territory_winter_marathon_tester_controls_20261201.sql'), true);
  await sql(read('supabase/staged/territory_winter_marathon_testers_ranked_20261201.sql'), true);
  // Match the shape of the live gear guard: registered items come last.
  await sql(`
    create function reorder_gear() returns trigger language plpgsql as $$
    begin
      new.game_state:=jsonb_set(new.game_state,'{inventory}',(
        select jsonb_agg(item order by (item->>'id'='fixture-registered-gear'),position)
        from jsonb_array_elements(new.game_state->'inventory') with ordinality x(item,position)
        where current_setting('winter_test.drop_gift',true) is distinct from 'on'
          or item->>'id' is distinct from 'shop_elixir_crit'
      ));
      return new;
    end $$;
    create trigger reorder_gear before update on public.players for each row execute function reorder_gear();
    update public.players set game_state=jsonb_set(game_state,'{inventory}',
      (game_state->'inventory')||'[{"id":"fixture-registered-gear","qty":1}]'::jsonb) where id='${uid(40)}';
    insert into ${rewards}(player_id,source,bundle) values ('${uid(40)}','test:gift',
      territory_private.winter_marathon_bundle_2026(gold=>100,elixirs=>3,stones=>7,resources=>7)),
      ('${uid(39)}','test:legacy',territory_private.winter_marathon_bundle_2026(resources=>2));
  `, true);
  const oldClaimToken = await token(40);
  await assert.rejects(claim(40,oldClaimToken), /winter_marathon_save_rejected/);
  assert.equal(await value(`select claimed_at is null from ${rewards} where player_id='${uid(40)}'`),'true');
  await sql(read('supabase/staged/territory_winter_marathon_reliability_20261202.sql'), true);
  const oldResources = JSON.parse(await claim(39,await token(39)));
  assert.equal(oldResources.game_state.inventory.find(x=>x.id==='gather-wood').qty,2);
  assert.equal(await value(`select count(*) from public.territory_resource_wallet where player_id='${uid(39)}'`),'0',
    'reproduces resources awarded solely to the display inventory');
  await sql(read('supabase/staged/territory_winter_marathon_resource_wallet_20261202.sql'), true);
  await sql(`insert into public.territory_resource_wallet values ('${uid(40)}','gather-ore',9999)`,true);
  await assert.rejects(claim(40,oldClaimToken),/check constraint/);
  assert.equal(await token(40),oldClaimToken,'a wallet failure must roll back the entire player save');
  assert.equal(await value(`select claimed_at is null from ${rewards} where player_id='${uid(40)}'`),'true');
  await sql(`update public.territory_resource_wallet set quantity=4 where player_id='${uid(40)}'`,true);
  await assert.rejects(sql(role(40, `set local winter_test.drop_gift='on';
    select public.territory_winter_marathon_claim_v1('${oldClaimToken}') as value`)), /winter_marathon_save_rejected/);
  assert.equal(await value(`select gold from public.players where id='${uid(40)}'`),'100');
  assert.deepEqual((await state(40)),{visible:false});
  assert.equal(JSON.parse(await claim(40,oldClaimToken)).claimed,1);
  assert.equal(JSON.parse(await claim(40,oldClaimToken)).claimed,0);
  assert.equal(await value(`select quantity from public.territory_resource_wallet where player_id='${uid(40)}' and resource_id='gather-ore'`),'11');
  assert.equal(await value(`select count(*) from public.territory_resource_wallet where player_id='${uid(40)}' and quantity=7`),'4');
  assert.equal(await value(`select count(*) from public.territory_resource_wallet where player_id='${uid(39)}'`),'0',
    'switching the claim function must not backfill past gifts');
  assert.equal(await value(`select game_state#>>'{inventory,-1,id}' from public.players where id='${uid(40)}'`),'fixture-registered-gear');
  await sql(`delete from ${rewards} where source in ('test:gift','test:legacy')`,true);
  assert.equal(await total('count(*)', 'cron.job'), '1');
  assert.deepEqual(await state(1), { visible: false });
  assert.deepEqual(await presentation(1), { visible: false });
  await assert.rejects(sql('begin; set local role anon; select public.territory_winter_marathon_presentation_v1(); commit;'), /permission denied/);
  await assert.rejects(sql(role(1, 'select territory_private.winter_marathon_display_rank_2026(null,auth.uid())')), /permission denied/);
  await sql(`update public.players set photo_url='https://avatar.example/1.webp',
    game_state=jsonb_set(game_state,'{appearance}','"f2"') where id='${uid(1)}'`, true);
  await assert.rejects(hit(1), /winter_marathon_closed/);
  await assert.rejects(sql('begin; set local role anon; select public.territory_winter_marathon_state_v1(); commit;'), /permission denied/);
  await assert.rejects(sql(role(1, `select * from ${rewards}`)), /permission denied/);

  await sql(`update ${event} set starts_at='2026-12-01 18:00 Europe/Kyiv'`, true);
  await sql("select territory_private.winter_marathon_settle_2026('2026-12-01 21:59:59.999999+00')", true);
  assert.equal(await total('count(*)', results), '0');
  await sql("select territory_private.winter_marathon_settle_2026('2026-12-01 22:00:00+00')", true);
  assert.equal(await total('period', results), '2026-12-01');
  await sql("select territory_private.winter_marathon_settle_2026('2026-12-01 22:00:00+00')", true);
  assert.equal(await total('count(*)', results), '1');
  await sql(`delete from ${results}; update ${event} set settled_on=null`, true);

  // Dates relative to the real clock permit CI on any day of the year.
  await sql(`update ${event} set starts_at=((${nowDay}-13)::timestamp at time zone 'Europe/Kyiv'),
    ends_at=clock_timestamp()+interval '1 day'`, true);
  assert.equal((await state(1)).maxHp, 150_000_000);
  const firstHits = native ? await Promise.allSettled([hit(1), hit(1)]) : [await hit(1)];
  if (native) {
    assert.equal(firstHits.filter(x => x.status === 'fulfilled').length, 1);
    assert.match(String(firstHits.find(x => x.status === 'rejected').reason), /winter_marathon_cooldown/);
  }
  assert.equal((await state(1)).dailyTop.length, 0);
  const firstDisplay = await presentation(1);
  assert.deepEqual(firstDisplay.visualDaily.top, [firstDisplay.visualDaily.mine]);
  assert.equal(firstDisplay.visualDaily.mine.eligible, false);
  assert.equal(firstDisplay.visualDaily.mine.mine, true);
  assert.equal(firstDisplay.visualDaily.mine.photo, 'https://avatar.example/1.webp');
  assert.equal(firstDisplay.visualDaily.mine.appearance, 'f2');
  assert.equal(firstDisplay.visualDaily.mine.player_id, undefined);
  assert.equal((await presentation(2)).visualDaily.top[0].mine, false);
  await assert.rejects(hit(1), /winter_marathon_cooldown/);
  await sql(`update ${players} set recent_hits=array(
    select clock_timestamp()-make_interval(secs=>i) from generate_series(400,100,-75) i
  ) where player_id='${uid(1)}'`, true);
  await assert.rejects(hit(1), /winter_marathon_hourly_limit/);
  assert.equal((await state(1)).hitResets.length, 5);
  await sql(`update ${players} set recent_hits=array(
    select clock_timestamp()-make_interval(secs=>i) from generate_series(3601,3361,-60) i
  ) where player_id='${uid(1)}'`,true);
  const partial = await state(1);
  assert.equal(partial.hitResets.length,4,'only the expired slot returns');
  assert.ok(Date.parse(partial.nextHitAt) < Date.parse(partial.serverNow),'one returned slot can be used immediately');
  await age(1);
  assert.ok(JSON.parse(await hit(1)).hitDamage > 0);
  const retryHits = native ? await Promise.all([hitWithReceipt(34,100),hitWithReceipt(34,100)])
    : [await hitWithReceipt(34,100),await hitWithReceipt(34,100)];
  assert.equal(retryHits[0],retryHits[1]);
  await age(34,3601);
  assert.equal(await hitWithReceipt(34,100),retryHits[0], 'a delayed replay must return the original damage');
  assert.equal((await state(34)).totalHits,1);
  await assert.rejects(sql(role(34, 'select * from territory_private.winter_marathon_hit_receipts_2026')), /permission denied/);
  const winterSetting = (slot, enabled) => sql(`begin; set local role service_role;
    select public.territory_admin_winter_tester_auto_v1(${slot}::smallint,${enabled}) as value; commit;`);
  await assert.rejects(sql(role(1, 'select public.territory_admin_winter_tester_auto_v1(2::smallint,true)')), /permission denied/);
  await assert.rejects(winterSetting(11, 'true'), /invalid_winter_tester_slot/);
  assert.deepEqual(JSON.parse(await winterSetting(2, 'null')), { slot: 2, enabled: false });
  await tick();
  assert.equal(await value(`select count(*) from ${players} where automated`), '0', 'Mortarion toggle must not start the Titan');
  await winterSetting(2, 'true');
  assert.equal(JSON.parse(await winterSetting(2, 'null')).enabled, true);
  if (native) {
    await Promise.all([hit(2), hit(3), tick()]);
  } else {
    await hit(2); await hit(3); await tick();
  }
  assert.equal(await value(`select (max_hp-hp)=(select sum(damage) from ${players}) from ${event}`), 'true');
  assert.equal(await value(`select count(*) from ${players} where automated`), '1');
  assert.equal(await value(`select count(*) from ${players} where player_id='${uid(30)}'`), '0');
  assert.equal(await value(`select count(*) from ${results}`), '13');
  const boardWithTester = await presentation(1);
  // As with Mortarion, an owner-enabled tester stands in the public rankings; no separate list.
  assert.deepEqual(boardWithTester.automatedDaily, []);
  assert.deepEqual(boardWithTester.automatedOverall, []);
  assert.equal(boardWithTester.visualDaily.top.some(row=>row.name==='Hero 31'),true);
  assert.equal(boardWithTester.visualOverall.top.some(row=>row.name==='Hero 31'),true);
  await tick();
  assert.equal(await value(`select hits from ${players} where player_id='${uid(31)}'`), '1', 'cooldown must stop a consecutive tick');
  await sql(`update ${players} set recent_hits=array(
    select clock_timestamp()-make_interval(secs=>i) from generate_series(400,100,-75) i
  ) where player_id='${uid(31)}'`, true);
  await tick();
  assert.equal(await value(`select hits from ${players} where player_id='${uid(31)}'`), '1', 'maximum five hits in a rolling hour');
  await age(31);
  await winterSetting(2, 'false');
  await tick();
  assert.equal(JSON.parse(await winterSetting(2, 'null')).enabled, false);
  assert.equal(await value(`select hits from ${players} where player_id='${uid(31)}'`), '1', 'OFF stops later strikes even once cooldown is clear');


  // Seed the first 13 days with historical hits, then replay their close. The
  // four-hit participant and the high-scoring automated player earn nothing.
  await sql(`
    delete from ${results};
    update ${event} set settled_on=null;
    insert into ${players}
      select id, id='${uid(31)}', 999, 70, array[clock_timestamp()-interval '61 seconds']
      from public.players where id::text like '%0000000000%' and id not in ('${uid(30)}','${uid(40)}')
      on conflict (player_id) do update set hits=70;
    update ${players} set hits=4 where player_id='${uid(29)}';
    insert into ${days}
      select ${nowDay}-g.i, w.player_id,
        case when w.automated or w.player_id='${uid(29)}' then 9999999 else
          9999-right(w.player_id::text,2)::int end,
        case when w.player_id='${uid(29)}' then 4 else 5 end,
        (${nowDay}-g.i)::timestamp at time zone 'Europe/Kyiv'
      from ${players} w cross join generate_series(1,13) AS g(i);
  `, true);
  if (native) await Promise.all([tick(), tick()]); else { await tick(); await tick(); }
  assert.equal(await total('count(*)', results), '13');
  const dailyCounts = await value(`select count(*) from ${rewards} where source ~ '^20' and player_id='${uid(1)}'`);
  assert.equal(dailyCounts, '13');
  assert.equal(await value(`select count(*) from ${rewards} where player_id in ('${uid(29)}','${uid(31)}')`), '0');
  // The high-scoring tester keeps first place in the published results and players below move down,
  // while the tester itself receives no reward.
  assert.equal(await value(`select leaders->0->>'name' from ${results} where period=to_char(${nowDay}-1,'YYYY-MM-DD')`), 'Hero 31');
  assert.equal(await value(`select place from ${rewards} where player_id='${uid(1)}' and source=to_char(${nowDay}-1,'YYYY-MM-DD')`), '2');
  assert.deepEqual(JSON.parse(await value(`select jsonb_agg(source order by source) from ${rewards} where player_id='${uid(1)}' and source like 'attendance:%'`)),
    ['attendance:10', 'attendance:3', 'attendance:5', 'attendance:7']);
  for (const [index, amount] of tiers.entries()) {
    const fragment = index === 0 ? 3 : index < 3 ? 2 : index < 20 ? 1 : 0;
    const tier = JSON.parse(await value(`territory_private.winter_marathon_rank_bundle_2026(${index + 1},1)`));
    assert.deepEqual(tier, { gold: amount * 1000, gems: amount * 5, stones: amount, elixirs: amount,
      resources: amount, fragments: fragment, awakening: 0, ingredients: 0 });
  }

  // Trigger all milestones at once. A four-hit player must be excluded from
  // earlier milestones and a ten-hit player must be excluded from the treasury.
  await sql(`
    update ${players} set hits=10 where player_id='${uid(28)}';
    update ${days} set hits=5 where day=${nowDay} and player_id='${uid(1)}';
    update ${event} set max_hp=1,hp=1;
  `, true);
  await age(1);
  await age(2);
  const kill = native ? await Promise.allSettled([hit(1), hit(2)]) : [await hit(1)];
  if (native) assert.equal(kill.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(await total('hp', event), '0');
  assert.equal(await total('count(*)', milestones), '10');
  await tick();
  await assert.rejects(hit(3), /winter_marathon_closed/);
  assert.equal(await value(`select count(*) from ${rewards} where source='last-hit'`), '1');
  assert.equal(await value(`select count(*) from ${rewards} where source='collective:90' and player_id='${uid(28)}'`), '1');
  assert.equal(await value(`select count(*) from ${rewards} where source='collective:100' and player_id='${uid(28)}'`), '0');
  assert.equal(await value(`select count(*) from ${rewards} where source='attendance:14' and player_id='${uid(1)}'`), '1');
  assert.equal(await value(`select count(*) from ${results} where period='final'`), '1');
  const detached = await state(1);
  assert.equal(detached.active, false);
  assert.equal(detached.overallTop.length, 20);
  assert.ok(detached.pending.includes('collective:100'));
  assert.ok(detached.pending.includes('final'));
  assert.ok(detached.overallTop.some(row => row.name === 'Hero 31'), 'the tester stands in the final ranking');
  assert.equal((await state(31)).pending.length, 0);
  await assert.rejects(claim(31, await token(31)), /player_unavailable/);

  // Test concurrency and preserve the entire old equipment/unrelated data path.
  const first = detached.overallTop[0].name === 'Hero 1' ? 1 : 2;
  const previousToken = await token(first);
  await assert.rejects(claim(first, '2000-01-01'), /reload_required/);
  const claimResults = native ? await Promise.all([claim(first, previousToken), claim(first, previousToken)])
    : [await claim(first, previousToken), await claim(first, previousToken)];
  const receipts = claimResults.map(str => JSON.parse(str));
  assert.equal(receipts.filter(r => r.claimed > 0).length, 1);
  const receipt = receipts.find(r => r.claimed > 0);
  assert.deepEqual(receipt.game_state.inventory.find(x => x.id === 'legacy-item'), { id: 'legacy-item', qty: 7 });
  assert.deepEqual(receipt.game_state.player.equipped, { weapon: { id: 'old-sword', level: 50 } });
  assert.deepEqual(receipt.game_state.unrelated, { x: 2 });
  assert.equal(receipt.game_state.forgeMaterials, 7);
  assert.equal(receipt.game_state.winterMarathonHonor.place, 1);
  assert.equal(receipt.game_state.winterMarathonHonor.frame, 'winter_marathon_2026');
  const expected = JSON.parse(await value(`select jsonb_object_agg(key,qty) from (
    select key,sum(value::int)::int qty from ${rewards}
    cross join lateral jsonb_each_text(bundle) where player_id='${uid(first)}' group by key
  ) t`));
  assert.equal(receipt.wallet_gold, 100 + expected.gold);
  assert.equal(receipt.wallet_gems, 10 + expected.gems);
  assert.equal(receipt.game_state.battleStones, 5 + expected.stones);
  const resources = [...read('src/game/professions.ts').split('export type ResourceId')[0].matchAll(/id: '(gather-[^']+)'/g)].map(x => x[1]);
  for (const id of resources) {
    assert.equal(receipt.game_state.inventory.find(x => x.id === id).qty, expected.resources + (id === 'gather-ore' ? 4 : 0));
    assert.equal(Number(await value(`select quantity from public.territory_resource_wallet where player_id='${uid(first)}' and resource_id='${id}'`)),expected.resources,
      'two claim attempts must credit each resource exactly once');
  }
  for (const id of ['guardian_shard','trial_essence','ancient_mechanism']) {
    assert.equal(receipt.game_state.inventory.find(x => x.id === 'trial_component_' + id).qty, 2);
  }
  assert.equal(receipt.game_state.inventory.find(x => x.id === 'cow_awakening_stone').qty, 2);
  assert.ok(!receipt.game_state.inventory.some(x => x.id === 'mortarion_heart'));
  for (const [prefix, count] of [['shop_elixir_', expected.elixirs], ['trial_fragment_', expected.fragments]]) {
    const items = receipt.game_state.inventory.filter(x => x.id.startsWith(prefix));
    assert.equal(items.reduce((sum,x) => sum + x.qty, 0), count);
    assert.ok(items.every(x => !x.expiresAt));
  }
  const tryStale = await sql(`with stale as (update public.players
    set game_state='{}' where id='${uid(first)}' and updated_at='${previousToken}' returning id)
    select count(*)::text as value from stale`);
  assert.equal(tryStale, '0');
  assert.deepEqual((await state(first)).pending, []);
  const collected = await presentation(first);
  assert.ok(collected.claimedSources.includes('collective:100'));
  assert.ok(!((await presentation(28)).claimedSources.includes('collective:100')));
  assert.equal((await presentation(31)).visualOverall.mine?.name, 'Hero 31', 'a ranked tester sees its own place');
  assert.equal(await total('hp', 'public.territory_mortarion_2026'), '123');
  assert.equal(await total('count(*)', 'territory_private.owner_test_bots_v1 where auto_mortarion'), '1');

  // Timeout with HP left. Settlement emits rankings and earned milestones
  // only. Closing the event again or reconnecting preserves the same grants.
  await sql(`truncate ${milestones},${rewards},${results};
    update ${event} set max_hp=150000000,hp=300,finished_at=null,settled_on=null,
      ends_at=((${nowDay})::timestamp at time zone 'Europe/Kyiv');
    insert into ${milestones} values (90,clock_timestamp());`, true);
  await tick();
  const grants = await total('count(*)');
  await tick();
  assert.equal(await total('count(*)'), grants);
  assert.equal(await total('hp', event), '300');
  assert.equal(await value(`select count(*) from ${rewards} where source in ('collective:100','last-hit')`), '0');
  assert.equal(await value(`select count(*) from ${results} where period='final'`), '1');
  assert.equal((await state(1)).active, false);
  console.log(`Winter marathon PASS (${native ? 'PostgreSQL, independent connections' : 'PGlite'})`);
} finally {
  await db?.close();
}
