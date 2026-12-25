// #567 funnel analytics: anonymous install ID for D1/D7/D30, enumerated entry
// channel, newcomer milestones once per device. No player or Telegram identity.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {build} from 'esbuild';

const bundle = await build({
  stdin: {
    contents: `export * from './src/game/analytics'; export * from './src/game/starterJourney'; export * from './src/game/plural'; export * from './src/game/campaignFight';`,
    resolveDir: process.cwd(),
  },
  bundle: true, platform: 'node', format: 'cjs', write: false,
  define: {'import.meta.env': '{"PROD":true}'},
});
// Evaluate the production emitter with explicit browser substitutes. The fetch
// parameter shadows the host implementation so this test cannot send telemetry.
const load = new Function('module', 'exports', 'require', 'globalThis', 'crypto', 'localStorage',
  'fetch', 'Date', bundle.outputFiles[0].text);
function boot(storage, randomUUID, now, fetch) {
  const mod = {exports: {}};
  const crypto = {randomUUID};
  const clock = class extends Date { static now() { return now; } };
  load(mod, mod.exports, () => ({}), {crypto}, crypto, storage, fetch, clock);
  return mod.exports;
}
const a = boot(null, () => { throw new Error('unexpected randomUUID'); }, 0,
  () => { throw new Error('unexpected capture'); });

const DAY = 86_400_000;
const memory = () => { const m = new Map(); return {getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), m}; };

// Install: created once, stable afterwards, day counter in whole UTC days.
const store = memory();
const t0 = Date.UTC(2026, 11, 15, 23, 59);
let n = 0;
const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const first = a.readInstall(store, id, t0);
assert.equal(first.fresh, true);
const again = a.readInstall(store, id, t0 + 2 * 60_000);
assert.deepEqual([again.id, again.fresh], [first.id, false], 'reopen keeps the same anonymous install');
assert.equal(a.installDay(again.firstDay, t0 + 2 * 60_000), 1, 'D1 starts at the next UTC day');
assert.equal(a.installDay(first.firstDay, t0 + 7 * DAY), 7);
assert.equal(a.installDay(first.firstDay, t0 + 30 * DAY), 30);
assert.equal(a.installDay(first.firstDay, t0 + 400 * DAY), 90, 'capped');
assert.equal(a.installDay(first.firstDay, t0 - 3 * DAY), 0, 'clock moved back never goes negative');
store.setItem('territory_analytics_install_v1', '{"id":"7","firstDay":1}');
assert.equal(a.readInstall(store, id, t0).fresh, true, 'corrupt value restarts install');
assert.equal(a.readInstall(null, id, t0).fresh, true, 'no storage still works');
const broken = {getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }};
assert.equal(a.readInstall(broken, id, t0).fresh, true, 'storage exceptions are swallowed');

// Entry channel: referral code never leaves the device.
assert.equal(a.entrySource('ref_0123456789abcd'), 'referral');
assert.equal(a.entrySource(''), 'direct');
assert.equal(a.entrySource(null), 'direct');
assert.equal(a.entrySource('reminder'), 'reminder', 'returns from bot reminders are countable');
assert.equal(a.entrySource('ref_BAD'), 'other');
assert.equal(a.entrySource('promo_x'), 'other');

// Starter funnel: first observation is a silent baseline, then each step once.
let r = a.newStarterSteps(null, ['first-fight', 'three-fights', 'first-equipment', 'level-five']);
assert.deepEqual(r.report, [], 'veteran on a new device is not counted as a newcomer');
r = a.newStarterSteps(null, []);
assert.deepEqual([r.report, r.known], [[], []]);
r = a.newStarterSteps(r.known, ['first-fight']);
assert.deepEqual(r.report, ['first-fight']);
r = a.newStarterSteps(r.known, ['first-fight']);
assert.deepEqual(r.report, [], 'no duplicate after re-render or reload');
r = a.newStarterSteps(r.known, ['first-fight', 'three-fights', 'first-equipment', 'evil<script>']);
assert.deepEqual(r.report, ['three-fights', 'first-equipment'], 'unknown step names are dropped');

