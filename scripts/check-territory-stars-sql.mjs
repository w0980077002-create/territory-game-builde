// Synthetic only: disposable PGlite, no Supabase, Telegram or player data.
// Proves the Stars ledger: one charge pays one order once, sales stay closed
// until activation, payer and price are bound on the server, refunds are idempotent.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
const owner = randomUUID(), other = randomUUID(), banned = randomUUID(), noTelegram = randomUUID();
await db.exec(`
  CREATE SCHEMA territory_private;
  CREATE SCHEMA auth;
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  GRANT USAGE ON SCHEMA auth, territory_private TO anon, authenticated, service_role;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('test.uid',true),'')::uuid $$;
  GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
  CREATE TABLE public.players(id uuid PRIMARY KEY, telegram_id bigint, banned boolean DEFAULT false, last_seen_at timestamptz DEFAULT now());
  INSERT INTO public.players(id,telegram_id,banned) VALUES
    ('${owner}',111,false),('${other}',222,false),('${banned}',333,true),('${noTelegram}',0,false);
`);
const stones = readFileSync('supabase/staged/territory_dark_stones_20261030.sql', 'utf8');
await db.exec(stones.slice(0, stones.indexOf('-- The player')));
await db.exec(readFileSync('supabase/staged/territory_stars_v1.sql', 'utf8'));
await db.exec(readFileSync('supabase/staged/territory_stars_admin_v1.sql', 'utf8'));
// Applied first, so every check below also proves that ordinary packs still behave the same.
await db.exec(readFileSync('supabase/staged/territory_stars_test_pack_v1.sql', 'utf8'));

let checks = 0;
const ok = (...a) => { assert.ok(...a); checks++; };
const eq = (...a) => { assert.deepEqual(...a); checks++; };
const rejects = async (p, re, label) => { await assert.rejects(p, re, label); checks++; };
async function as(role, uid, sql, params = []) {
  await db.exec(`SET ROLE ${role}`);
  await db.query(`SELECT set_config('test.uid', $1, false)`, [uid ?? '']);
  try { return (await db.query(sql, params)).rows[0]; }
  finally { await db.exec('RESET ROLE'); }
}
const player = (uid, sql, params) => as('authenticated', uid, sql, params);
const server = (sql, params) => as('service_role', null, sql, params);
const balance = async uid => (await db.query('SELECT balance FROM territory_private.dark_stones_v1 WHERE player_id=$1', [uid])).rows[0]?.balance ?? null;
const order = (uid, sku, op = randomUUID()) => player(uid, 'SELECT public.territory_stars_order_v1($1,$2) r', [sku, op]).then(x => x.r);
const precheck = (id, tg, amount, currency = 'XTR', queryId = 'q-' + randomUUID()) =>
  server('SELECT public.territory_stars_precheckout_v1($1,$2,$3,$4,$5) r', [id, tg, currency, amount, queryId]).then(x => x.r);
const fulfill = (id, tg, amount, charge, currency = 'XTR') =>
  server('SELECT public.territory_stars_fulfill_v1($1,$2,$3,$4,$5) r', [id, tg, currency, amount, charge]).then(x => x.r);
const refund = (charge, tg = 111, amount = 150) =>
  server('SELECT public.territory_stars_refund_v1($1,$2,$3,$4) r', [charge, tg, 'XTR', amount]).then(x => x.r);

// Permissions: browsers cannot settle, the server key cannot read the tables directly.
for (const role of ['anon', 'authenticated']) {
  await rejects(as(role, owner, `SELECT public.territory_stars_fulfill_v1('${randomUUID()}',111,'XTR',150,'c')`), /permission denied/, role + ' fulfill');
  await rejects(as(role, owner, `SELECT public.territory_stars_refund_v1('c',111,'XTR',150)`), /permission denied/, role + ' refund');
  await rejects(as(role, owner, `SELECT public.territory_stars_precheckout_v1('${randomUUID()}',111,'XTR',150,'q')`), /permission denied/, role + ' precheckout');
  await rejects(as(role, owner, 'SELECT * FROM territory_private.stars_orders_v1'), /permission denied/, role + ' orders');
}
await rejects(as('anon', null, 'SELECT public.territory_stars_order_v1($1,$2)', ['stones_10', randomUUID()]), /permission denied/, 'anon order');
await rejects(server('SELECT * FROM territory_private.stars_catalog_v1'), /permission denied/, 'service table');

