import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const query = readFileSync(new URL('./sql/consumable_balance_preflight.sql', import.meta.url), 'utf8')
  .trim().replace(/;$/, '');
const potion = { id: 'duplicate-id', type: 'potion', name: 'Health', rarity: 'common', qty: 3,
  effect: { stat: 'hp', value: 50, duration: 'instant' } };
const arena = { ...potion, type: 'arena', arenaEffect: 'heal_small', qty: 2 };
const stronger = { ...potion, effect: { ...potion.effect, value: 100 }, qty: 1 };
const lot = (qty, extra = {}) => ({ ...potion, ...extra, qty });
const rare = lot(6, { rarity: 'rare' });
const arenaLarge = { ...arena, arenaEffect: 'heal_large', qty: 7 };
const initial = [
  ['a', { inventory: [potion, lot(2), arena, arenaLarge, stronger, rare, { type: 'equipment' }], belt: [lot(4), null] }],
  ['b', { inventory: [lot(5)], belt: [] }],
  ['empty', { inventory: [], belt: [] }],
  ['malformed', { inventory: {}, belt: [lot('3'), lot(-2), lot(1.5), lot(0), false, null] }],
  ['bad-rarity', { inventory: [lot(1, { rarity: 'junk' })], belt: [] }],
  ['missing-name', { inventory: [lot(1, { name: undefined })], belt: [] }],
  ['bad-arena-effect', { inventory: [lot(1, { type: 'arena', arenaEffect: 7 })], belt: [] }],
  ['missing', {}],
];
const load = players => `TRUNCATE public.players;
INSERT INTO public.players (id, game_state) VALUES ${players.map(([id, save]) =>
    `('${id}', '${JSON.stringify(save).replaceAll("'", "''")}'::jsonb)`).join(',')};`;
const snapshot = `SELECT COALESCE(jsonb_agg(to_jsonb(s) ORDER BY s.player_id), '[]'::jsonb)
  FROM (${query}) s;`;
const move = structuredClone(initial);
move[0][1].inventory[0].qty -= 1;
move[0][1].belt[0].qty += 1;
const loss = structuredClone(move);
loss[0][1].belt[0].qty -= 1;
loss[1][1].inventory[0].qty += 1;
const setup = 'CREATE TABLE public.players (id text PRIMARY KEY, game_state jsonb);';

let snapshots;
if (process.argv.includes('--pg17-ci')) {
  // The workflow gives this fixture a fresh database on the CI loopback service.
  const output = execFileSync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1',
    '-h', '127.0.0.1', '-U', 'postgres', '-d', 'territory_consumable_snapshot_ci'], {
    input: `BEGIN;${setup}${[initial, move, loss].map(players =>
      `${load(players)}${snapshot}`).join('\n')}ROLLBACK;`,
    encoding: 'utf8',
  });
  snapshots = output.split('\n').filter(line => line.startsWith('[')).map(line => JSON.parse(line));
} else {
  const db = new PGlite();
  try {
    await db.exec(setup);
    snapshots = [];
    for (const players of [initial, move, loss]) {
      await db.exec(load(players));
      await db.exec('BEGIN READ ONLY');
      try {
        snapshots.push((await db.query(snapshot)).rows[0].coalesce);
      } finally {
        await db.exec('ROLLBACK');
      }
    }
  } finally {
    await db.close();
  }
}
const [before, moved, shifted] = snapshots;
assert.deepEqual(moved, before);
assert.notDeepEqual(shifted, before, 'equal global stock must not hide a transfer between players');
const byId = new Map(before.map(row => [row.player_id, row]));
const stocks = byId.get('a').stocks;
const expectedStocks = [[potion, '9'], [stronger, '1'], [rare, '6'], [arena, '2'], [arenaLarge, '7']];
assert.equal(stocks.length, expectedStocks.length);
for (const [item, quantity] of expectedStocks) {
  const { type, name, rarity, effect, arenaEffect = null } = item;
  const expected = { kind: { type, name, rarity, effect, arenaEffect }, quantity };
  assert.ok(stocks.some(stock => isDeepStrictEqual(stock, expected)),
    `Missing stock ${JSON.stringify(expected)}`);
}
assert.deepEqual(byId.get('b').stocks.map(x => x.quantity), ['5']);
assert.deepEqual(byId.get('empty'), { player_id: 'empty', invalid_sections: 0, invalid_entries: 0, stocks: [] });
assert.deepEqual(byId.get('malformed'), { player_id: 'malformed', invalid_sections: 1, invalid_entries: 5, stocks: [] });
for (const player_id of ['bad-rarity', 'missing-name', 'bad-arena-effect']) {
  assert.deepEqual(byId.get(player_id), { player_id, invalid_sections: 0, invalid_entries: 1, stocks: [] });
}
assert.equal(byId.get('missing').invalid_sections, 2);
console.log('PASS #466 read-only consumable snapshot: duplicate lots, belt transfer, cross-player drift, malformed saves');
