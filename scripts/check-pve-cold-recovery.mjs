// #466: production cold recovery in recoverPveVictoryOnBoot.
// The app closes after an ordinary save was sent and a victory was staged on
// top of it. Real cloud, journal and engine modules; mock transport, storage
// and Web Locks. Each case restarts with fresh module instances.
import assert from 'node:assert/strict';
import {build} from 'esbuild';

const playerId = '10000000-0000-4000-8000-000000000466';
const bundle = await build({
  stdin: {
    contents: `
      export * from './src/game/cloud';
      export * from './src/game/pveVictoryRecovery';
      export {createInitialGame, generateChapter, PVE_STONE_COST} from './src/game/engine';
      export {spendStones} from './src/game/progression';
      export {putInBelt, beltContext, consumeBelt} from './src/game/belt';
      export {recordBattleResult} from './src/game/actions';
    `,
    resolveDir: process.cwd(),
  },
  bundle: true, platform: 'node', format: 'cjs', write: false,
  define: {'import.meta.env': '{}'},
  plugins: [{name: 'offline', setup(builder) {
    builder.onResolve({filter: /^\.\/(auth|supabase)$/}, ({path}) => ({path, namespace: 'offline'}));
    builder.onLoad({filter: /.*/, namespace: 'offline'}, () => ({
      contents: 'export const supabase = transport; export const ensurePlayerSession = async user => user === transport.user;',
    }));
  }}],
});
const instantiate = new Function('module', 'localStorage', 'transport', 'navigator', bundle.outputFiles[0].text);
const storage = () => {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
};
// One exclusive lock manager per simulated browser profile.
const lockManager = () => {
  const held = new Set();
  return {
    async request(name, options, callback) {
      assert.equal(options.ifAvailable, true);
      if (held.has(name)) return callback(null);
      held.add(name);
      try { return await callback({name}); } finally { held.delete(name); }
    },
  };
};
const boot = (disk, transport, locks) => {
  const module = {exports: {}};
  instantiate(module, disk, transport, locks === null ? {} : {locks});
  return module.exports;
};
const wire = value => JSON.parse(JSON.stringify(value));
const WAL = 'territory:pve-victory-wal:v1:' + playerId;
const EVIDENCE = 'territory:pve-victory-predecessor:v1:' + playerId;