// Closed by default: nothing listed, nothing orderable.
eq((await player(owner, 'SELECT public.territory_stars_catalog_v1() r')).r, { items: [] });
await rejects(order(owner, 'stones_10'), /unknown_item/, 'inactive pack');
await db.exec(`UPDATE territory_private.stars_catalog_v1 SET active = true WHERE sku <> 'test_stone'`);
const catalog = (await player(owner, 'SELECT public.territory_stars_catalog_v1() r')).r.items;
eq(catalog.map(x => x.sku), ['starter_stones', 'stones_10', 'stones_30']);
ok(catalog.every(x => x.currency === 'XTR' && x.available === true));
await rejects(order(owner, 'free_gems'), /unknown_item/, 'unknown sku');
await rejects(order(banned, 'stones_10'), /telegram_account_required/, 'banned');
await rejects(order(noTelegram, 'stones_10'), /telegram_account_required/, 'no Telegram');
await rejects(player(null, 'SELECT public.territory_stars_order_v1($1,$2)', ['stones_10', randomUUID()]), /not_authenticated/, 'no session');

// Server price and payload; same operation returns the same order.
const op = randomUUID();
const a = await order(owner, 'stones_10', op);
eq([a.amount, a.currency, a.payload], [150, 'XTR', 'territory:' + a.orderId]);
eq((await order(owner, 'stones_10', op)).orderId, a.orderId);
await rejects(order(owner, 'stones_30', op), /operation_id_conflict/, 'operation reuse');

// Pre-checkout binds payer, currency and price.
eq(await precheck(a.orderId, 222, 150), false);
eq(await precheck(a.orderId, 111, 149), false);
eq(await precheck(a.orderId, 111, 150, 'USD'), false);
eq(await precheck(randomUUID(), 111, 150), false);
eq(await precheck(a.orderId, 111, 150), true);

// Payment pays once; a redelivered update changes nothing.
const before = await balance(owner);
eq(before, null);
eq(await fulfill(a.orderId, 111, 150, 'charge-a'), { state: 'paid' });
eq(await balance(owner), 15, 'first visit 5 + 10 bought');
eq(await fulfill(a.orderId, 111, 150, 'charge-a'), { state: 'paid' });
eq(await balance(owner), 15, 'redelivery pays nothing');
eq((await player(owner, 'SELECT public.territory_stars_status_v1($1) r', [a.orderId])).r, { state: 'paid', darkStones: 10 });
eq((await player(other, 'SELECT public.territory_stars_status_v1($1) r', [a.orderId])).r, { state: 'unknown' });
await rejects(order(owner, 'stones_10', op), /order_closed/, 'paid operation');
eq(await precheck(a.orderId, 111, 150), false);

// A second charge for a paid order or the same charge on another order is kept for support, not paid.
eq(await fulfill(a.orderId, 111, 150, 'charge-other'), { state: 'review' });
const b = await order(owner, 'stones_10');
eq(await fulfill(b.orderId, 111, 150, 'charge-a'), { state: 'review' });
eq(await balance(owner), 15);
eq(await fulfill(randomUUID(), 111, 150, 'charge-orphan'), { state: 'review' });
eq(Number((await db.query('SELECT count(*) n FROM territory_private.stars_unmatched_v1')).rows[0].n), 3);

// A payment whose price or payer differs is held, never paid.
const c = await order(owner, 'stones_10');
eq(await fulfill(c.orderId, 222, 150, 'charge-c'), { state: 'review' });
eq(await balance(owner), 15);
eq(await fulfill(c.orderId, 111, 150, 'charge-c'), { state: 'review' });
eq(await balance(owner), 15);

// Closing sales stops new orders and checkouts but still delivers taken Stars.
const d = await order(owner, 'stones_30');
eq(await precheck(d.orderId, 111, 390), true);
await db.exec(`UPDATE territory_private.stars_catalog_v1 SET active = false`);
eq(await precheck(d.orderId, 111, 390), false);
await rejects(order(owner, 'stones_30'), /unknown_item/, 'closed sales');
eq(await fulfill(d.orderId, 111, 390, 'charge-d'), { state: 'paid' });
eq(await balance(owner), 45);
await db.exec(`UPDATE territory_private.stars_catalog_v1 SET active = true WHERE sku <> 'test_stone'`);

