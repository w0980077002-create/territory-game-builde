// A new hero opens sections step by step; nobody with real history loses one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

const result = await build({ entryPoints: ['src/game/sectionUnlocks.ts'], bundle: true, write: false, platform: 'node', format: 'esm' });
const { ALL_OPEN_WINS, lockedMessage, lockedSections, openedMessage } =
  await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
const fresh = { player: { level: 1 }, totalBattlesWon: 0, totalBossesDefeated: 0, activeDays: 1, trialLevel: 1, professions: { active: null } };
const arena = { wins: 0, losses: 0 };
const locked = (patch = {}, record = arena) => Object.keys(lockedSections({ ...fresh, ...patch }, record)).sort();

assert.equal(locked().length, 11, 'A new hero starts with the fight only');
assert.deepEqual(locked({ totalBattlesWon: 1 }), ['arena', 'clan', 'events', 'forge', 'friends', 'games', 'map', 'professions', 'trials']);
assert.deepEqual(locked({ totalBattlesWon: 3 }), ['arena', 'clan', 'games', 'professions']);
assert.deepEqual(locked({ totalBattlesWon: ALL_OPEN_WINS }), []);
assert.equal(ALL_OPEN_WINS, 5, 'Everything opens within half of the ten starting battle stones');

for (const [why, patch, record] of [
  ['level five', { player: { level: 5 } }],
  ['third day of play', { activeDays: 3 }],
  ['a defeated boss', { totalBossesDefeated: 1 }],
  ['trial progress', { trialLevel: 2 }],
  ['a profession', { professions: { active: 'miner' } }],
  ['one Arena defeat', {}, { wins: 0, losses: 1 }],
]) assert.deepEqual(locked(patch, record), [], `${why} keeps every section open`);
assert.equal(locked({ activeDays: undefined, trialLevel: undefined, professions: undefined }).length, 11, 'Legacy saves without optional fields do not crash');

assert.equal(lockedMessage('arena', 5, false), 'Арена: осталось 5 побед до открытия');
assert.equal(lockedMessage('arena', 2, false), 'Арена: осталось 2 победы до открытия');
assert.equal(lockedMessage('shop', 1, false), 'Лавка: осталась 1 победа до открытия');
assert.equal(lockedMessage('shop', 1, true), 'Shop: win 1 more fight to open');
assert.equal(openedMessage(['quests', 'shop'], false), 'Открыто: Задания, Лавка');

const app = readFileSync('src/App.tsx', 'utf8');
const home = readFileSync('src/components/HomeScreen.tsx', 'utf8');
const unlocks = readFileSync('src/game/sectionUnlocks.ts', 'utf8');
assert.match(app, /if \(!loaded \|\| screen === 'battle'\) return;/, 'Unlocks are never announced over a fight');
assert.match(home, /onShop=\{\(\) => onOpen\('shop'\)\}/, 'A newcomer without battle stones can always reach the shop');
assert.match(home, /if \(giftNow\) setSheet\('daily'\)/, 'The gift step opens the existing daily reward');
assert.doesNotMatch(unlocks, /localStorage|\.set\(/, 'Unlocks are derived from progress and never written');
console.log('Section unlocks PASS: step by step for newcomers, all open for experienced heroes, no stored flags.');