async function scenario(change) {
  const disk = storage();
  const locks = lockManager();
  const row = {};
  let writes = 0;
  let commits = 0;
  const hooks = {};
  const transport = {
    user: playerId,
    from(table) {
      assert.equal(table, 'players');
      const filters = {};
      let columns;
      return {
        select() { return this; },
        eq(k, v) { filters[k] = v; return this; },
        update(patch) { columns = structuredClone(patch); return this; },
        async maybeSingle() {
          assert.equal(filters.id, playerId);
          if (!columns) {
            if (hooks.readFails?.()) return {error: {message: 'offline read'}};
            return {data: structuredClone(row)};
          }
          const n = ++writes;
          await hooks.beforeWrite?.(n, columns);
          if (hooks.offline?.(n)) return {error: {message: 'offline before commit'}};
          const matches = ['updated_at', 'gold', 'gems'].every(k => row[k] === filters[k]);
          if (matches) {
            Object.assign(row, structuredClone(columns));
            commits++;
            // #638: the live guard assigns its own revision.
            row.updated_at = new Date(Date.parse(filters.updated_at) + 60_000).toISOString();
            hooks.afterCommit?.(n);
          }
          if (hooks.lose?.(n)) return {error: {message: 'lost reply'}};
          return matches ? {data: {updated_at: row.updated_at, gold: row.gold, gems: row.gems}} : {data: null};
        },
      };
    },
  };

  const game = boot(storage(), transport, locks);
  const hero = game.createInitialGame();
  Object.assign(row, {id: playerId, game_state: game.putInBelt(hero, 'potion_hp_1', game.beltContext(hero, 0)),
    updated_at: '2026-11-01T00:00:00.000Z'});
  row.gold = row.game_state.player.gold;
  row.gems = row.game_state.player.gems;
  const load = client => client.loadCloudSave(playerId, 'Fixture');

  // Session 1: stones are saved, the potion autosave is the predecessor.
  const first = boot(disk, transport, locks);
  const loaded = await load(first);
  const paid = first.spendStones(loaded.state, first.PVE_STONE_COST);
  assert.equal(await first.saveCloudSave(playerId, paid), true);
  assert.equal(first.unconfirmedSave(playerId), null, 'acknowledged save leaves no evidence');
  const used = first.consumeBelt(paid, 0);
  const enemy = first.generateChapter(used.currentChapter).enemies[0];
  const victory = first.recordBattleResult(used, enemy, {gold: enemy.rewardGold, xp: enemy.rewardXp});
  const predecessorWrite = writes + 1;
  hooks.lose = n => n === predecessorWrite;
  if (change === 'notCommitted' || change === 'peerIdentical') hooks.offline = n => n === predecessorWrite;
  if (change === 'revisionBack') {
    hooks.afterCommit = n => {
      if (n === predecessorWrite) row.updated_at = new Date(Date.parse('2026-11-01T00:00:00.000Z') - 1).toISOString();
    };
  }
  if (change === 'rpcEdit') {
    hooks.afterCommit = n => {
      if (n !== predecessorWrite) return;
      row.game_state = {...row.game_state, clanHallLevel: 2};
      row.updated_at = new Date(Date.parse(row.updated_at) + 1000).toISOString();
    };
  }
  if (change === 'stagedFirst') {
    // Observer path: victory staged before the queued predecessor is sent.
    assert.ok(first.stagePveVictoryJournal(playerId, victory, used.player));
    assert.equal(disk.getItem(EVIDENCE), null);
    assert.equal(await first.saveCloudSave(playerId, used), false);
  } else if (change === 'rewardBase') {
    // The win was calculated on another wallet than the sent save carries.
    assert.equal(await first.saveCloudSave(playerId, used), false);
    assert.ok(first.stagePveVictoryJournal(playerId, victory, {...used.player, gold: used.player.gold + 5}));
    assert.equal(disk.getItem(EVIDENCE), null);
    const fresh = boot(disk, transport, locks);
    const before = writes;
    const result = await fresh.recoverPveVictoryOnBoot(playerId, await load(fresh));
    return {result, writes, beforeWrites: before, row, disk};
  } else if (change === 'lostBeforeStage') {
    // unresolvedSaves path: the reply was already lost when the win was staged.
    assert.equal(await first.saveCloudSave(playerId, used), false);
    assert.ok(first.stagePveVictoryJournal(playerId, victory, used.player));
  } else {
    // In-flight path: stage while the predecessor request is on the wire.
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let markSent;
    const sent = new Promise(resolve => { markSent = resolve; });
    hooks.beforeWrite = async n => { if (n === predecessorWrite) { markSent(); await held; } };
    const saving = first.saveCloudSave(playerId, used);
    await sent;
    assert.ok(first.stagePveVictoryJournal(playerId, victory, used.player));
    release();
    assert.equal(await saving, false);
    hooks.beforeWrite = undefined;
  }
  const journal = disk.getItem(WAL);
  const evidence = disk.getItem(EVIDENCE);
  assert.ok(journal, change);
  assert.ok(evidence, change + ': evidence bound');
  assert.equal(JSON.parse(evidence).journal, journal);
  hooks.lose = undefined;
  hooks.offline = undefined;
  hooks.afterCommit = undefined;
  // The app is killed here: no victory write was attempted.
  assert.equal(writes, predecessorWrite);
  assert.equal(row.game_state.chapterWins, 0);

  if (change === 'peerBeforeLoad') {
    const peer = boot(storage(), transport, lockManager());
    const other = await load(peer);
    assert.equal(await peer.saveCloudSave(playerId, {...other.state, appearance: 'm1'}), true);
  }
  if (change === 'walletBeforeLoad') row.gems++;
  if (change === 'peerIdentical') {
    // A peer commits the very same state and wallet with its own write ID.
    const peer = boot(storage(), transport, lockManager());
    const other = await load(peer);
    assert.equal(await peer.saveCloudSave(playerId, peer.consumeBelt(other.state, 0)), true);
    const mine = JSON.parse(evidence).save;
    assert.notEqual(row.game_state.saveWriteId, mine.writeId);
    assert.deepEqual({...wire(row.game_state), saveWriteId: 0}, {...wire(mine.state), saveWriteId: 0});
  }
  if (change === 'walChanged') {
    const different = JSON.parse(journal);
    different.snapshot.chapterWins += 1;
    disk.setItem(WAL, JSON.stringify(different));
  }
  const victoryWrite = writes + 1;
  if (change === 'lostAck') hooks.lose = n => n === victoryWrite;
  if (change === 'lostAckTwice') hooks.lose = n => n === victoryWrite || n === victoryWrite + 1;
  if (change === 'peerDuringSave' || change === 'walletDuringSave') {
    hooks.beforeWrite = async n => {
      if (n !== victoryWrite) return;
      if (change === 'walletDuringSave') { row.gems++; return; }
      const peer = boot(storage(), transport, lockManager());
      const other = await load(peer);
      assert.equal(await peer.saveCloudSave(playerId, {...other.state, appearance: 'm1'}), true);
    };
  }
  if (change === 'offlineSave') {
    hooks.offline = n => n >= victoryWrite;
    hooks.readFails = () => true;
  }

  // Session 2: a cold boot.
  const busyLock = change === 'busy' ? 'territory:pve-victory-predecessor:v1:' + playerId : null;
  const bootLocks = change === 'noLocks' ? null : locks;
  const fresh = boot(disk, transport, bootLocks);
  hooks.readFails = undefined;
  const profile = await load(fresh);
  if (change === 'offlineSave') hooks.readFails = () => true;
  const beforeRow = wire(row);
  const beforeWrites = writes;
  let result;
  if (busyLock) {
    result = await locks.request(busyLock, {ifAvailable: true, mode: 'exclusive'},
      () => fresh.recoverPveVictoryOnBoot(playerId, profile));
  } else if (change === 'twoTabs') {
    const peerTab = boot(disk, transport, locks);
    const peerProfile = await load(peerTab);
    result = await Promise.all([
      fresh.recoverPveVictoryOnBoot(playerId, profile),
      peerTab.recoverPveVictoryOnBoot(playerId, peerProfile),
    ]);
  } else {
    result = await fresh.recoverPveVictoryOnBoot(playerId, profile);
  }
  hooks.readFails = undefined;
  hooks.beforeWrite = undefined;
  hooks.offline = undefined;
  hooks.lose = undefined;
  return {disk, row, journal, evidence, victory, used, result, writes, beforeWrites, beforeRow, commits, transport, locks, load};
}