// Starter pack: once per account, also not via a parallel open order.
const s1 = await order(owner, 'starter_stones'), s2 = await order(owner, 'starter_stones');
// Telegram can retry the same pre-checkout. A different query must wait for expiry.
const starterCheck = queryId => precheck(s1.orderId, 111, 100, 'XTR', queryId);
eq(await starterCheck('original'), true);
eq(await starterCheck('original'), true, 'same query is idempotent');
eq(await starterCheck('competing'), false, 'cannot replace an active reservation on the same order');
eq(await starterCheck('original'), true, 'rejected attempt preserves first query');
await db.query("UPDATE territory_private.stars_orders_v1 SET reserved_until = clock_timestamp() - interval '1 second' WHERE id = $1", [s1.orderId]);
eq(await starterCheck('competing'), true, 'expired reservation can be replaced');
eq(await starterCheck('original'), false, 'old query cannot reclaim a renewed reservation');
eq(await precheck(s2.orderId, 111, 100), false, 'starter reservation prevents parallel checkout');
eq(await fulfill(s1.orderId, 111, 100, 'charge-s1'), { state: 'paid' });
eq(await balance(owner), 55);
eq(await precheck(s2.orderId, 111, 100), false);
eq(await fulfill(s2.orderId,111,100,'late-second-starter'),{state:'review'});
eq(await balance(owner),55);
await rejects(order(owner, 'starter_stones'), /purchase_limit/, 'starter twice');
ok((await player(owner, 'SELECT public.territory_stars_catalog_v1() r')).r.items.find(x => x.sku === 'starter_stones').available === false);
ok((await player(other, 'SELECT public.territory_stars_catalog_v1() r')).r.items.find(x => x.sku === 'starter_stones').available === true);

await rejects(db.exec("UPDATE territory_private.stars_catalog_v1 SET amount=99 WHERE sku='stones_10'"), /check constraint/i, 'minimum Stars');
eq(await refund('charge-d',222,390), {state:'review'});
eq(await refund('charge-d',111,389), {state:'review'});
eq(await balance(owner),55);
const early=await order(owner,'stones_10');
eq(await refund('early'),{state:'review'});
eq(await fulfill(early.orderId,111,150,'early'),{state:'review'});
eq(await balance(owner),55);
// Refunds: once, and never below zero when stones were already spent.
eq(await refund('charge-d', 111, 390), { state: 'refunded' });
eq(await balance(owner), 25);
eq(await refund('charge-d', 111, 390), { state: 'refunded' });
eq(await balance(owner), 25, 'refund redelivery');
eq((await db.query(`SELECT clawed_back FROM territory_private.stars_orders_v1 WHERE charge_id='charge-d'`)).rows[0].clawed_back, 30, 'refund record kept');
await db.exec(`UPDATE territory_private.dark_stones_v1 SET balance = 3 WHERE player_id = '${owner}'`);
eq(await refund('charge-a'), { state: 'refunded' });
eq(await balance(owner), 0);
eq((await db.query(`SELECT clawed_back FROM territory_private.stars_orders_v1 WHERE charge_id='charge-a'`)).rows[0].clawed_back, 3);
eq(await refund('charge-unknown'), { state: 'review' });
eq(await fulfill(a.orderId, 111, 150, 'charge-a'), { state: 'refunded' }, 'payment after refund pays nothing');
eq(await balance(owner), 0);

// Order flood limit.
for (let i = 0; i < 20; i++) await order(other, 'stones_10');
await rejects(order(other, 'stones_10'), /too_many_orders/, 'flood').catch(async () => {
  const n = Number((await db.query(`SELECT count(*) n FROM territory_private.stars_orders_v1 WHERE player_id='${other}'`)).rows[0].n);
  throw new Error('flood limit not reached after ' + n);
});
// Owner summary: service role only, aggregates only, numbers match the ledger.
for (const role of ['anon', 'authenticated']) await rejects(as(role, owner, 'SELECT public.territory_admin_stars_summary_v1(30)'), /permission denied/, role + ' summary');
const summary = (await server('SELECT public.territory_admin_stars_summary_v1(30) r')).r;
const ledger = (await db.query(`SELECT
  count(*) FILTER (WHERE state IN ('paid','refunded') AND paid_at IS NOT NULL)::int purchases,
  count(DISTINCT player_id) FILTER (WHERE state IN ('paid','refunded') AND paid_at IS NOT NULL)::int buyers,
  coalesce(sum(amount) FILTER (WHERE state IN ('paid','refunded') AND paid_at IS NOT NULL),0)::int gross,
  count(*) FILTER (WHERE state='refunded')::int refunds,
  coalesce(sum(amount) FILTER (WHERE state='refunded'),0)::int refunded,
  count(*)::int created,
  count(*) FILTER (WHERE state='review')::int review
  FROM territory_private.stars_orders_v1`)).rows[0];
