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
      export {createInitialGame} from './src/game/engine';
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
const instantiate = new Function('module','localStorage','transport',bundle.outputFiles[0].text);
const storage = () => {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key,value) => values.set(key,value),
    removeItem: key => values.delete(key),
  };
};
function boot(disk, transport) {
  const module = {exports:{}};
  instantiate(module,disk,transport);
  return module.exports;
}

for (const change of ['revision','gold','gems','lostAck','legacy','legacyAck','unchanged','inflight','reload','inflightPurchase','inflightMismatch','inflightExternal','inflightRefresh']) {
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
            if (pending) { markSent(); await pending; }
            assert.deepEqual(Object.keys(filters).sort(),['gems','gold','id','updated_at']);
            if (Object.entries(filters).some(([key,value])=>row[key]!==value)) return {data:null};
            Object.assign(row,columns);
            if (change==='lostAck' || change==='legacyAck') return {error:{message:'simulated reply loss'}};
          }
          return {data:structuredClone(row)};
        },
      };
    },
  };
  const first = boot(storage(),transport);
  const second = boot(disk,transport);
  const initial = first.createInitialGame();
  const row = {id:playerId, game_state:initial, updated_at:'2026-11-01T00:00:00.000Z',
    gold:initial.player.gold, gems:initial.player.gems};
  const load = client => client.loadCloudSave(playerId,'Fixture');
  const [a,b] = await Promise.all([load(first),load(second)]);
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
  const key = 'territory:pve-victory-wal:v1:'+playerId;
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
