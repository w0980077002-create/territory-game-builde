// #125/#466: separate browser module instances and persistent per-device WAL.
// Only Supabase transport and verified identity are simulated.
import assert from 'node:assert/strict';
import {build} from 'esbuild';

const playerId = '10000000-0000-4000-8000-000000000125';
const bundle = await build({
  stdin: {
    contents: `
      export * from './src/game/cloud';
      export * from './src/game/pveVictoryRecovery';
      export {createInitialGame, generateChapter, PVE_STONE_COST} from './src/game/engine';
      export {spendStones, blessedGold, consumeBlessing} from './src/game/progression';
      export {createImmediateSaveController} from './src/game/immediateSave';
      export {putInBelt, beltContext, consumeBelt} from './src/game/belt';
      export {recordBattleResult} from './src/game/actions';
    `,
    resolveDir: process.cwd(),
  },
  bundle: true, platform: 'node', format: 'cjs', write: false,
  define: {'import.meta.env':'{}'},
  plugins: [{name:'offline', setup(builder) {
    builder.onResolve({filter:/^\.\/(auth|supabase)$/}, ({path}) => ({path,namespace:'offline'}));
    builder.onLoad({filter:/.*/,namespace:'offline'}, () => ({
      contents: 'export const supabase = transport; export const ensurePlayerSession = async user => user === transport.user;',
    }));
  }}],
});
const instantiate = new Function('module','localStorage','transport','Math',bundle.outputFiles[0].text);
const storage = () => {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key,value) => values.set(key,value),
    removeItem: key => values.delete(key),
  };
};
function boot(disk, transport, math = Math) {
  const module = {exports:{}};
  instantiate(module,disk,transport,math);
  return module.exports;
}

// Start from the standard new hero. Only the fight outcome and the material
// roll are fixed. Keep the real campaign reward, save, journal and load paths.
const campaignCases = ['confirmed', 'beforeWrite', 'replyLost', 'xpConflict'].flatMap(point =>
  [false, true].map(material => ({change: point, material})));

function campaignWin(game, state, material) {
  const initial = structuredClone(state);
  const chapter = game.generateChapter(state.currentChapter);
  const enemy = chapter.enemies[state.chapterWins];
  const paid = game.spendStones(state, game.PVE_STONE_COST);
  assert.ok(paid);
  const gold = game.blessedGold(paid, enemy.rewardGold);
  const victory = game.recordBattleResult(game.consumeBlessing(paid), enemy, {gold, xp: enemy.rewardXp});
  const check = saved => {
    assert.equal(saved.battleStones, initial.battleStones - game.PVE_STONE_COST);
    assert.equal(saved.player.gold, initial.player.gold + enemy.rewardGold);
    assert.equal(saved.player.xp, initial.player.xp + enemy.rewardXp);
    assert.equal(saved.player.gems, initial.player.gems);
    assert.equal(saved.forgeMaterials, initial.forgeMaterials + Number(material));
    assert.equal(saved.totalBattlesWon, 1);
    assert.equal(saved.chapterWins, 1);
    assert.equal(saved.quests.find(q => q.id === 'q_daily_1').current, 1);
    assert.equal(game.generateChapter(saved.currentChapter).enemies[saved.chapterWins].id, chapter.enemies[1].id);
    assert.deepEqual(saved.inventory, initial.inventory);
  };
  check(victory);
  assert.ok(game.stagePveVictoryJournal(playerId, victory, paid.player));
  return {victory, check};
}

const conflictCases = [
  'belt:ok', 'belt:before', 'belt:lost', 'belt:timeout', 'belt:other',
  'revision', 'gold', 'gems', 'lostAck', 'legacy', 'legacyAck', 'unchanged',
  'inflight', 'reload', 'inflightPurchase', 'inflightMismatch', 'inflightExternal', 'inflightRefresh',
].map(change => ({change}));

