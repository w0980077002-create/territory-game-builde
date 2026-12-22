// Synthetic only: PGlite and a fake Telegram. No Supabase or bot connection.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { build } from 'esbuild';

const out = await build({ entryPoints: ['supabase/functions/bot-reminders/handler.ts'], write: false, format: 'esm' });
const { handleReminders, TelegramError } = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].contents).toString('base64'));
const db = new PGlite();
await db.exec(`CREATE SCHEMA territory_private; CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE TABLE public.players(id uuid PRIMARY KEY, telegram_id bigint, banned boolean DEFAULT false, energy int DEFAULT 20,
    max_energy int DEFAULT 20, game_state jsonb, updated_at timestamptz, last_seen_at timestamptz);`);
await db.exec(readFileSync('supabase/staged/territory_bot_reminders_v1.sql', 'utf8'));
const HOUR = 3600e3, noon = Date.UTC(2026, 11, 22, 12);
const iso = ms => new Date(ms).toISOString();
const player = async (telegram, { energy = 20, saved = noon - 4 * HOUR, state } = {}) => {
  const id = randomUUID();
  await db.query('INSERT INTO players(id,telegram_id,energy,updated_at,last_seen_at,game_state) VALUES($1,$2,$3,$4,$4,$5)',
    [id, telegram, energy, iso(saved), JSON.stringify(state ?? { lastEnergyAt: saved })]);
  return id;
};
const setting = async a => (await db.query('SELECT territory_bot_reminders_v1($1,$2,$3,$4) r', [a.action, a.account, a.p_lang, a.p_offset])).rows[0].r;
const on = (account, p_offset = 0, p_lang = 'ru') => setting({ action: 'on', account, p_lang, p_offset });
const claim = async (now, limit = 20) => (await db.query('SELECT * FROM territory_bot_reminders_claim_v1($1,$2)', [limit, iso(now)])).rows;
const touch = (id, at) => db.query('UPDATE players SET updated_at=$2,last_seen_at=$2,game_state=$3 WHERE id=$1', [id, iso(at), JSON.stringify({ lastEnergyAt: at })]);
const wipe = () => db.exec('DELETE FROM territory_private.bot_reminders_v1; DELETE FROM players');

for (const role of ['anon', 'authenticated']) {
  await db.exec('SET ROLE ' + role);
  await assert.rejects(claim(noon), /permission denied/);
  await assert.rejects(setting({ action: 'status', account: randomUUID() }), /permission denied/);
  await db.exec('RESET ROLE');
}

// Consent, energy and gift conditions.
const hero = await player(1, { energy: 0 });
assert.deepEqual(await claim(noon), [], 'no consent, no message');
assert.equal((await setting({ action: 'status', account: hero })).state, 'off');
await on(hero);
const before = (await db.query('SELECT * FROM players')).rows;
assert.deepEqual((await claim(noon)).map(r => [r.account, Number(r.telegram_id), r.kind]), [[hero, 1, 'energy']]);
assert.deepEqual(await claim(noon), [], 'one claim per message');
assert.deepEqual((await db.query('SELECT * FROM players')).rows, before, 'player rows are never written');
await wipe();
const full = await player(2);
await on(full);
assert.deepEqual(await claim(noon), [], 'energy was already full and the gift may be claimed today');
assert.equal((await claim(noon + 24 * HOUR))[0].kind, 'gift');
await wipe();
const partial = await player(3, { energy: 0, state: { lastEnergyAt: noon - 99 * 60e3 } });
await on(partial);
assert.deepEqual(await claim(noon), [], '20 energy needs 100 minutes');
assert.equal((await claim(noon + 60e3))[0].kind, 'energy');
await wipe();
await on(await player(4, { energy: 0, state: { lastEnergyAt: 'broken' } }));
assert.deepEqual(await claim(noon), [], 'a malformed save is skipped, not fatal');
await wipe();