const unmatched = Number((await db.query('SELECT count(*) n FROM territory_private.stars_unmatched_v1')).rows[0].n);
ok(ledger.purchases > 0 && ledger.refunds > 0, 'fixture has sales and refunds');
eq([summary.purchases, summary.buyers, Number(summary.starsGross), summary.refunds, Number(summary.starsRefunded), summary.ordersCreated, summary.review],
  [ledger.purchases, ledger.buyers, ledger.gross, ledger.refunds, ledger.refunded, ledger.created, ledger.review + unmatched]);
eq(summary.activePlayers, 3, 'banned players are not counted as active');
eq(summary.byDay.reduce((n, d) => n + Number(d.stars), 0), ledger.gross);
eq(summary.byPack.reduce((n, d) => n + d.purchases, 0), ledger.purchases);
ok(!/telegram|charge|player_id|"name"/i.test(JSON.stringify(summary)), 'no identities in the summary');
await db.exec(`UPDATE territory_private.stars_orders_v1 SET paid_at = paid_at - interval '40 days', created = created - interval '40 days', refunded_at = refunded_at - interval '40 days'`);
const old = (await server('SELECT public.territory_admin_stars_summary_v1(30) r')).r;
eq([old.purchases, old.refunds, old.ordersCreated, old.byDay], [0, 0, 0, []], 'window excludes older sales');
eq((await server('SELECT public.territory_admin_stars_summary_v1(9999) r')).r.days, 365);

// Temporary 1-Star pack: one stone, once per account. No other pack can go below 100 Stars.
for (const [label, change] of [['ordinary price floor', `amount = 1 WHERE sku = 'stones_10'`], ['two Stars', `amount = 2 WHERE sku = 'test_stone'`],
  ['more stones', `dark_stones = 10 WHERE sku = 'test_stone'`], ['no limit', `per_player_limit = NULL WHERE sku = 'test_stone'`]])
  await rejects(db.query(`UPDATE territory_private.stars_catalog_v1 SET ${change}`), /violates check/, label);
const listed = async uid => (await player(uid, 'SELECT public.territory_stars_catalog_v1() r')).r.items.filter(i => i.sku === 'test_stone');
eq(await listed(owner), [], 'closed until opened by hand');
await rejects(order(owner, 'test_stone'), /unknown_item/, 'closed pack');
await db.query(`UPDATE territory_private.stars_catalog_v1 SET active = true WHERE sku = 'test_stone'`);
eq((await listed(owner)).map(i => [i.amount, i.darkStones, i.available]), [[1, 1, true]]);
const test = await order(owner, 'test_stone'), spare = await order(owner, 'test_stone');
eq(test.amount, 1);
eq(await precheck(test.orderId, 222, 1), false, 'another payer');
eq(await precheck(test.orderId, 111, 100), false, 'another price');
eq(await precheck((await order(owner, 'stones_30')).orderId, 111, 1), false, 'an ordinary pack cannot be paid with one Star');
eq(await precheck(test.orderId, 111, 1), true);
const had = await balance(owner);
eq(await fulfill(test.orderId, 111, 1, 'test-stone'), { state: 'paid' });
eq(await fulfill(test.orderId, 111, 1, 'test-stone'), { state: 'paid' });
eq(await balance(owner), had + 1, 'one stone, once');
eq(await precheck(spare.orderId, 111, 1), false, 'only one per account');
eq((await listed(owner)).map(i => i.available), [false]);
await db.query(`UPDATE territory_private.stars_catalog_v1 SET active = false WHERE sku = 'test_stone'`);
eq(await listed(other), []);
console.log(`PASS ${checks} TERRITORY Stars ledger checks (disposable PGlite; no Supabase, Telegram or player data).`);