for (const {change, material} of [...conflictCases, ...campaignCases]) {
  const disk = storage();
  let attempts = 0;
  let release;
  let markSent;
  let pending;
  const transport = {
    user: playerId,
    from(table) {
      assert.equal(table,'players');
      const filters = {};
      let columns;
      return {
        select() { return this; },
        eq(key,value) { filters[key] = value; return this; },
        update(patch) { columns = structuredClone(patch); return this; },
        async maybeSingle() {
          assert.equal(filters.id,playerId);
          if (columns) {
            attempts++;
            const held = pending;
            if (held) {
              pending = null;
              markSent();
              await held;
              if (change === 'belt:before') return {error:{message:'offline before commit'}};
            }
            assert.deepEqual(Object.keys(filters).sort(),['gems','gold','id','updated_at']);
            if (Object.entries(filters).some(([key,value])=>row[key]!==value)) return {data:null};
            Object.assign(row,columns);
            if (held && change === 'belt:lost') return {error:{message:'lost autosave reply'}};
            if (held && change === 'belt:timeout') throw Error('timeout after autosave commit');
            if (['replyLost', 'xpConflict', 'lostAck', 'legacyAck'].includes(change)) return {error:{message:'simulated reply loss'}};
          }
          return {data:structuredClone(row)};
        },
      };
    },
  };
  const first = boot(storage(),transport);
  const math = Object.create(Math);
  const second = boot(disk,transport,math);
  const hero = first.createInitialGame();
  const initial = change.startsWith('belt:')
    ? first.putInBelt(hero, 'potion_hp_1', first.beltContext(hero, 0)) : hero;
  const row = {id:playerId, game_state:initial, updated_at:'2026-11-01T00:00:00.000Z',
    gold:initial.player.gold, gems:initial.player.gems};
  const load = client => client.loadCloudSave(playerId,'Fixture');
  const [a,b] = await Promise.all([load(first),load(second)]);
  const key = 'territory:pve-victory-wal:v1:'+playerId;
  if (change.startsWith('belt:')) {
    // #466: the stone save has settled. Hold the potion autosave until
    // victory is journaled, then vary only the fate of that earlier write.
    const paid = second.spendStones(b.state, second.PVE_STONE_COST);
    assert.ok(await second.saveCloudSave(playerId, paid));
    const used = second.consumeBelt(paid, 0);
    assert.equal(used.belt[0].qty, 2);
    const enemy = second.generateChapter(used.currentChapter).enemies[0];
    const victory = second.recordBattleResult(used, enemy, {gold:enemy.rewardGold, xp:enemy.rewardXp});
    pending = new Promise(resolve => { release = resolve; });
    const sent = new Promise(resolve => { markSent = resolve; });
    let report;
    const finished = new Promise(resolve => { report = resolve; });
    const controller = second.createImmediateSaveController(
      () => second.saveCloudSave(playerId, used),
      status => { if (status !== 'saving') report(status); },
    );
    controller.changed();
    await sent;
    assert.ok(second.stagePveVictoryJournal(playerId, victory, used.player));
    const evidence = disk.getItem(key);
    if (change === 'belt:other') {
      const other = await load(first);
      assert.ok(await first.saveCloudSave(playerId, {...other.state, appearance:'m1'}));
    }
    release();
    assert.equal(await finished, change === 'belt:ok' ? 'saved' : 'error');
    controller.stop();

    // Reproduction, not an authorization to rebase a pending victory.
    // Losing the ACK after commit currently blocks automatic recovery.
    const confirmed = change === 'belt:ok' || change === 'belt:before';
    assert.equal(await second.persistPveVictoryJournal(playerId, victory), confirmed);
    const committed = structuredClone(row);
    if (change === 'belt:other') assert.equal(row.game_state.appearance, 'm1');
    const writes = attempts;
    const fresh = boot(disk, transport);
    const result = await fresh.recoverPveVictoryOnBoot(playerId, await load(fresh));
    assert.equal(row.game_state.belt[0].qty, change === 'belt:other' ? 3 : 2);
    assert.equal(row.game_state.chapterWins, confirmed ? 1 : 0);
    assert.equal(row.gold, confirmed ? victory.player.gold : paid.player.gold);
    if (confirmed) {
      assert.equal(result?.state.chapterWins, 1);
      assert.equal(result.state.belt[0].qty, 2);
      assert.equal(disk.getItem(key), null);
    } else {
      assert.equal(result, null);
      assert.equal(await fresh.retryPveVictoryJournal(playerId), false);
      assert.equal(disk.getItem(key), evidence);
      assert.deepEqual(JSON.parse(evidence).snapshot, JSON.parse(JSON.stringify(victory)));
    }
    assert.deepEqual(row, committed);
    assert.equal(attempts, writes);
    console.log('#466 potion autosave', change, confirmed ? 'saved' : 'blocked, journal retained');
    continue;
  }
  if (material !== undefined) {
    // Only this device's module uses deterministic randomness.
    math.random = () => material ? 0.1 : 0.9;
    const {victory, check} = campaignWin(second, b.state, material);
    if (change !== 'beforeWrite') {
      assert.equal(await second.persistPveVictoryJournal(playerId, victory), change === 'confirmed');
    }
    assert.equal(attempts, change === 'beforeWrite' ? 0 : 1);
    assert.equal(second.pendingPveVictoryJournal(playerId), change !== 'confirmed');

    if (change === 'xpConflict') {
      // Same wallet and reward counters, but a different persisted XP total.
      // A lost reply cannot justify clearing the journal or overwriting that row.
      row.game_state.player.xp++;
      row.xp++;
      const saved = structuredClone(row);
      const journal = disk.getItem(key);
      assert.ok(journal);
      const fresh = boot(disk, transport);
      assert.equal(await fresh.recoverPveVictoryOnBoot(playerId, await load(fresh)), null);
      assert.equal(await fresh.retryPveVictoryJournal(playerId), false);
      assert.equal(attempts, 1);
      assert.deepEqual(row, saved);
      assert.equal(disk.getItem(key), journal);
      console.log('PASS #136 preserved conflicting XP and campaign journal', {material});
      continue;
    }

    // Discard all in-memory state twice. The second restart must be a plain load.
    for (const pass of [1, 2]) {
      const fresh = boot(disk, transport);
      const result = await fresh.recoverPveVictoryOnBoot(playerId, await load(fresh));
      assert.equal(result?.recovered, pass === 1 && change !== 'confirmed');
      assert.equal(fresh.pendingPveVictoryJournal(playerId), false);
      check(result.state);
      check(row.game_state);
      assert.equal(row.gold, victory.player.gold);
      assert.equal(row.gems, victory.player.gems);
      assert.equal(row.xp, victory.player.xp);
      assert.equal(row.forge_materials, victory.forgeMaterials);
      assert.equal(row.chapter_wins, 1);
      assert.equal(row.total_battles_won, 1);
      assert.equal(attempts, 1);
    }
    check((await load(first)).state);
    assert.equal(attempts, 1);
    console.log('PASS #136 campaign restart', change, {material});
    continue;
  }
  let sending;
  if (change.startsWith('inflight')) {
    pending=new Promise(resolve=>{release=resolve;});
    b.state.inventory.push({id:'pre-victory',type:'material',qty:1});
    const sent=new Promise(resolve=>{markSent=resolve;});
    const pre=structuredClone(b.state);
    if (change!=='inflight') pre.player.gold -= 100;
    if (change!=='inflightMismatch') b.state.player.gold = pre.player.gold;
    sending=second.saveCloudSave(playerId,pre);
    await sent;
  }
  const victory = b.state;
  const before = {...victory.player};
  if (change.startsWith('inflight')) victory.player.gold += 12;
  victory.player.xp += 10;
  victory.inventory.push({id:'earned-on-second',type:'material',qty:1});
  victory.totalBattlesWon++;
  assert(second.stagePveVictoryJournal(playerId,victory,before));
  if (change.startsWith('inflight')) {
    release();
    assert.equal(await sending,true);
    if (change==='inflightExternal') row.gems++;
    if (change==='inflightRefresh') await load(second);
    if (['inflightExternal','inflightMismatch','inflightRefresh'].includes(change)) {
      const saved=structuredClone(row);
      const evidence=disk.getItem(key);
      assert.equal(await second.persistPveVictoryJournal(playerId,victory),false);
      assert.equal(await second.retryPveVictoryJournal(playerId),false);
      assert.deepEqual(row,saved);
      assert.equal(disk.getItem(key),evidence);
      console.log('PASS refused unsafe victory', change);
      continue;
    }
    assert.equal(await second.persistPveVictoryJournal(playerId,victory),true,change);
    assert.equal(row.gold,initial.player.gold-(change==='inflightPurchase'?100:0)+12);
    assert.equal(row.game_state.player.xp,victory.player.xp);
    assert.deepEqual(row.game_state.inventory.slice(-2).map(item=>item.id),['pre-victory','earned-on-second']);
    assert.equal(second.pendingPveVictoryJournal(playerId),false);
    console.log('PASS own autosave acknowledged after staging', change);
    continue;
  }
  if (change.startsWith('legacy')) {
    const old = JSON.parse(disk.getItem(key));
    delete old.baseWallet;
    disk.setItem(key,JSON.stringify(old));
  }
  const evidence = disk.getItem(key);
  assert.equal(JSON.parse(evidence).snapshot.player.xp,victory.player.xp);
  assert.equal(JSON.parse(evidence).snapshot.inventory.at(-1).id,'earned-on-second');
  if (change==='revision' || change==='reload') {
    a.state.inventory.push({id:'first-device',type:'material',qty:1});
    assert(await first.saveCloudSave(playerId,a.state));
  } else if (change==='gold' || change==='gems') {
    // An independent wallet operation can leave updated_at untouched.
    row[change]++;
  }
  if (change==='reload') {
    await load(second);
    assert.equal(await second.retryPveVictoryJournal(playerId),false);
    assert.equal(attempts,1);
    assert.equal(disk.getItem(key),evidence);
    console.log('PASS same browser reload after another writer');
    continue;
  }
  const authoritative = structuredClone(row);
  if (change==='legacyAck') {
    Object.assign(row,{game_state:structuredClone(victory),updated_at:'2026-11-02T00:00:00.000Z'});
  } else if (change!=='legacy' && change!=='unchanged') {
    assert.equal(await second.persistPveVictoryJournal(playerId,victory),false);
  }
  assert.equal(disk.getItem(key),evidence);
  const writes = attempts;
  if (['revision','gold','gems'].includes(change)) {
    assert(second.saveBlocked.has(playerId));
    assert.equal(await second.saveCloudSave(playerId,victory),false);
    assert.deepEqual(row,authoritative);
  }
  const restarted = boot(disk,transport);
  const recovered = await restarted.recoverPveVictoryOnBoot(playerId,await load(restarted));
  if (['lostAck','legacyAck','unchanged'].includes(change)) {
    assert.equal(recovered?.recovered,true);
    assert.equal(row.game_state.inventory.filter(item=>item.id==='earned-on-second').length,1);
    assert.equal(row.game_state.player.xp,victory.player.xp);
    assert.equal(disk.getItem(key),null);
  } else {
    assert.equal(recovered,null);
    assert.equal(await restarted.retryPveVictoryJournal(playerId),false,'retry must respect original CAS');
    assert.equal(disk.getItem(key),evidence);
    assert.deepEqual(row,authoritative);
  }
  assert.equal(attempts,writes+(change==='unchanged'?1:0));
  console.log('PASS two-device victory WAL:',change);
}