// Local daytime, recent activity, ban and opt-out.
const night = await player(5, { energy: 0 });
await on(night, 9 * 60);
assert.deepEqual(await claim(noon), [], '21:00 local is quiet');
assert.equal((await claim(noon - 60e3)).length, 1, '20:59 local is allowed');
await wipe();
const early = await player(6, { energy: 0 });
await on(early, -121);
assert.deepEqual(await claim(noon), [], '09:59 local is quiet');
await on(early, -120);
await touch(early, noon - 2 * HOUR);
assert.deepEqual(await claim(noon), [], 'the player was here two hours ago');
await touch(early, noon - 4 * HOUR);
await db.exec('UPDATE players SET banned=true');
assert.deepEqual(await claim(noon), []);
assert.equal((await on(early)).state, 'unavailable');
await db.exec('UPDATE players SET banned=false');
await setting({ action: 'off', account: early });
assert.deepEqual(await claim(noon), []);
await wipe();

// Three ignored reminders stop the series until the player comes back.
const lost = await player(7, { energy: 0 });
await on(lost);
for (const [day, count] of [[0, 1], [0.8, 0], [1, 1], [2, 1], [3, 0], [9, 0]]) {
  assert.equal((await claim(noon + day * 24 * HOUR)).length, count, 'day ' + day);
}
await touch(lost, noon + 10 * 24 * HOUR);
assert.equal((await claim(noon + 11 * 24 * HOUR)).length, 1, 'returning restarts the series');
await wipe();

// HTTP boundary and Telegram failures.
const a = await player(11, { energy: 0 }), b = await player(12, { energy: 0 });
const calls = [];
let fail = () => 0;
const api = {
  enabled: true, secret: 'k'.repeat(32),
  identify: async token => ({ a, b })[token] ?? null,
  setting, claim: limit => claim(noon, limit),
  telegram: async (method, args) => {
    if (method === 'getMe') return { username: 'SyntheticGameBot' };
    calls.push([method, args]);
    const code = fail(args.chat_id);
    if (code) throw new TelegramError(code);
    return true;
  },
};
const url = 'https://example.invalid/functions/v1/bot-reminders';
const post = async (body, token = 'a', options = api) => {
  const r = await handleReminders(new Request(url, { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify(body) }), options);
  return [r.status, (await r.json()).state];
};
const tick = async key => {
  const r = await handleReminders(new Request(url + '/tick', { method: 'POST', headers: { 'x-reminders-key': key } }), api);
  return [r.status, await r.json()];
};
const enable = { owner: a, action: 'on', lang: 'en', offset: 0 };
assert.deepEqual(await post(enable, 'a', { ...api, enabled: false }), [503, 'unavailable']);
assert.deepEqual(await post(enable, 'a', { ...api, secret: 'short' }), [503, 'unavailable']);
assert.equal((await post(enable, 'nobody'))[0], 401);
assert.equal((await post(enable, 'b'))[0], 403, 'another account cannot be switched');
assert.equal((await post({ ...enable, offset: 9999 }))[0], 400);
assert.equal((await post({ ...enable, lang: 'xx' }))[0], 400);
fail = () => 403;
assert.deepEqual(await post(enable), [200, 'blocked']);
assert.deepEqual(await post({ owner: a, action: 'status' }), [200, 'off'], 'no consent is kept when the bot cannot write');
fail = () => 0;
assert.deepEqual(await post(enable), [200, 'on']);
assert.deepEqual(await post({ ...enable, owner: b, lang: 'ru' }, 'b'), [200, 'on']);
assert.equal((await tick('wrong'))[0], 403);
calls.length = 0;
fail = chat => chat === 12 ? 403 : 0;
assert.deepEqual(await tick(api.secret), [200, { sent: 1, failed: 1 }]);
const message = calls.find(([, args]) => args.chat_id === 11)[1];
assert.match(message.text, /Energy restored[\s\S]*Settings/);
assert.equal(message.disable_notification, true);
assert.equal(message.reply_markup.inline_keyboard[0][0].url, 'https://t.me/SyntheticGameBot?startapp=reminder');
assert.deepEqual(await post({ owner: b, action: 'status' }, 'b'), [200, 'off'], 'blocking the bot turns reminders off');
assert.deepEqual(await tick(api.secret), [200, { sent: 0, failed: 0 }], 'a repeated tick sends nothing');
await db.close();
console.log('PASS bot reminders: consent, energy/gift, local daytime, limits, no repeats, blocked bot, roles, secret');
