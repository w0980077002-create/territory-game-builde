import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { build } from 'esbuild';

const req = createRequire(import.meta.url);
const ts = req('typescript');
const source = fs.readFileSync('src/game/progression.ts', 'utf8');
const ui = fs.readFileSync('src/components/home/HomeSheets.tsx', 'utf8');
const lootStrip = fs.readFileSync('src/components/ui/RewardLootStrip.tsx', 'utf8');
const shop = fs.readFileSync('src/game/engine.ts', 'utf8');
const result = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  reportDiagnostics: true,
});
assert.equal((result.diagnostics ?? []).filter(x => x.category === ts.DiagnosticCategory.Error).length, 0,
  'daily reward logic compiles without errors');
const exports = {};
const potion = {
  id: 'shop_potion_hp_large', name: 'Большое зелье здоровья', icon: '⚗️',
  type: 'potion', rarity: 'rare', description: 'Восстанавливает 150 HP мгновенно',
  effect: { stat: 'hp', value: 150, duration: 'instant' },
};
const belt = await build({ entryPoints: ['src/game/belt.ts'], bundle: true, write: false, platform: 'node', format: 'esm' });
const dependencies = {
  './belt': await import('data:text/javascript;base64,' + Buffer.from(belt.outputFiles[0].text).toString('base64')),
  './engine': { generateShopItems: () => [potion] },
  './trialLoot': { applyTrialChest: s => s, rollTrialChest: () => null, trialChestTier: () => null },
  './actions': { grantRewards: () => { throw new Error('unrelated'); }, updateProgress: () => { throw new Error('unrelated'); } },
  './live': { useLive: { get: () => ({ goldX2: false }) } },
  './weeklyQuests': {
    calendarDayKey: (at) => new Date(at).toISOString().slice(0,10),
    previousCalendarDayKey: (at) => {
      const date = new Date(at).toISOString().slice(0,10);
      const [year, month, day] = date.split('-').map(Number);
      return new Date(Date.UTC(year,month-1,day-1)).toISOString().slice(0,10);
    }
  },
};
vm.runInNewContext(result.outputText, {
  module: { exports }, exports,
  require: (name) => {
    if (!(name in dependencies)) throw new Error('Unexpected import ' + name);
    return dependencies[name];
  },
  Date, Math, Error,
}, { filename: 'progression.transpiled.js' });
const { DAILY_REWARDS, claimDaily, dayKey } = exports;
const amount = (r) => r.largeHealthPotions ?? 0;
assert.equal(DAILY_REWARDS.length, 7, 'seven-day reward sequence preserved');
assert.equal(amount(DAILY_REWARDS[6]), 5, 'day seven grants five greater potions');
assert.equal(DAILY_REWARDS[6].redGems ?? 0, 0, 'no red diamond on day seven');
assert.equal(DAILY_REWARDS[6].gems, 15, 'original blue gem reward unchanged');
assert.equal(DAILY_REWARDS[6].stones, 5, 'original stone reward unchanged');
assert(DAILY_REWARDS.slice(0, 6).every(r => amount(r) === 0), 'other days unchanged');
assert.match(shop, /id: 'shop_potion_hp_large'/, 'existing shop potion item');
assert.match(shop, /name: 'Большое зелье здоровья'/, 'same potion name as game shop');
assert.match(shop, /effect: \{ stat: 'hp', value: 150, duration: 'instant' \}/,
  'five large potions restore 150 hp each');
const now = Date.parse('2026-10-18T12:00:00.000Z');
const yesterday = dayKey(now - 86_400_000);
const player = { gold: 100, gems: 20, redGems: 12 };
const state = { player, inventory: [], battleStones: 3, dailyReward: { streak: 6, lastDay: yesterday } };
const awarded = claimDaily(state, now);
assert(awarded, 'day seven must be claimable');
assert.equal(awarded.player.redGems, 12, 'existing red diamonds are preserved');
assert.equal(awarded.player.gems, 35);
assert.equal(awarded.battleStones, 8);
assert.equal(awarded.inventory.length, 1, 'new potion stack added');
assert.equal(awarded.inventory[0].qty, 5);
assert.equal(awarded.inventory[0].effect.value, 150);
assert.equal(awarded.inventory[0].type, 'potion');
assert.equal(claimDaily(awarded, now), null, 'no duplicate claim on same day');
const stacked = claimDaily({ ...state, inventory: [
  { id: 'existing', name: potion.name, type: 'potion', icon: potion.icon, qty: 3,
    rarity: potion.rarity, description: potion.description, effect: potion.effect },
]}, now);
assert.equal(stacked.inventory.length, 1, 'existing potions should stack');
assert.equal(stacked.inventory[0].id, 'existing', 'preserve existing stack ID');
assert.equal(stacked.inventory[0].qty, 8, 'three existing plus five earned');
// Repeated outer IDs are not lot identities. Only one matching 150 HP
// potion row may receive the daily amount, regardless of bag order.
const first = { ...potion, id: 'shared', qty: 2 };
const second = { ...first, qty: 4 };
const material = { id: 'shared', type: 'material', name: 'Iron', qty: 9 };
const weaker = { ...first, effect: { ...first.effect, value: 50 } };
const arena = { ...first, arenaEffect: 'time' };
const uncommon = { ...first, rarity: 'common' };
const shared = [material, weaker, arena, uncommon];
const mismatches = [...shared, { ...first, qty: Number.MAX_SAFE_INTEGER },
  { ...first, qty: 0 }, { ...first, qty: -1 }, { ...first, qty: 1.5 }];
for (const inventory of [[first, second, ...shared], [...mismatches, second, first], [first, first]]) {
  const before = structuredClone(inventory);
  const paid = claimDaily({ ...state, inventory }, now);
  const target = inventory.findIndex(row => row === first || row === second);
  assert.deepEqual(Array.from(paid.inventory, row => row.qty),
    before.map((row, index) => row.qty + (index === target ? 5 : 0)), 'exactly one lot receives five');
  assert.equal(paid.player.gems, 35);
  assert.equal(paid.battleStones, 8);
  assert.deepEqual(inventory, before, 'input snapshot must not change');
  assert.equal(claimDaily(JSON.parse(JSON.stringify(paid)), now), null, 'reload cannot repeat the daily award');
}
const fresh = claimDaily({ ...state, inventory: mismatches }, now);
assert.deepEqual(Array.from(fresh.inventory.slice(0, mismatches.length)), mismatches);
assert.equal(fresh.inventory.length, mismatches.length + 1);
assert.equal(fresh.inventory.at(-1).qty, 5);
assert.equal(fresh.inventory.at(-1).effect.value, 150);
// The daily sheet renders today's prize through the shared loot strip.
assert.match(ui, /<RewardLootStrip reward=\{todayReward\}/, 'daily UI renders today\'s reward');
assert.match(lootStrip, /key: 'largeHealthPotions', image: 'potion-hp-large-viking\.webp'/, 'daily UI shows potion art');
assert.ok(fs.existsSync('public/potion-hp-large-viking.webp'), 'potion art asset is published');
console.log('Daily reward regression PASS: five 150-HP potions on day 7, no red gems, one claim/day, one compatible lot only, no replay after reload.');
