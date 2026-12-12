// #314: floating cave numbers are compact whole numbers and never overlap at one spot.
// Presentation only: combat keeps exact values, so a seeded floor must play out identically.
import assert from 'node:assert/strict';
import { build } from 'esbuild';

async function module(path) {
  const result = await build({ entryPoints: [path], bundle: true, write: false, format: 'esm', platform: 'node' });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
}
const engine = await module('src/game/cavePreviewWorld/engine.ts');
const { numberStack } = await module('src/components/pve/cavePreview/stageFx.ts');
const { effectLabel } = engine;

assert.equal(effectLabel('−284.57711442786075'), '−285');
assert.equal(effectLabel('+0.4'), '+1', 'a real non-zero heal never reads as zero');
assert.equal(effectLabel('1135'), '1135');
assert.equal(effectLabel('+10 ✦'), '+10 ✦');
assert.equal(effectLabel('−3s'), '−3s');
assert.equal(effectLabel('dodge'), 'dodge');
assert.equal(effectLabel('−NaN'), null);
assert.equal(effectLabel('Infinity'), null);

// A floor with honour and defence bonuses: the case seen on a real phone (floor 40).
function run(withLabels) {
  let seed = 4040; const saved = Math.random;
  Math.random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  try {
    const w = engine.createWorld(); engine.start(w);
    w.honorBonus = .37; w.defenseBonus = 47; w.critChance = 25; w.auto = true; // start() resets the world
    const trace = []; const labels = new Set(); let portals = 0, stacked = 0;
    for (let i = 0; i < 100000 && !['VICTORY', 'DEFEAT'].includes(w.phase); i++) {
      if (w.phase === 'PORTAL_CHOICE') engine.choosePortal(w, portals++ % 3);
      engine.update(w, .025);
      trace.push([w.hp, w.kills, w.enemies.map(e => e.hp).join(',')].join('|'));
      if (!withLabels) continue;
      for (const e of w.effects) {
        labels.add(e.text);
        if (numberStack(w.effects, e) > 0) stacked++;
      }
    }
    return { trace, labels, stacked, phase: w.phase, time: w.time, kills: w.kills, hp: w.hp };
  } finally { Math.random = saved; }
}
const after = run(true);
for (const label of after.labels) {
  assert.ok(!/\d\.\d|NaN|Infinity/.test(label), `floating label must be compact: ${label}`);
}
assert.ok([...after.labels].some(l => /^−\d+$/.test(l)), 'hero damage numbers were shown');
assert.ok(after.stacked > 0, 'simultaneous labels at one spot are stacked');

// Optional proof against an earlier engine: copy it next to engine.ts (so its imports resolve)
// and pass CAVE_BASE_ENGINE=src/game/cavePreviewWorld/<copy>.ts. The seeded fight must match.
const base = process.env.CAVE_BASE_ENGINE ? await module(process.env.CAVE_BASE_ENGINE) : null;
if (base) {
  const compare = (() => {
    let seed = 4040; const r = Math.random;
    Math.random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    try {
      const w = base.createWorld(); base.start(w);
      w.honorBonus = .37; w.defenseBonus = 47; w.critChance = 25; w.auto = true; const trace = []; let portals = 0; let fractional = false;
      for (let i = 0; i < 100000 && !['VICTORY', 'DEFEAT'].includes(w.phase); i++) {
        if (w.phase === 'PORTAL_CHOICE') base.choosePortal(w, portals++ % 3);
        base.update(w, .025);
        trace.push([w.hp, w.kills, w.enemies.map(e => e.hp).join(',')].join('|'));
        if (w.effects.some(e => /\d\.\d/.test(e.text))) fractional = true;
      }
      return { trace, fractional, phase: w.phase, time: w.time };
    } finally { Math.random = r; }
  })();
  assert.ok(compare.fractional, 'main shows fractional labels in this scenario (defect reproduced)');
  assert.deepEqual(after.trace, compare.trace, 'combat is unchanged tick by tick');
  assert.equal(after.phase, compare.phase); assert.equal(after.time, compare.time);
}
console.log(`Cave number labels PASS: ${after.labels.size} labels, whole numbers only, ${after.stacked} stacked, ${after.phase} ${base ? '(identical to main)' : ''}`);
