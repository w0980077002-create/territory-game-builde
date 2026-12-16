// #125/#466: separate browser module instances and persistent per-device WAL.
// Mock Supabase transport and identity. Scope deterministic clocks and rolls to selected clients.
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {coldPredecessorMatches, tryColdRecovery} from './fixtures/cold-recovery-boot.mjs';
import {
  bindPredecessor, capturePredecessor, clearConfirmedPredecessor, clearConflictedPredecessor,
  evidenceKey, readBoundPredecessor, withEvidenceLock,
} from './fixtures/cold-recovery-evidence.mjs';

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
const instantiate = new Function('module','localStorage','transport','Math','Date',bundle.outputFiles[0].text);
const storage = () => {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key,value) => values.set(key,value),
    removeItem: key => values.delete(key),
  };
};
function boot(disk, transport, math = Math, clock = Date) {
  const module = {exports:{}};
  instantiate(module,disk,transport,math,clock);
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

// Two independent clients can choose the same millisecond for the same CAS base.
// Scope the clock to these module instances, without altering the host process.
class SameTick extends Date {
  static now() { return Date.parse('2026-12-01T12:00:00.000Z'); }
  constructor(...args) { super(...(args.length ? args : [SameTick.now()])); }
}
const wire = value => JSON.parse(JSON.stringify(value));
const observations = new Map();
// #466: everything except the per-request write ID may coincide (#616).
const withoutWriteId = value => {
  const copy = wire(value);
  for (const state of [copy?.columns?.game_state, copy?.request?.columns?.game_state, copy?.row?.game_state]) {
    if (state) delete state.saveWriteId;
  }
  return copy;
};

function checkColdPredecessor(disk, journalText, profile) {
  const captured = readBoundPredecessor(disk, playerId, journalText);
  assert.equal(coldPredecessorMatches(playerId, journalText, captured, profile), true);
  // #639: the server assigns its own revision. Any later revision with our
  // ID, wallet and full state is ours; the client's proposal is irrelevant.
  assert.equal(coldPredecessorMatches(playerId, journalText, captured, {
    ...profile, saveRevision: new Date(Date.parse(profile.saveRevision) + 60_000).toISOString(),
  }), true, 'server-assigned revision');
  // Keep every base field intact so only the journal binding rejects a
  // different victory. A changed base revision is a separate negative case.
  const differentVictory = JSON.parse(journalText);
  differentVictory.snapshot.chapterWins += 1;
  const rejected = [
    ['same base, different victory', playerId, JSON.stringify(differentVictory), captured, profile],
    ['same JSON, different journal bytes', playerId, journalText + '\n', captured, profile],
    ['missing capture', playerId, journalText, null, profile],
    ['other owner', 'other-player', journalText, captured, profile],
    ['different WAL', playerId, JSON.stringify({...JSON.parse(journalText), baseRevision: profile.saveRevision}), captured, profile],
    ['read missing', playerId, journalText, captured, null],
    ['revision not advanced', playerId, journalText, captured, {
      ...profile, saveRevision: JSON.parse(journalText).baseRevision,
    }],
    ['revision before base', playerId, journalText, captured, {
      ...profile, saveRevision: new Date(Date.parse(JSON.parse(journalText).baseRevision) - 1).toISOString(),
    }],
    ['wallet changed at same revision', playerId, journalText, captured, {...profile, walletGems: profile.walletGems + 1}],
  ];
  for (const [label, patch] of [
    ['legacy', state => { delete state.saveWriteId; }],
    ['peer write', state => { state.saveWriteId = '00000000-0000-4000-8000-000000000000'; }],
    ['same ID, different belt', state => { state.belt[0].qty += 1; }],
  ]) {
    const savedGameState = wire(profile.savedGameState);
    patch(savedGameState);
    rejected.push([label, playerId, journalText, captured, {...profile, savedGameState}]);
  }
  for (const [label, ...args] of rejected) {
    assert.equal(coldPredecessorMatches(...args), false, label);
  }
  const {request} = captured;
  const id = request.columns.game_state.saveWriteId;
  const scratch = storage();
  const blocked = {...scratch, setItem() { throw new Error('QuotaExceededError'); }};
  const ignored = {...scratch, setItem() {}};
  assert.equal(capturePredecessor(blocked, playerId, request), false);
  assert.equal(capturePredecessor(ignored, playerId, request), false);
  assert.equal(readBoundPredecessor(scratch, playerId, journalText), null);
  assert.equal(capturePredecessor(scratch, playerId, request), true);
  assert.equal(bindPredecessor(blocked, playerId, id, journalText), false);
  assert.equal(bindPredecessor(ignored, playerId, id, journalText), false);
  assert.equal(readBoundPredecessor(scratch, playerId, journalText), null);
  assert.equal(bindPredecessor(scratch, playerId, id + '-other', journalText), false);
  const journal = JSON.parse(journalText);
  assert.equal(bindPredecessor(scratch, playerId, id, JSON.stringify({...journal, playerId: 'other-player'})), false);
  assert.equal(bindPredecessor(scratch, playerId, id, JSON.stringify({...journal, baseRevision: profile.saveRevision})), false);
  const unreadable = {...scratch, getItem() { throw new Error('Storage denied'); }};
  assert.equal(readBoundPredecessor(unreadable, playerId, journalText), null);
  assert.equal(bindPredecessor(unreadable, playerId, id, journalText), false);
  assert.equal(bindPredecessor(scratch, playerId, id, journalText), true);
  const linked = scratch.getItem(evidenceKey(playerId));
  assert.equal(bindPredecessor(scratch, playerId, id, journalText), true);
  assert.equal(bindPredecessor(scratch, playerId, id, JSON.stringify(differentVictory)), false);
  assert.equal(capturePredecessor(scratch, playerId, {...request, columns: {
    ...request.columns, game_state: {...request.columns.game_state, saveWriteId: id + '-other'},
  }}), false);
  assert.equal(scratch.getItem(evidenceKey(playerId)), linked);
  assert.equal(readBoundPredecessor(scratch, 'other-player', journalText), null);
  scratch.setItem(evidenceKey(playerId), '{truncated');
  assert.equal(capturePredecessor(scratch, playerId, request), false);
  assert.equal(bindPredecessor(scratch, playerId, id, journalText), false);
  assert.equal(readBoundPredecessor(scratch, playerId, journalText), null);
  assert.equal(scratch.getItem(evidenceKey(playerId)), '{truncated');
  console.log('PASS #466 durable predecessor: unbound, missing, corrupt and denied storage fail closed');
  console.log('PASS #466 cold predecessor evidence: exact own write matched,', rejected.length, 'incompatible cases refused');
}

const coldCommitCases = ['belt:coldConcurrent', 'belt:coldLostVictoryAck', 'belt:coldPeerSave', 'belt:coldWalletChange'];
const coldBootCases = ['belt:bootAck', 'belt:bootLostAck', 'belt:bootBusy', 'belt:bootNoLocks',
  'belt:bootWalChanged', 'belt:bootEvidenceChanged', 'belt:bootPeerSave', 'belt:bootWallet',
  'belt:bootPeerBeforeLoad', 'belt:bootWalletBeforeLoad'];
const conflictCases = [
  ...coldBootCases,
  ...coldCommitCases,
  'belt:ownFirst', 'belt:peerFirst', 'belt:currentWins', 'belt:legacyWins', 'belt:cold',
  'belt:ok', 'belt:before', 'belt:lost', 'belt:serverRevision', 'belt:lostRpcEdit', 'belt:timeout', 'belt:other',
  'revision', 'gold', 'gems', 'lostAck', 'legacy', 'legacyAck', 'unchanged',
  'inflight', 'reload', 'inflightPurchase', 'inflightMismatch', 'inflightExternal', 'inflightRefresh',
].map(change => ({change}));

for (const {change, material} of [...conflictCases, ...campaignCases]) {
  const mixedClient = change === 'belt:currentWins' || change === 'belt:legacyWins';
  const race = mixedClient || change === 'belt:ownFirst' || change === 'belt:peerFirst';
  const testColdCommit = coldCommitCases.includes(change);
  const testColdBoot = coldBootCases.includes(change);
  const restartBeforeVictoryWrite = change === 'belt:cold' || testColdCommit || testColdBoot;
  const serverRevision = change === 'belt:serverRevision' || change === 'belt:lostRpcEdit';
  const lostReply = change === 'belt:lost' || serverRevision;
  const clock = race ? SameTick : Date;
  const requests = [];
  let beforeSend;
  const captureKey = evidenceKey(playerId);

  const disk = storage();
  let attempts = 0;
  let committedWrites = 0;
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
              if (restartBeforeVictoryWrite) {
                beforeSend = wire({filters, columns});
                assert.equal(capturePredecessor(disk, playerId, beforeSend), true);
              }
              markSent();
              await held;
              if (change === 'belt:before') return {error:{message:'offline before commit'}};
            }
            assert.deepEqual(Object.keys(filters).sort(),['gems','gold','id','updated_at']);
            const matches = Object.entries(filters).every(([key,value])=>row[key]===value);
            if (race) requests.push({held: !!held, matches, request: wire({filters, columns})});
            if (matches) {
              Object.assign(row, race ? wire(columns) : columns);
              committedWrites++;
              // #638: the live economy guard ignores the proposed updated_at
              // and assigns clock_timestamp(), here a minute ahead of the client.
              if (serverRevision) row.updated_at = new Date(Date.parse(columns.updated_at) + 60_000).toISOString();
              if (held && change === 'belt:lostRpcEdit') {
                // A server RPC edits game_state after our commit. It keeps
                // the stored write ID, wallet and moves the revision again.
                row.game_state = {...structuredClone(row.game_state), clanHallLevel: 2};
                row.updated_at = new Date(Date.parse(row.updated_at) + 1000).toISOString();
              }
            }
            // Lose the pending device's reply even if its CAS lost the race.
            if (held && (race || lostReply || restartBeforeVictoryWrite)) return {error:{message:'lost autosave reply'}};
            if (!matches) return {data:null};
            if (['belt:coldLostVictoryAck', 'belt:bootLostAck'].includes(change) && attempts === 3) {
              return {error:{message:'lost victory reply after commit'}};
            }
            if (held && change === 'belt:timeout') throw Error('timeout after autosave commit');
            if (['replyLost', 'xpConflict', 'lostAck', 'legacyAck'].includes(change)) return {error:{message:'simulated reply loss'}};
          }
          return {data:structuredClone(row)};
        },
      };
    },
  };
  // Model the legacy payload at the wire boundary. Both clients retain the
  // same owner, revision and wallet filters; the legacy payload omits the ID.
  const legacyTransport = {
    ...transport,
    from(table) {
      const query = transport.from(table);
      const update = query.update;
      query.update = patch => {
        const legacy = wire(patch);
        delete legacy.game_state.saveWriteId;
        return update.call(query, legacy);
      };
      return query;
    },
  };
  const first = boot(storage(), mixedClient ? legacyTransport : transport, Math, clock);
  const math = Object.create(Math);
  const second = boot(disk,transport,math,clock);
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
    // Both devices read the same paid revision before either potion write.
    const peer = race ? await load(first) : null;
    const sendPeer = () => first.saveCloudSave(playerId, first.consumeBelt(peer.state, 0));
    const used = second.consumeBelt(paid, 0);
    assert.equal(used.belt[0].qty, 2);
    const enemy = second.generateChapter(used.currentChapter).enemies[0];
    if (race) math.random = () => 0.9;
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
    if (restartBeforeVictoryWrite) {
      assert.ok(beforeSend && evidence);
      // At this crash point, the staged victory and the sent request both
      // exist, but no durable link authorizes use of that request.
      assert.equal(readBoundPredecessor(disk, playerId, evidence), null);
      assert.equal(bindPredecessor(disk, playerId, beforeSend.columns.game_state.saveWriteId, evidence), true);
    }
    if (change === 'belt:peerFirst' || change === 'belt:legacyWins') assert.equal(await sendPeer(), true);
    if (change === 'belt:other') {
      const other = await load(first);
      assert.ok(await first.saveCloudSave(playerId, {...other.state, appearance:'m1'}));
    }
    release();
    assert.equal(await finished, change === 'belt:ok' ? 'saved' : 'error');
    controller.stop();
    if (race) {
      const ownFirst = change === 'belt:ownFirst' || change === 'belt:currentWins';
      if (ownFirst) assert.equal(await sendPeer(), false);
      // Ignore the preceding stone payment. Only the first potion update commits.
      const pair = requests.slice(1);
      assert.deepEqual(pair.map(r => r.matches), [true, false]);
      assert.equal(pair[0].held, ownFirst);
      assert.notEqual(pair[0].held, pair[1].held);
      assert.deepEqual(withoutWriteId(pair[0].request), withoutWriteId(pair[1].request));
      const ids = pair.map(r => r.request.columns.game_state.saveWriteId);
      if (mixedClient) {
        assert.equal(pair.find(r => !r.held).request.columns.game_state.saveWriteId, undefined);
        assert.match(pair.find(r => r.held).request.columns.game_state.saveWriteId, /^.{32,}$/);
      } else {
        assert.ok(ids.every(id => typeof id === 'string' && id.length >= 32));
        assert.notEqual(ids[0], ids[1]);
      }
      const request = pair[0].request;
      assert.equal(request.filters.updated_at, JSON.parse(evidence).baseRevision);
      assert.notEqual(request.columns.updated_at, request.filters.updated_at);
      assert.deepEqual(wire(row), {id: playerId, ...request.columns});
      if (!mixedClient) observations.set(change, {request, row: wire(row), journal: JSON.parse(evidence)});
    }

    // #466 fix: a lost reply is settled by one owner-scoped read. Only this
    // device's own write ID at the revision it sent confirms the autosave;
    // a peer's identical-looking write (peerFirst) or another change stays blocked.
    const confirmed = ['belt:ok', 'belt:before', 'belt:lost', 'belt:serverRevision', 'belt:timeout', 'belt:ownFirst', 'belt:currentWins'].includes(change);
    // A cold boot discards unresolvedSaves before the first victory write.
    if (!restartBeforeVictoryWrite) assert.equal(await second.persistPveVictoryJournal(playerId, victory), confirmed);
    if (race) assert.equal(attempts, confirmed ? 4 : 3);
    if (restartBeforeVictoryWrite) assert.equal(attempts, 2);
    const committed = structuredClone(row);
    if (change === 'belt:other') assert.equal(row.game_state.appearance, 'm1');
    const writes = attempts;
    const fresh = boot(disk, transport, Math, clock);
    const profile = await load(fresh);
    if (restartBeforeVictoryWrite) checkColdPredecessor(disk, evidence, profile);
    if (race) {
      const expected = wire(row);
      assert.deepEqual(wire(profile.savedGameState), expected.game_state);
      assert.equal(profile.saveRevision, expected.updated_at);
      assert.equal(profile.walletGold, expected.gold);
      assert.equal(profile.walletGems, expected.gems);
    }
    if (restartBeforeVictoryWrite) {
      const busy = {request(_name, _options, callback) { return callback(null); }};
      const capture = disk.getItem(captureKey);
      const optionalRecovery = await withEvidenceLock(busy, playerId, () => {
        assert.fail('Busy lock must decline the optional recovery path');
      });
      assert.equal(optionalRecovery, false);
      assert.equal(disk.getItem(captureKey), capture);
      assert.equal(disk.getItem(key), evidence);
    }
    const result = await fresh.recoverPveVictoryOnBoot(playerId, profile);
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
    if (testColdBoot) {
      const peerBeforeLoad = change === 'belt:bootPeerBeforeLoad';
      const walletBeforeLoad = change === 'belt:bootWalletBeforeLoad';
      const savePeerAppearance = async () => {
        const other = await load(first);
        assert.equal(await first.saveCloudSave(playerId, {...other.state, appearance:'m1'}), true);
        assert.equal(row.game_state.appearance, 'm1');
        assert.notEqual(row.updated_at, committed.updated_at);
      };
      if (peerBeforeLoad) await savePeerAppearance();
      if (walletBeforeLoad) {
        row.gems++;
        assert.equal(row.updated_at, committed.updated_at);
      }
      let expectedRejectedRow = wire(row);
      let expectedLocalCapture = disk.getItem(captureKey);
      const writer = boot(disk, transport);
      const locks = change === 'belt:bootNoLocks' ? null : {
        request(_name, _options, callback) { return callback(change === 'belt:bootBusy' ? null : {}); },
      };
      let profileReads = 0;
      let victoryCalls = 0;
      let rereads = 0;
      const candidate = await tryColdRecovery({
        locks, disk, owner: playerId, journalKey: key,
        async readProfile() {
          profileReads++;
          const exact = await load(writer);
          if (change === 'belt:bootWalChanged') {
            const different = JSON.parse(evidence);
            different.snapshot.chapterWins += 1;
            disk.setItem(key, JSON.stringify(different));
          }
          if (change === 'belt:bootEvidenceChanged') {
            // Model a tab that does not cooperate with the recovery lock.
            const replaced = JSON.parse(expectedLocalCapture);
            replaced.request.columns.game_state.saveWriteId += '-replacement';
            expectedLocalCapture = JSON.stringify(replaced);
            disk.setItem(captureKey, expectedLocalCapture);
          }
          return exact;
        },
        async saveVictory(snapshot) {
          victoryCalls++;
          if (change === 'belt:bootPeerSave') await savePeerAppearance();
          if (change === 'belt:bootWallet') row.gems++;
          expectedRejectedRow = wire(row);
          return writer.saveCloudSave(playerId, snapshot);
        },
        async rereadAndRecover(snapshot) {
          rereads++;
          const fromCloud = boot(disk, transport);
          const observed = await load(fromCloud);
          // In the candidate path acknowledge only the submitted victory. The
          // existing boot recovery performs its exact journal comparison.
          if (observed.state.chapterWins !== snapshot.chapterWins) return null;
          return fromCloud.recoverPveVictoryOnBoot(playerId, observed);
        },
        async readCurrent() {
          const {data} = await transport.from('players').select().eq('id', playerId).maybeSingle();
          return data;
        },
      });
      const accepted = ['belt:bootAck', 'belt:bootLostAck'].includes(change);
      const raced = ['belt:bootPeerSave', 'belt:bootWallet'].includes(change);
      const available = !['belt:bootBusy', 'belt:bootNoLocks'].includes(change);
      assert.equal(profileReads, Number(available));
      assert.equal(victoryCalls, Number(accepted || raced), `${change}: victory writes requested`);
      assert.equal(rereads, victoryCalls);
      assert.equal(candidate?.recovered === true, accepted);
      assert.equal(attempts, writes + Number(accepted || raced) + Number(peerBeforeLoad || change === 'belt:bootPeerSave'));
      assert.equal(row.game_state.chapterWins, accepted ? 1 : 0);
      assert.equal(row.game_state.belt[0].qty, 2);
      assert.equal(row.gold, accepted ? victory.player.gold : paid.player.gold);
      if (accepted) {
        assert.equal(disk.getItem(key), null);
        assert.equal(disk.getItem(captureKey), null);
      } else {
        const expectedJournal = JSON.parse(evidence);
        if (change === 'belt:bootWalChanged') expectedJournal.snapshot.chapterWins += 1;
        assert.deepEqual(JSON.parse(disk.getItem(key)), expectedJournal);
        const finalConflict = raced || peerBeforeLoad || walletBeforeLoad;
        assert.equal(disk.getItem(captureKey), finalConflict ? null : expectedLocalCapture, change);
        assert.deepEqual(wire(row), expectedRejectedRow, change);
      }
      console.log('PASS #466 cold boot integration:', change);
      continue;
    }
    if (testColdCommit) {
      // Explicitly exercise the proposed handoff in the fixture. Boot recovery
      // on main still refuses this WAL; never call this path in the game.
      const journalText = disk.getItem(key);
      const captured = readBoundPredecessor(disk, playerId, journalText);
      const snapshot = JSON.parse(journalText).snapshot;
      const precedingWrites = committedWrites;
      // The writer reloads once and acquires the confirmed predecessor token.
      // Its ordinary CAS still applies at commit, even if the proof just passed.
      assert.equal(coldPredecessorMatches(playerId, journalText, captured, profile), true);
      if (change === 'belt:coldConcurrent') {
        // Both fresh instances read the same predecessor with the same WAL.
        const peerDisk = storage();
        peerDisk.setItem(key, journalText);
        peerDisk.setItem(captureKey, disk.getItem(captureKey));
        const peer = boot(peerDisk, transport);
        const peerProfile = await load(peer);
        assert.equal(coldPredecessorMatches(playerId, peerDisk.getItem(key),
          readBoundPredecessor(peerDisk, playerId, journalText), peerProfile), true);
        const results = await Promise.all([
          fresh.saveCloudSave(playerId, snapshot), peer.saveCloudSave(playerId, snapshot),
        ]);
        assert.equal(results.filter(Boolean).length, 1);
        assert.equal(attempts, writes + 2);
        assert.equal(peerDisk.getItem(key), journalText);
      } else if (change === 'belt:coldPeerSave' || change === 'belt:coldWalletChange') {
        if (change === 'belt:coldPeerSave') {
          const other = await load(first);
          assert.equal(await first.saveCloudSave(playerId, {...other.state, appearance:'m1'}), true);
          assert.notEqual(row.updated_at, profile.saveRevision);
        } else {
          // Some wallet operations leave updated_at unchanged.
          row.gems += 1;
          assert.equal(row.updated_at, profile.saveRevision);
        }
        const newer = wire(row);
        const newerWrites = committedWrites;
        assert.equal(await fresh.saveCloudSave(playerId, snapshot), false);
        assert.equal(fresh.saveBlocked.has(playerId), true);
        assert.deepEqual(wire(row), newer);
        assert.equal(committedWrites, newerWrites);
        const restarted = boot(disk, transport);
        const retryWrites = attempts;
        assert.equal(await restarted.recoverPveVictoryOnBoot(playerId, await load(restarted)), null);
        assert.equal(attempts, retryWrites);
        assert.equal(disk.getItem(key), journalText);
        // Single-threaded test fixture, paired with the real lock browser case.
        // The mock server read is scoped to the same owner as the rejected write.
        const writeId = captured.request.columns.game_state.saveWriteId;
        assert.equal(await clearConflictedPredecessor(disk, playerId, writeId, journalText, async () => {
          const {data} = await transport.from('players').select().eq('id', playerId).maybeSingle();
          return data;
        }), true);
        assert.equal(disk.getItem(captureKey), null);
        assert.equal(disk.getItem(key), journalText);
        assert.equal(attempts, retryWrites);
        assert.deepEqual(wire(row), newer);
        console.log('PASS #466 cold commit preserves newer cloud state:', change);
        continue;
      } else {
        assert.equal(await fresh.saveCloudSave(playerId, snapshot), false);
        assert.equal(attempts, writes + 1);
      }
      assert.equal(committedWrites, precedingWrites + 1);
      assert.equal(row.game_state.chapterWins, paid.chapterWins + 1);
      assert.equal(row.game_state.belt[0].qty, 2);
      assert.equal(row.gold, victory.player.gold);
      assert.equal(row.xp, victory.player.xp);
      assert.equal(row.gems, victory.player.gems);
      assert.equal(disk.getItem(key), journalText);
      // Crash before deleting the WAL. Existing recovery acknowledges an exact
      // cloud victory after restart without another write, even after lost ACK.
      const restarted = boot(disk, transport);
      const retryWrites = attempts;
      const saved = wire(row);
      const recovered = await restarted.recoverPveVictoryOnBoot(playerId, await load(restarted));
      assert.equal(recovered?.recovered, true);
      assert.equal(recovered.state.chapterWins, snapshot.chapterWins);
      assert.equal(disk.getItem(key), null);
      assert.equal(attempts, retryWrites);
      assert.deepEqual(wire(row), saved);
      // Single-threaded fixture: use the real recovery outcome as the exact
      // confirmation signal. Browser coverage verifies the lock around cleanup.
      const writeId = captured.request.columns.game_state.saveWriteId;
      assert.equal(await clearConfirmedPredecessor(disk, playerId, writeId, journalText,
        () => recovered.recovered && disk.getItem(key) === null), true);
      assert.equal(disk.getItem(captureKey), null);
      console.log('PASS #466 cold commit acknowledged exactly once:', change);
      continue;
    }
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

// Even full JSON, wallet, proposed revision and exactly one successful change
// cannot identify the winning device. Never treat this match as a receipt.
assert.equal(observations.size, 2);
assert.deepEqual(withoutWriteId(observations.get('belt:ownFirst')), withoutWriteId(observations.get('belt:peerFirst')));
console.log('PASS #466 identical autosave evidence except write ID: own lost write confirmed, peer write blocked with journal retained');
