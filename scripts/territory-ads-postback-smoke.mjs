// TERRITORY rewarded-video postback smoke test.
// Remote: TERRITORY_ADS_BASE=https://<test-ref>.supabase.co/functions/v1/cave-video
//         TERRITORY_ADS_KEYFILE=<0600 file with the key>  (the key is never printed)
//         optional TERRITORY_ADS_PLAYER_JWT + TERRITORY_ADS_PLAYER_ID for one paid round.
// Local (CI): --local runs the real handler and SQL on PGlite behind an HTTP server.
// Only synthetic attempts. Refuses production and VIKING VS ROME hosts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const ZONE = process.env.TERRITORY_ADS_ZONE ?? '12491928';
const OTHER_ZONE = '10000001';
const local = process.argv.includes('--local');
let base, key, player, jwt, stop = async () => {};

if (local) {
  const { PGlite } = await import('@electric-sql/pglite');
  const { build } = await import('esbuild');
  const out = await build({ entryPoints: ['supabase/functions/cave-video/handler.ts'], write: false, format: 'esm' });
  const { handleVideo } = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].contents).toString('base64'));
  const db = new PGlite();
  for (const role of ['anon', 'authenticated', 'service_role']) await db.exec(`CREATE ROLE ${role}`);
  await db.exec(readFileSync('supabase/test-env/territory_ads_fixture.sql', 'utf8'));
  const stones = readFileSync('supabase/staged/territory_dark_stones_20261030.sql', 'utf8');
  await db.exec(stones.slice(0, stones.indexOf('-- The player')));
  await db.exec(readFileSync('supabase/staged/territory_cave_video_v1.sql', 'utf8'));
  await db.exec(readFileSync('supabase/staged/territory_cave_video_valued_v2.sql', 'utf8'));
  player = randomUUID(); jwt = 'local-test-session'; key = randomUUID() + randomUUID();
  await db.query('INSERT INTO public.players(id,telegram_id) VALUES($1,1)', [player]);
  await db.query('INSERT INTO territory_private.dark_stones_v1(player_id) VALUES($1)', [player]);
  const api = {
    enabled: true, zone: ZONE, secret: key,
    identify: async token => (token === jwt ? player : null),
    call: async a => (await db.query('SELECT public.territory_cave_video_v1($1,$2,$3,$4,$5) r',
      [a.action, a.account, a.zone_id, a.attempt, a.event_type])).rows[0].r,
  };
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const response = await handleVideo(new Request('http://local' + req.url,
      { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body }), api);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/functions/v1/cave-video`;
  stop = async () => { server.close(); await db.close(); };
} else {
  base = process.env.TERRITORY_ADS_BASE ?? '';
  const url = new URL(base);
  assert.ok(url.protocol === 'https:' && /^[a-z0-9]{20}\.supabase\.co$/.test(url.hostname)
    && url.pathname === '/functions/v1/cave-video', 'TERRITORY_ADS_BASE must be a test project cave-video URL');
  assert.ok(!['wmyrdpbwlkzsktnhookx', 'cemifozgxyhnbknsexzt'].includes(url.hostname.split('.')[0]),
    'Refusing production / VIKING VS ROME');
  key = readFileSync(process.env.TERRITORY_ADS_KEYFILE ?? '', 'utf8').trim();
  assert.match(key, /^[0-9a-f]{64}$/, 'key file must hold 32 random bytes in hex');
  jwt = process.env.TERRITORY_ADS_PLAYER_JWT; player = process.env.TERRITORY_ADS_PLAYER_ID;
}

const postback = (params) => fetch(base + '/postback?' + new URLSearchParams(params));
const valid = (extra = {}) => ({ key, ymid: randomUUID(), zone: ZONE, reward: 'valued', ...extra });
const status = async (promise) => (await promise).status;

try {
  assert.equal(await status(fetch(base, { method: 'OPTIONS' })), 200);
  // Monetag template: key, ymid={ymid}, zone={zone_id}, reward={reward_event_type}.
  assert.equal(await status(postback(valid({ key: 'f'.repeat(64) }))), 403, 'wrong key');
  assert.equal(await status(postback(valid({ zone: OTHER_ZONE }))), 403, 'another zone');
  assert.equal(await status(postback(valid({ reward: 'click' }))), 403, 'unknown event');
  assert.equal(await status(postback(valid({ ymid: 'not-a-uuid' }))), 403, 'bad ymid');
  assert.equal(await status(fetch(base + '/postback?' + new URLSearchParams(valid()) + '&zone=' + ZONE)), 403, 'duplicate zone');
  for (const reward of ['valued', 'non_valued']) {
    const r = await postback(valid({ reward }));
    assert.equal(r.status, 200, 'unknown attempt is accepted without effect');
    assert.deepEqual(await r.json(), { ok: true });
  }
  assert.equal(await status(fetch(base, { method: 'POST', body: '{}' })), 401, 'no session');
  let paid = false;
  if (jwt && player) {
    const call = async (action, attempt) => (await fetch(base, {
      method: 'POST', headers: { Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' },
      body: JSON.stringify({ owner: player, action, attempt }),
    })).json();
    const ready = await call('status');
    if (ready.state === 'ready') {
      const started = await call('start');
      assert.equal(started.state, 'started');
      assert.equal(started.zone, ZONE);
      assert.equal((await call('done', started.attempt)).state, 'pending', 'SDK alone never pays');
      assert.equal(await status(postback(valid({ ymid: started.attempt, reward: 'non_valued' }))), 200);
      assert.equal((await call('check', started.attempt)).state, 'unpaid', 'non-valued callback never pays');
      assert.equal((await call('done', started.attempt)).state, 'unpaid');
      assert.equal((await call('status')).state, 'ready', 'completed unpaid does not block a fresh attempt');
      assert.equal(await status(postback(valid({ ymid: started.attempt }))), 200);
      assert.equal((await call('check', started.attempt)).state, 'paid');
      assert.equal(await status(postback(valid({ ymid: started.attempt }))), 200, 'replayed postback');
      assert.equal((await call('done', started.attempt)).state, 'paid');
      paid = true;
    } else console.log('Paid round skipped: player state', ready.state);
  }
  console.log(`PASS TERRITORY ads postback smoke (${local ? 'local PGlite' : 'test project'}): zone ${ZONE},`
    + ' wrong key/zone/event/ymid/duplicate refused, unknown attempt no-op, auth required'
    + (paid ? ', non-valued refused for reward, one valued round with replay' : ''));
} finally {
  await stop();
}