// Inspect the actual HTTP request at the transport boundary. Distinct IDs
// follow install storage and the channel is a category, even on account change.
const requests = [];
const capture = (url, options) => {
  const {api_key, ...body} = JSON.parse(options.body);
  requests.push({hasProjectKey: typeof api_key === 'string' && api_key.length > 0, url, method: options.method, credentials: options.credentials, body});
  return Promise.reject(new Error('offline'));
};
const device = memory();
const otherDevice = memory();
const fromDevice = boot(device, id, t0, capture);
fromDevice.captureGameOpen('ref_0123456789abcd');
fromDevice.captureGameEvent('territory_battle_open', {
  mode: 'campaign', screen: 'private/synthetic-user-17',
  playerId: 'synthetic-player-17', telegramId: 'synthetic-telegram-17',
});
fromDevice.captureGameEvent('unregistered_event');
{
  // #136 boss funnel: which boss, and on auto or by hand. Anything not enumerated is dropped.
  const label = (currentChapter, auto, boss) => a.campaignFight({currentChapter, settings: {auto}}, boss);
  assert.deepEqual(label(1, true, true), {foe: 'boss', control: 'auto', chapter: '1'});
  assert.deepEqual(label(2, false, undefined), {foe: 'normal', control: 'manual', chapter: '2'});
  assert.equal(label(40, false, true).chapter, '3+');
  const mark = requests.length;
  fromDevice.captureGameEvent('territory_pve_fight_end', {mode: 'campaign', outcome: 'lost', ...label(1, true, true)});
  fromDevice.captureGameEvent('territory_pve_fight_end', {foe: 'Мортарион', control: 'x', chapter: '17'});
  assert.deepEqual(requests.splice(mark).map(r => r.body.properties), [
    {$process_person_profile: false, source: 'territory_web_client', install_day: 0, mode: 'campaign', outcome: 'lost',
      foe: 'boss', control: 'auto', chapter: '1'},
    {$process_person_profile: false, source: 'territory_web_client', install_day: 0},
  ]);
}
fromDevice.noteStarterProgress([]);
fromDevice.noteStarterProgress(['first-fight', 'private/synthetic-user-17']);
fromDevice.noteStarterProgress(['first-fight']);
const reopened = boot(device, id, t0 + 7 * DAY, capture);
reopened.captureGameOpen('ref_abcdef01234567');
reopened.noteStarterProgress(['first-fight']);
boot(otherDevice, id, t0, capture).captureGameOpen('');
assert.deepEqual(requests.map(r => r.body.event), [
  'territory_app_open', 'territory_battle_open', 'territory_starter_step',
  'territory_app_open', 'territory_app_open',
]);
const [open, battle, step, reopen, other] = requests.map(r => r.body);
const deviceId = `territory_install_${JSON.parse(device.getItem('territory_analytics_install_v1')).id}`;
assert.ok([open, battle, step, reopen].every(e => e.distinct_id === deviceId));
assert.equal(other.distinct_id,
  `territory_install_${JSON.parse(otherDevice.getItem('territory_analytics_install_v1')).id}`);
assert.notEqual(other.distinct_id, deviceId);
const common = {$process_person_profile: false, source: 'territory_web_client', install_day: 0};
assert.deepEqual(open.properties, {...common, entry: 'referral', first_open: true});
assert.deepEqual(reopen.properties, {...common, install_day: 7, entry: 'referral', first_open: false});
assert.deepEqual(other.properties, {...common, entry: 'direct', first_open: true});
assert.deepEqual(battle.properties, {...common, mode: 'campaign'});
assert.deepEqual(step.properties, {...common, step: 'first-fight'});
for (const request of requests) {
  assert.equal(request.hasProjectKey, true);
  assert.equal(request.url, 'https://eu.i.posthog.com/i/v0/e/');
  assert.equal(request.method, 'POST');
  assert.equal(request.credentials, 'omit');
  assert.deepEqual(Object.keys(request.body).sort(), ['distinct_id', 'event', 'properties']);
}
console.log('PASS #624 production emitter: anonymous request bodies, separate storage, no cookies, offline transport');

// Milestone IDs match the visible starter guide.
const state = (level, wins, equipped = {}) => ({player: {level, equipped}, inventory: [], totalBattlesWon: wins});
for (const s of [state(1, 0), state(3, 2, {weapon: {id: 'w'}}), state(6, 9, {weapon: {id: 'w'}})]) {
  const fromGuide = a.getStarterMilestones(s).filter(m => m.done).map(m => m.id);
  assert.deepEqual(a.getStarterDoneIds(s), fromGuide);
}

