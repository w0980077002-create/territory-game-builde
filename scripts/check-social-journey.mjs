import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const read = (file) => readFileSync(file, 'utf8');
const app = read('src/App.tsx');
const friends = read('src/components/FriendsScreen.tsx');
const clan = read('src/components/ClanScreen.tsx');
const quests = read('src/components/QuestsScreen.tsx');
const trail = read('src/components/social/SocialTrail.tsx');
const nextUi = read('src/components/social/ClanNextStep.tsx');
const next = read('src/game/clanDaily.ts');
const api = read('src/game/clanApi.ts');
const community = read('src/components/SocialQuestsSection.tsx');
const socialApi = read('src/game/socialQuests.ts');

assert.match(app, /<FriendsScreen user=\{user\} onHero=\{\(\) => setScreen\('hero'\)\} onNavigate=\{setScreen\}/, 'Friends must navigate through the real game shell');
assert.match(app, /<ClanScreen userId=\{user\.id\} notify=\{notify\} onNavigate=\{setScreen\}/, 'Clan must navigate through the real game shell');
assert.match(app, /<QuestsScreen[\s\S]*?onSocialNavigate=\{setScreen\}/, 'Community quests must navigate through the real game shell');
for (const screen of [friends, clan, quests]) assert.match(screen, /<SocialTrail active=/, 'Every social screen must show the same real route navigation');
for (const route of ['friends', 'clan', 'quests']) {
  assert.match(trail, new RegExp(`id: '${route}'`), `Social trail must contain real ${route} destination`);
  assert.match(app, new RegExp(`'${route}'`), `Destination ${route} must exist in GameShell`);
}
assert.match(trail, /aria-current=\{route\.id === active \? 'page' : undefined\}/, 'Active destination must be accessible');
assert.match(trail, /min-h-12/, 'Social destinations need mobile-sized touch targets');
assert.match(friends, /readyToClaim && <section data-testid="friends-ready-reward"/, 'Real pending referral rewards must be the first action');
assert.match(friends, /status\.registered > status\.qualified/, 'Progress uses confirmed referral counts');
assert.match(friends, /redeemReferrals\(user\.id\)/, 'Referral claims remain server-confirmed');
assert.match(clan, /<ClanNextStep state=\{state\}/, 'Clan priority must use returned clan state');
assert.match(clan, /fetchClanState\(id, userId\)/, 'Clan progress must come from existing server RPC');
for (const target of ['clan-boss-rewards', 'clan-quests', 'clan-boss', 'clan-war', 'clan-chat']) {
  assert.ok(clan.includes(`id="${target}"`), `The real ${target} action must be reachable`);
  assert.ok(next.includes(`target: '${target}'`), `Clan priority must point to real ${target}`);
}
assert.match(next, /pending_boss_rewards\.length > 0/, 'No imaginary boss reward');
assert.match(next, /!q\.claimed && q\.progress >= q\.target && q\.member >= q\.member_req/, 'Clan quest requires actual server-completed conditions');
assert.match(next, /state\.boss_attacks_left > 0/, 'Boss action must respect actual available attacks');
assert.match(nextUi, /getClanDailyProgress\(state\)/, 'Clan overview must use returned progress');
const compiled = ts.transpileModule(next, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { getClanNextStep, getClanDailyProgress } = await import('data:text/javascript;base64,' + Buffer.from(compiled).toString('base64'));
const empty = { pending_boss_rewards: [], quests: [], boss: null, boss_attacks_left: 0, boss_claimed: false, my_boss_damage: 0, war: null, my_war_strikes_today: 0 };
const war = { ...empty, war: {}, my_war_strikes_today: 2 };
const boss = { ...war, boss: { hp: 100 }, boss_attacks_left: 3 };
const quest = { id: 'test', claimed: false, progress: 10, target: 10, member: 1, member_req: 2 };
const target = s => getClanNextStep(s).target;
assert.equal(target(empty), 'clan-chat');
assert.equal(target(war), 'clan-war');
assert.equal(target(boss), 'clan-war');
assert.equal(target({ ...boss, my_war_strikes_today: 5 }), 'clan-boss');
assert.equal(target({ ...empty, quests: [quest] }), 'clan-quests');
assert.equal(getClanDailyProgress({ ...empty, quests: [quest] }).ready, 0, 'Personal requirement cannot be bypassed');
const ready = { ...quest, member: 2 };
assert.equal(target({ ...boss, quests: [ready] }), 'clan-quests');
assert.equal(target({ ...boss, quests: [ready], boss: { hp: 0 }, my_boss_damage: 1 }), 'clan-boss');
assert.equal(target({ ...boss, quests: [ready], pending_boss_rewards: [{}] }), 'clan-boss-rewards');
assert.equal(target({ ...empty, quests: [{ ...ready, claimed: true }] }), 'clan-chat');
assert.deepEqual(getClanDailyProgress({ ...boss, quests: [quest, ready, { ...ready, claimed: true }] }), { total: 3, claimed: 1, ready: 1, bossAttacks: 3, warStrikes: 3 });
assert.deepEqual(getClanDailyProgress(empty), { total: 0, claimed: 0, ready: 0, bossAttacks: null, warStrikes: null });
assert.equal(getClanDailyProgress({ ...war, my_war_strikes_today: 5 }).warStrikes, 0);
assert.match(api, /supabase\.rpc\('clan_state'/, 'Clan state must remain server-backed');
assert.ok(!next.includes('useGame.set(') && !trail.includes('useGame.set('), 'Social navigation and priority must never mutate player progress');
// The social reward journey must fail closed on uncertain network outcomes.
// A disabled button alone is not sufficient to prevent same-frame double taps.
assert.match(clan, /const mutationLock = useRef\(false\)/, 'Clan actions need a synchronous single-flight lock');
assert.match(clan, /if \(mutationLock\.current\) return;/, 'Duplicate clan mutations must be rejected');
assert.match(clan, /setState\(null\);\s*setDir\(null\);\s*setError/, 'Unconfirmed clan actions must invalidate stale actionable state');
assert.match(clan, /const loadState = useCallback\(async \(id: string\) => \{\s*setState\(null\)/, 'Clan refresh must not expose stale boss and quest claims');
assert.match(clan, /Retry clan search|Повторить поиск кланов/, 'Clan directory must be recoverable after an uncertain mutation');
assert.match(friends, /const claimLock = useRef\(false\)/, 'Referral claims need a synchronous single-flight lock');
assert.match(friends, /if \(claimLock\.current\) return;/, 'Duplicate referral claims must be rejected');
assert.match(friends, /setStatus\(null\); \/\/ A receipt is authoritative/, 'Referral receipt must invalidate stale pending claims');
assert.match(friends, /\(url \|\| preparedId\) \?/, 'Verified rich Telegram invitation must work when bot lookup fails');
assert.match(community, /const verifyLock = useRef\(false\)/, 'Community quest claims need a synchronous single-flight lock');
assert.match(community, /if \(verifyLock\.current \|\| !status \|\| status\[task\]\) return;/, 'Community claims must reject same-frame duplicates');
assert.match(community, /statusListener\.current\?\.\(result\)/, 'Community status callback should not trigger repeated network loads');
assert.doesNotMatch(community, /\[en, onStatusChange, attempt\]/, 'Changing callback identity must not refetch community quests');
assert.match(socialApi, /validEconomySnapshot\(receipt\.game_state\)/, 'Community reward remains server-receipt-verified');

// A Telegram return is a read-only status refresh, never a replayed reward
// operation. All three real social screens must recover without restarting.
for (const [name, screen] of [['friends', friends], ['clan', clan], ['community', community]]) {
  assert.match(screen, /visibilitychange/, `${name} must refresh on WebView resume`);
  assert.match(screen, /addEventListener\('online', refreshOnReturn\)/, `${name} must recover when network returns`);
  assert.match(screen, /removeEventListener\('visibilitychange', refreshOnReturn\)/, `${name} must clean up listeners`);
  assert.match(screen, /now - lastResumeCheck\.current < (30|45)_000/, `${name} must throttle repeated focus events`);
}
assert.match(friends, /claimLock\.current\) return;/, 'Referral refresh must not overlap a claim');
assert.match(clan, /mutationLock\.current \|\| busy\) return;/, 'Clan refresh must not overlap a mutation');
assert.match(clan, /directory\.my_clan_id === clanId/, 'Clan resume must reconcile actual membership');
assert.match(community, /verifyLock\.current\) return;/, 'Community refresh must not overlap verification');
assert.match(community, /setAttempt\(n => n \+ 1\)/, 'Community resume must re-read server status, not grant a reward');

console.log('Social journey contract PASS: real routes, server-backed priorities, referral claims, mobile navigation, no invented rewards.');