const expectRecovered = (label, s, victoryWrites) => {
  const result = Array.isArray(s.result) ? s.result.find(Boolean) : s.result;
  assert.equal(result?.recovered, true, label);
  assert.equal(result.state.chapterWins, 1, label);
  assert.equal(s.row.game_state.chapterWins, 1, label);
  assert.equal(s.row.game_state.belt[0].qty, 2, label);
  assert.equal(s.row.gold, s.victory.player.gold, label);
  assert.equal(s.row.gems, s.victory.player.gems, label);
  assert.equal(s.row.game_state.player.xp, s.victory.player.xp, label);
  assert.equal(s.disk.getItem(WAL), null, label);
  assert.equal(s.disk.getItem(EVIDENCE), null, label);
  assert.equal(s.writes - s.beforeWrites, victoryWrites, label + ': victory writes');
};
const expectBlocked = (label, s, {evidenceKept, writes = 0, journal = s.journal}) => {
  assert.equal(s.result, null, label);
  assert.equal(s.disk.getItem(WAL), journal, label + ': WAL kept verbatim');
  assert.equal(s.disk.getItem(EVIDENCE), evidenceKept ? s.evidence : null, label + ': evidence');
  assert.equal(s.writes - s.beforeWrites, writes, label + ': writes');
  assert.equal(s.row.game_state.chapterWins, 0, label + ': no victory applied');
  assert.equal(s.row.game_state.belt[0].qty, 2, label);
};