// Retention steps extend the funnel without inventing visible milestones.
const funnel = (wins, streak) => a.getFunnelDoneIds({...state(1, wins), dailyReward: {streak, lastDay: ''}});
assert.deepEqual(funnel(0, 0), []);
assert.deepEqual(funnel(3, 1), ['first-fight', 'three-fights', 'daily-gift']);
assert.deepEqual(funnel(5, 0), ['first-fight', 'three-fights', 'all-sections']);
assert.deepEqual(a.getFunnelDoneIds(state(1, 0)), [], 'legacy save without dailyReward');
assert.deepEqual(a.newStarterSteps([], funnel(5, 1)).report.length, 4, 'every funnel step is reportable');
{
  // A device that already finished the old guide must not replay it as news.
  const old = memory();
  old.setItem('territory_analytics_starter_v1', '["first-fight","three-fights","first-equipment","level-five"]');
  const sent = [];
  const veteran = boot(old, id, t0, (_, options) => { sent.push(JSON.parse(options.body)); return Promise.resolve(); });
  veteran.noteStarterProgress(funnel(40, 6));
  assert.deepEqual(sent, [], 'the new step list starts from a silent baseline');
  veteran.captureGameEvent('territory_section_locked', {screen: 'trials'});
  veteran.captureGameEvent('territory_section_locked', {screen: 'private/synthetic'});
  assert.deepEqual(sent.map(e => e.properties.screen), ['trials', undefined]);
}
const unlockIds = fs.readFileSync('src/game/sectionUnlocks.ts', 'utf8').match(/type GatedSection = ([^;]+);/)[1].match(/[a-z]+(?=')/g);
const screens = fs.readFileSync('src/game/analytics.ts', 'utf8').match(/const SCREENS = new Set\(\[([^\]]+)/)[1];
for (const section of unlockIds) assert.ok(screens.includes(`'${section}'`), `${section} is measurable when closed`);

// Emitter stays anonymous and enumerated.
const src = fs.readFileSync('src/game/analytics.ts', 'utf8');
assert.match(src, /distinct_id: `territory_install_\$\{device\.id\}`/);
assert.doesNotMatch(src, /telegram_id|user\.id|player\.id|display_name|startParam\s*[,}]/);
assert.match(fs.readFileSync('src/main.tsx', 'utf8'), /get\('start_param'\)/, 'channel comes from signed initData');
// #136 first screen: the goal and the first-fight call must be readable at 320px.
const home = fs.readFileSync('src/components/HomeScreen.tsx', 'utf8');
const hint = home.slice(home.indexOf('data-testid="city-first-fight-hint"'), home.indexOf('ПЕРВЫЙ БОЙ'));
assert.doesNotMatch(hint, /animate-pulse/, 'first-fight call stays opaque');
assert.match(hint, /max-w-\[140px\] self-end/, 'first-fight call is wider than the 26% enemy column');
assert.equal((home.match(/className=\{starterNext \? 'hidden' : ''\} label=\{t\('(battleSpeed|autoBattle)'\)\}/g) ?? []).length, 2,
  'speed/auto yield room to the newcomer goal while the starter path is shown');
const forms = n => a.ruPlural(n, 'бой', 'боя', 'боёв');
assert.deepEqual([0, 1, 2, 4, 5, 11, 12, 14, 21, 22, 25, 101, 111].map(forms),
  ['боёв', 'бой', 'боя', 'боя', 'боёв', 'боёв', 'боёв', 'боёв', 'бой', 'боя', 'боёв', 'бой', 'боёв'], 'До босса: 4 боя');
assert.deepEqual([1, 2].map(n => a.enPlural(n, 'item', 'items')), ['item', 'items']);
assert.match(fs.readFileSync('src/components/BattleScreen.tsx', 'utf8'), /ruPlural\(chapter\.enemies\.length - nextIndex, 'бой', 'боя', 'боёв'\)/);
const fight = fs.readFileSync('src/components/pve/PveFight.tsx', 'utf8');
assert.match(fight, /ruPlural\(victoryJourney\.fightsUntilBoss, 'бой', 'боя', 'боёв'\)/, 'victory card: «До босса главы: 4 боя»');
assert.match(fight, /'Победы до босса: '/, 'victory 1/5 counts fights before the boss, unlike the 1/6 chapter bar');
assert.doesNotMatch(fs.readFileSync('src/components/GearShowcase.tsx', 'utf8'), /групп · \$\{displayed\.length\} вещей|'items' : 'вещей'/, 'bag counts agree with the number');
assert.match(fs.readFileSync('src/components/InventoryScreen.tsx', 'utf8'), /chapterWins \+ '\/' \+ \(chapter\.winsNeeded \+ 1\)/,
  'Inventory chapter progress counts the boss like the Battle screen (1/6, not 1/5)');
console.log('PASS #136 first screen: goal and first-fight call readable at 320px, RU/EN count forms, one chapter counter');
console.log('PASS #567 funnel analytics: stable anonymous install, D1/D7/D30 day counter, enumerated entry channel, starter steps once per device');