for (const change of ['inflight', 'stagedFirst', 'lostBeforeStage']) {
  expectRecovered(change, await scenario(change), 1);
  console.log('PASS #466 cold recovery continues own predecessor:', change);
}
{
  // The victory commit's reply is lost too: settle it by write ID, then save once more.
  const s = await scenario('lostAck');
  expectRecovered('lostAck', s, 2);
  console.log('PASS #466 cold recovery after lost victory reply');
}
{
  // The predecessor never committed: the ordinary same-revision path applies.
  const s = await scenario('notCommitted');
  assert.equal(s.result?.recovered, true);
  assert.equal(s.row.game_state.chapterWins, 1);
  assert.equal(s.disk.getItem(WAL), null);
  assert.equal(s.disk.getItem(EVIDENCE), null);
  console.log('PASS #466 uncommitted predecessor recovered by the original CAS');
}
{
  const s = await scenario('twoTabs');
  assert.equal(s.result.filter(r => r?.recovered).length, 1, 'exactly one tab continues');
  assert.equal(s.result.filter(r => r === null).length, 1);
  expectRecovered('twoTabs', s, 1);
  console.log('PASS #466 two tabs: one owner lock, one victory write');
}
for (const [change, evidenceKept] of [['busy', true], ['noLocks', true], ['walChanged', true]]) {
  const s = await scenario(change);
  const journal = change === 'walChanged' ? s.disk.getItem(WAL) : s.journal;
  expectBlocked(change, s, {evidenceKept, journal});
  assert.deepEqual(wire(s.row), s.beforeRow);
  console.log('PASS #466 cold recovery declined, nothing changed:', change);
}
{
  const s = await scenario('rewardBase');
  assert.equal(s.result, null);
  assert.equal(s.writes, s.beforeWrites);
  assert.equal(s.row.game_state.chapterWins, 0);
  console.log('PASS #466 no evidence when the win used another wallet');
}
{
  // Both victory replies are lost: refuse the stale token, the next boot acknowledges.
  const s = await scenario('lostAckTwice');
  assert.equal(s.result, null);
  assert.equal(s.row.game_state.chapterWins, 1);
  assert.equal(s.disk.getItem(WAL), s.journal);
  const again = boot(s.disk, s.transport, s.locks);
  const writes = s.writes;
  const result = await again.recoverPveVictoryOnBoot(playerId, await s.load(again));
  assert.equal(result?.recovered, true);
  assert.equal(s.writes, writes);
  assert.equal(s.disk.getItem(WAL), null);
  assert.equal(s.disk.getItem(EVIDENCE), null);
  console.log('PASS #466 double lost victory reply acknowledged by next boot without another write');
}
for (const change of ['peerBeforeLoad', 'walletBeforeLoad', 'rpcEdit', 'peerIdentical', 'revisionBack']) {
  const s = await scenario(change);
  expectBlocked(change, s, {evidenceKept: false});
  assert.deepEqual(wire(s.row), s.beforeRow);
  console.log('PASS #466 newer cloud row is not ours, evidence retired, WAL kept:', change);
}
for (const change of ['peerDuringSave', 'walletDuringSave']) {
  const s = await scenario(change);
  expectBlocked(change, s, {evidenceKept: false, writes: change === 'peerDuringSave' ? 2 : 1});
  if (change === 'peerDuringSave') assert.equal(s.row.game_state.appearance, 'm1');
  console.log('PASS #466 CAS keeps the concurrent change, evidence retired:', change);
}
{
  // Offline during the victory write: keep everything, then a later boot succeeds.
  const s = await scenario('offlineSave');
  expectBlocked('offlineSave', s, {evidenceKept: true, writes: 1});
  const again = boot(s.disk, s.transport, s.locks);
  const result = await again.recoverPveVictoryOnBoot(playerId, await s.load(again));
  assert.equal(result?.recovered, true);
  assert.equal(s.row.game_state.chapterWins, 1);
  assert.equal(s.disk.getItem(WAL), null);
  assert.equal(s.disk.getItem(EVIDENCE), null);
  const third = boot(s.disk, s.transport, s.locks);
  const plain = await third.recoverPveVictoryOnBoot(playerId, await s.load(third));
  assert.deepEqual(plain && {recovered: plain.recovered, wins: plain.state.chapterWins}, {recovered: false, wins: 1});
  console.log('PASS #466 offline victory write retried on next boot, applied once');
}
{
  // #649: cold recovery declined, the player enters with the cloud save.
  // The WAL is archived verbatim, nothing is written, the evidence is retired.
  const s = await scenario('busy');
  const writes = s.writes;
  const entry = boot(s.disk, s.transport, s.locks);
  const out = await entry.continuePveVictoryFromCloud(playerId, await s.load(entry));
  assert.equal(out?.archived, true);
  assert.equal(s.disk.getItem(WAL), null);
  assert.equal(s.disk.getItem('territory:pve-victory-unresolved:v1:' + playerId + ':0'), s.journal);
  assert.equal(s.disk.getItem(EVIDENCE), null);
  assert.equal(s.writes, writes);
  console.log('PASS #466/#649 cloud entry archives the WAL and retires its evidence');
}
console.log('PASS #466 production cold recovery: own predecessor continued, every unproven case blocked');
