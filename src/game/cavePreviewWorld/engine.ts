import { BIOMES, CREATURES, PORTALS, type Biome, type Species } from './catalog';
export type Phase = 'LOBBY' | 'ENTER' | 'RUN_RIGHT' | 'WAVE_SPAWN' | 'APPROACH' | 'FIGHT' | 'CLEAR' | 'PORTAL_CHOICE' | 'PORTAL_ENTER' | 'NEXT_ROOM' | 'BOSS' | 'VICTORY' | 'DEFEAT';
export type Pose = 'idle' | 'run' | 'attack' | 'hit' | 'block' | 'dodge' | 'death';
export type Skill = 'cleave' | 'ward' | 'heal' | 'dodge';
/** 'shove' and 'breaker' answer the player's habits; 'echo' and 'channel' are the own moves of phases 2 and 3. */
export type BossMove = 'shove' | 'breaker' | 'echo' | 'channel';
export interface Enemy { /** Hall champion (#490): own pattern, same total wave health. */ elite?: boolean; openUntil?: number; braceUntil?: number; braceReady?: number; struck?: number; /** Common foes (#490): one reaction per life. */ reacted?: boolean; hopUntil?: number; feint?: boolean; move?: BossMove; /** The first half of an 'echo' has landed. */ echoed?: boolean; id: number; species: Species; worldX: number; hp: number; maxHp: number; pose: Pose; poseUntil: number; ready: number; impact: number; deathAt: number; lane: number; attacks: number; heavy: boolean }
export interface Effect { x: number; lane: number; text: string; kind: 'hit' | 'block' | 'heal' | 'slash' | 'shock' | 'energy' | 'dodge' | 'impact'; born: number }
export interface World {
  rules: 1 | 2; floor: number; unlockedFloor: number; stars: number[];
  honorBonus: number; critChance: number; critDamage: number;
  wings: 'none' | 'astral' | 'ember';
  speed: 1 | 2; autoPotions: boolean; belt: number[]; beltUsed: number[];
  potionReady: number; furyUntil: number; maxHp: number; attackBonus: number; defenseBonus: number;
  phase: Phase; phaseAt: number; time: number; room: number; wave: number; biome: Biome; route: Biome[]; heroX: number; cameraX: number;
  hp: number; energy: number; pose: Pose; poseUntil: number; heroReady: number; heroImpact: number; target: number; shieldUntil: number;
  enemies: Enemy[]; effects: Effect[]; auto: boolean; paused: boolean; kills: number; nextId: number; selected: number | null; portalX: number;
  cooldown: Record<Skill, number>; followerReady: number[]; followerX: number[]; followerHp: number[]; followerPose: Pose[]; followerUntil: number[]; bossSpawned: boolean; bossPhase: number; blocks: number; casts: number; hitStop: number; runeCollected: boolean;
  /** Boss memory of the recent past: blocks and unanswered strikes, the previous answer (0 none, 1 shove, 2 breaker), stumble window. */
  bossBlocks: number; bossStrikes: number; bossAnswer: number; bossOpenUntil: number;
  heroActionAt: number; combo: number; dodgeUntil: number; dodges: number;
  cleaveImpact: number; cleaveTargets: number[]; followerImpact: number[]; followerTarget: number[];
  /** Travel: continuous velocity, room origin, current stop and total distance walked. */
  heroV: number; roomX: number; stopX: number; distance: number; followerV: number[]; followerStride: number[]; alertAt: number; shake: number;
}
/** World-space travel. One unit is one canvas pixel of the 430-wide stage. */
export const TRAVEL = { run: 138, accel: 300, brake: 260, firstLeg: 520, leg: 640, bossLeg: 700, portalLeg: 560, aggro: 250, bossAggro: 300, follow: 190, portalScreenX: 262, followerGap: [118, 184] };
/** Companions (#490 §3). In a fight they close up, because the camera leaves only about 150 units behind the hero.
 * Whoever is not in the middle of a blow covers from a heavy one that reaches the whole party: slightly less splash, no attack meanwhile.
 * A stronger cover (.8 and below) made the hardest route winnable without touching a single skill. */
export const SQUAD = { fightGap: [80, 122], coverSplash: .9 };
const FIGHTING: Phase[] = ['WAVE_SPAWN', 'APPROACH', 'FIGHT', 'BOSS'];
/** Local demo tuning only. No relationship to live combat or the economy. */
export const BALANCE = { maxHp: 900, regen: 1.8, killEnergy: 3, openingRun: 2.4, betweenWaves: 1.2, basicDamage: 30, cleaveDamage: 105, healing: 280, wardSeconds: 2.1, bossHp: 1500 };
export const MAX_HP = BALANCE.maxHp;
export const SKILLS = { cleave: { cost: 32, cooldown: 6 }, ward: { cost: 22, cooldown: 5 }, heal: { cost: 35, cooldown: 12 }, dodge: { cost: 18, cooldown: 5 } };
export function createWorld(): World {
  return { rules: 2, floor: 1, unlockedFloor: 1, stars: [], honorBonus: 0, critChance: 0, critDamage: 50, wings: 'none', speed: 1, autoPotions: false, belt: Array(7).fill(5), beltUsed: Array(7).fill(0), potionReady: 0, furyUntil: 0, maxHp: MAX_HP, attackBonus: 0, defenseBonus: 0,
    phase: 'LOBBY', phaseAt: 0, time: 0, room: 0, wave: 0, biome: 'crystal', route: ['crystal'], heroX: 175, cameraX: 0, hp: MAX_HP, energy: 65,
    pose: 'idle', poseUntil: 0, heroReady: 0, heroImpact: 0, target: -1, shieldUntil: 0, enemies: [], effects: [], auto: false, paused: false, kills: 0, nextId: 0,
    selected: null, portalX: 0, cooldown: { cleave: 0, ward: 0, heal: 0, dodge: 0 }, followerReady: [0, .6], followerX: [175 - TRAVEL.followerGap[0], 175 - TRAVEL.followerGap[1]], followerHp: [260, 220], followerPose: ['idle', 'idle'], followerUntil: [0, 0], bossSpawned: false, bossPhase: 1, blocks: 0, casts: 0, hitStop: 0, runeCollected: false,
    bossBlocks: 0, bossStrikes: 0, bossAnswer: 0, bossOpenUntil: 0,
    heroActionAt: 0, combo: 0, dodgeUntil: 0, dodges: 0, cleaveImpact: 0, cleaveTargets: [], followerImpact: [0, 0], followerTarget: [-1, -1],
    heroV: 0, roomX: 0, stopX: 0, distance: 0, followerV: [0, 0], followerStride: [0, 0], alertAt: -10, shake: 0 };
}
/** Boss answers reuse the heavy slot, so they never add blows. A shove hurts less but breaks the hero's rhythm;
 * a breaker halves Ward's protection and leaves the boss open when evaded.
 * One heavy cycle holds about nine strikes, so 12 means the previous heavy blow was not answered at all. */
export const BOSS_ANSWER = { firstAttack: 6, blocks: 2, strikes: 12, shovePower: .7, stagger: 1.2, breakerWard: .5, openSeconds: 2, openDamage: 1.25 };
/** Phase moves share the plain heavy blow's power: an echo lands as two halves (Ward outlasts both, one evade does not),
 * a channel winds up longer and Cleave breaks it. Neither adds damage, and the rest after the blow stays the same. */
export const BOSS_PHASE = { echoGap: .8, channelWindup: 2.2, brokenSeconds: 1.2 };
const phaseMove = (w: World): BossMove | undefined => w.rules !== 2 ? undefined : w.bossPhase === 3 ? 'channel' : w.bossPhase === 2 ? 'echo' : undefined;
/** Full length of the boss windup now on screen; shared by the engine and every telegraph. */
export const bossWindup = (e: Enemy) => !e.heavy ? .95 : e.echoed ? BOSS_PHASE.echoGap : e.move === 'channel' ? BOSS_PHASE.channelWindup : 1.45;
/** Champions close every hall. Each third blow is telegraphed, twice as hard and followed by a matching rest.
 * Casters brace after a flurry of basic strikes: Cleave breaks the guard. The others are left open by a timed evade. */
export const ELITE = { hp: 1.8, windup: 1, power: 2, rest: 2.4, open: 1.5, flurry: 3, brace: 1.8, braceCooldown: 6, braceResist: .5 };
/** Raiders hop away when badly hurt, casters delay the blow after meeting a guard, boars dig in after Cleave.
 * Once per foe, never stronger or more frequent attacks. */
export const REACTION = { hop: .35, hopSpeed: 200, hopRest: .9, feint: .95, dig: 1.2 };
const canReact = (w: World, e: Enemy) => w.rules === 2 && !e.elite && e.species !== 'boss' && !e.reacted && e.hp > 0;
export const eliteAlive = (w: World) => w.enemies.find(e => e.elite && e.hp > 0);
export const isBraced = (w: World, e: Enemy) => (e.braceUntil ?? 0) > w.time;
export const isOpen = (w: World, e: Enemy) => e.hp > 0 && (e.species === 'boss' ? w.bossOpenUntil : e.openUntil ?? 0) > w.time;
function crown(w: World) {
  const pack = w.enemies, chief = pack[pack.length - 1];
  if (!chief || pack.length < 2) return;
  // Health is moved, never added: the wave costs exactly as much effort as before.
  const extra = Math.round(chief.maxHp * (ELITE.hp - 1)), others = pack.slice(0, -1), pool = others.reduce((n, e) => n + e.maxHp, 0);
  let moved = 0;
  for (const e of others) { const part = Math.floor(extra * e.maxHp / pool); e.maxHp -= part; e.hp = e.maxHp; moved += part; }
  chief.maxHp += moved; chief.hp = chief.maxHp; chief.elite = true;
}
function bossAnswer(w: World, boss: Enemy): BossMove | undefined {
  if (w.rules !== 2 || boss.attacks < BOSS_ANSWER.firstAttack) return undefined;
  const move = w.bossBlocks >= BOSS_ANSWER.blocks ? 'breaker' : w.bossStrikes >= BOSS_ANSWER.strikes ? 'shove' : undefined;
  const code = move === 'breaker' ? 2 : move ? 1 : 0;
  // The same answer never comes twice in a row: the player always gets a plain blow in between.
  if (!code || code === w.bossAnswer) { w.bossAnswer = 0; return undefined; }
  w.bossAnswer = code; w.bossBlocks = 0; w.bossStrikes = 0;
  return move;
}
/** Dark gear raises both sides of a fight, so a stronger hero meets a deeper cave while upgrades still pay off. */
const might = (w: World) => (BALANCE.basicDamage + w.attackBonus) / BALANCE.basicDamage;
const vigor = (w: World) => w.maxHp / MAX_HP;
const depth = (ratio: number) => 1 + (ratio - 1) * .85;
export const heroStrikeDamage = (w: World, roll = Math.random() * 100) => Math.round((BALANCE.basicDamage + w.attackBonus + (w.furyUntil > w.time ? Math.round(10 * might(w)) : 0)) * (roll < w.critChance ? 1 + w.critDamage / 100 : 1));
function phase(w: World, value: Phase) { w.phase = value; w.phaseAt = w.time; }
export function start(w: World, floor = w.floor) { const { rules, unlockedFloor } = w; Object.assign(w, createWorld()); w.rules = rules; w.unlockedFloor = unlockedFloor; w.floor = Math.max(1, Math.min(unlockedFloor, floor)); if (rules === 2) { w.portalX = w.heroX + 250; w.stopX = w.portalX - 128; phase(w, 'RUN_RIGHT'); } else phase(w, 'ENTER'); }
export const DIFFICULTY = [
  { stars: 1, count: 9, hp: 1, damage: 1, resistance: 1, lootRolls: 1, color: '#80e7a3' },
  { stars: 2, count: 10, hp: 1.12, damage: 1.12, resistance: 1.04, lootRolls: 2, color: '#64c9ff' },
  { stars: 3, count: 11, hp: 1.25, damage: 1.25, resistance: 1.08, lootRolls: 3, color: '#d4a0ff' },
] as const; // Isolated tuning proposal; no production drop percentages.
export const difficulty = (w: World) => DIFFICULTY[(w.stars[w.stars.length - 1] ?? 1) - 1];
export const portalsFor = (w: World) => w.rules === 1 ? PORTALS[Math.min(w.room, 1)] : DIFFICULTY.map((d, i) => ({ ...(i === 2 ? {biome: 'crystal' as Biome, title: BIOMES.crystal.name, hint: '', symbol: '◆'} : PORTALS[Math.min(w.stars.length % 2, 1)][i]), stars: d.stars, color: d.color }));
export const portalOffset = (w: World, i: number) => i * (w.rules === 2 ? 82 : 112);
export const POTIONS = [
  { id: 'small', ru: 'Малое лечение', en: 'Small heal', effectRu: '+120 HP', effectEn: '+120 HP', color: '#d35b55' },
  { id: 'large', ru: 'Большое лечение', en: 'Greater heal', effectRu: '+240 HP', effectEn: '+240 HP', color: '#f17b67' },
  { id: 'energy', ru: 'Энергия', en: 'Energy', effectRu: '+35 энергии', effectEn: '+35 energy', color: '#55c8ed' },
  { id: 'ward', ru: 'Каменная кожа', en: 'Stoneskin', effectRu: 'Защита на 3 сек', effectEn: 'Guard for 3 sec', color: '#c2a77a' },
  { id: 'fury', ru: 'Ярость', en: 'Fury', effectRu: '+10 к удару · 10 сек', effectEn: '+10 strike damage · 10 sec', color: '#ffab50' },
  { id: 'spring', ru: 'Настой отряда', en: 'Party tonic', effectRu: '+80 HP отряду', effectEn: '+80 party HP', color: '#a4d67b' },
  { id: 'focus', ru: 'Ясность', en: 'Clarity', effectRu: 'Откаты −3 сек', effectEn: 'Cooldowns −3 sec', color: '#b09bfa' },
] as const;
export function potionBlock(w: World, slot: number): string | null {
  if (!Number.isInteger(slot) || slot < 0 || slot >= 7) return 'slot';
  if (w.paused || !['APPROACH', 'FIGHT', 'BOSS'].includes(w.phase) || w.hp <= 0) return 'phase';
  if (w.belt[slot] <= 0 || w.beltUsed[slot] >= 5) return 'empty';
  if (w.time < w.potionReady) return 'cooldown';
  if ((slot === 0 || slot === 1) && w.hp >= w.maxHp) return 'full';
  if (slot === 2 && w.energy >= 100) return 'full';
  if (slot === 3 && w.shieldUntil > w.time) return 'active';
  if (slot === 4 && w.furyUntil > w.time) return 'active';
  if (slot === 5 && w.hp >= w.maxHp && w.followerHp.every((hp, i) => hp <= 0 || hp >= (i ? 220 : 260))) return 'full';
  if (slot === 6 && Object.values(w.cooldown).every(value => value <= w.time)) return 'full';
  return null;
}
export function drinkPotion(w: World, slot: number): boolean {
  if (potionBlock(w, slot)) return false;
  w.belt[slot]--; w.beltUsed[slot]++; w.potionReady = w.time + .7;
  if (slot === 0 || slot === 1 || slot === 5) {
    const amount = Math.min(w.maxHp - w.hp, Math.round((slot === 0 ? 120 : slot === 1 ? 240 : 80) * vigor(w)));
    w.hp += amount; fx(w, w.heroX, `+${amount}`, 'heal');
    if (slot === 5) w.followerHp = w.followerHp.map((hp, i) => hp > 0 ? Math.min(i ? 220 : 260, hp + 80) : 0);
  }
  if (slot === 2) { const gain = Math.min(35, 100 - w.energy); w.energy += gain; fx(w, w.heroX, `+${Math.floor(gain)} ✦`, 'energy'); }
  if (slot === 3) { w.shieldUntil = w.time + 3; fx(w, w.heroX, 'ward', 'block'); }
  if (slot === 4) { w.furyUntil = w.time + 10; fx(w, w.heroX, '+10', 'energy'); }
  if (slot === 6) { for (const key of Object.keys(SKILLS) as Skill[]) w.cooldown[key] = Math.max(w.time, w.cooldown[key] - 3); fx(w, w.heroX, '−3s', 'energy'); }
  return true;
}
/** Wall time is bounded and substepped. x2 remains x2 at 30/60/120 Hz. */
export function advanceRealtime(w: World, delta: number) {
  let remaining = Math.min(.1, Math.max(0, delta)) * w.speed;
  while (remaining > .000001) { const step = Math.min(.025, remaining); update(w, step); remaining -= step; }
}
export function choosePortal(w: World, index: number) {
  if (w.paused || w.phase !== 'PORTAL_CHOICE' || (!Number.isInteger(index) || index < 0 || index > (w.rules === 2 ? 2 : 1))) return false;
  w.selected = index; phase(w, 'PORTAL_ENTER'); return true;
}
export function collectRune(w: World) {
  if (w.phase !== 'RUN_RIGHT' || w.paused || w.runeCollected) return false;
  w.runeCollected = true; w.energy = Math.min(100, w.energy + 10); fx(w, w.heroX, '+10 ✦', 'energy'); return true;
}
/** Presentation only: combat keeps exact values, floating labels show compact whole numbers. */
export function effectLabel(text: string): string | null {
  if (/NaN|Infinity/.test(text)) return null;
  return text.replace(/\d+\.\d+(?:e[+-]?\d+)?/gi, n => String(Math.max(1, Math.round(Number(n)))));
}
function fx(w: World, x: number, text: string, kind: Effect['kind'], lane = 0) {
  const label = effectLabel(text);
  if (label !== null) w.effects.push({ x, text: label, kind, born: w.time, lane });
}
function hurt(w: World, enemy: Enemy, damage: number) {
  if (enemy.hp <= 0) return;
  damage = Math.round(damage / (w.rules === 2 && enemy.species !== 'boss' ? difficulty(w).resistance : 1));
  if (isBraced(w, enemy)) damage = Math.max(1, Math.round(damage * ELITE.braceResist));
  if (isOpen(w, enemy)) damage = Math.round(damage * BOSS_ANSWER.openDamage);
  enemy.hp = Math.max(0, enemy.hp - damage);
  w.hitStop = .025;
  if (!enemy.hp || !enemy.impact) { enemy.pose = enemy.hp ? 'hit' : 'death'; enemy.poseUntil = w.time + .32; }
  enemy.worldX += enemy.species === 'boss' ? 2 : 9;
  fx(w, enemy.worldX, String(damage), 'hit', enemy.lane);
  fx(w, enemy.worldX - 20, '', 'impact', enemy.lane);
  if (!enemy.hp) { enemy.deathAt = w.time; enemy.impact = 0; w.kills++; w.energy = Math.min(100, w.energy + BALANCE.killEnergy); }
}
export type SkillBlock = 'paused' | 'not-fighting' | 'cooldown' | 'energy' | 'no-target' | 'full-health';
/** Shared by input validation and the HUD so a lit button always means a usable skill. */
export function skillBlock(w: World, key: Skill): SkillBlock | null {
  const spec = SKILLS[key];
  if (w.paused) return 'paused';
  if (!['FIGHT', 'BOSS', 'APPROACH'].includes(w.phase) || w.hp <= 0) return 'not-fighting';
  if (w.cooldown[key] > w.time) return 'cooldown';
  if (w.energy < spec.cost) return 'energy';
  if (key === 'cleave' && !w.enemies.some(e => e.hp > 0 && e.worldX - w.heroX < 240)) return 'no-target';
  if (key === 'heal' && w.hp === w.maxHp && w.followerHp.every((hp, i) => hp <= 0 || hp === (i ? 220 : 260))) return 'full-health';
  return null;
}
export function skill(w: World, key: Skill) {
  if (skillBlock(w, key)) return false;
  const spec = SKILLS[key];
  const targets = w.enemies.filter(e => e.hp > 0 && e.worldX - w.heroX < 240);
  w.casts++; w.energy -= spec.cost; w.cooldown[key] = w.time + spec.cooldown;
  if (key === 'cleave') { w.heroImpact = 0; w.cleaveTargets = targets.map(e => e.id); w.cleaveImpact = w.time + .3; w.combo = 2; w.pose = 'attack'; w.heroReady = Math.max(w.heroReady, w.time + .7); }
  if (key === 'ward') { w.heroImpact = 0; w.followerPose = w.followerHp.map(hp => hp > 0 ? 'block' : 'death'); w.followerUntil = [w.time + .45, w.time + .45]; w.shieldUntil = w.time + BALANCE.wardSeconds; w.pose = 'block'; fx(w, w.heroX, 'ward', 'block'); }
  if (key === 'heal') {
    const restored = Math.min(Math.round(BALANCE.healing * vigor(w)), w.maxHp - w.hp); w.hp += restored;
    w.followerHp = w.followerHp.map((hp, i) => hp > 0 ? Math.min(i ? 220 : 260, hp + 65) : 0);
    if (w.followerHp[1] > 0) { w.followerPose[1] = 'attack'; w.followerUntil[1] = w.time + .75; }
    fx(w, w.heroX, `+${restored}`, 'heal'); return true;
  }
  if (key === 'dodge') { w.dodgeUntil = w.time + .65; w.pose = 'dodge'; w.heroImpact = 0; }
  w.heroActionAt = w.time; w.poseUntil = w.time + (key === 'cleave' ? .7 : key === 'dodge' ? .65 : .45); return true;
}
/** Enemies are placed ahead on the road and wait there; the hero has to physically reach them. */
function spawn(w: World, boss = false) {
  const pool = BIOMES[w.biome].enemies;
  const species: Species[] = boss ? ['boss'] : w.rules === 2 ? Array.from({ length: w.wave === 2 ? difficulty(w).count - 6 : 3 }, (_, i) => pool[i % pool.length]) : pool;
  const leg = boss ? TRAVEL.bossLeg : w.wave === 0 ? TRAVEL.firstLeg : TRAVEL.leg;
  species.forEach((s, i) => { const spec = CREATURES[s]; w.enemies.push({ id: w.nextId++, species: s, hp: Math.round((boss ? BALANCE.bossHp : spec.hp) * depth(might(w)) * (w.rules === 2 && !boss ? difficulty(w).hp : 1)), maxHp: Math.round((boss ? BALANCE.bossHp : spec.hp) * depth(might(w)) * (w.rules === 2 && !boss ? difficulty(w).hp : 1)), worldX: w.heroX + leg + i * 85, pose: 'idle', poseUntil: 0, ready: 0, impact: 0, deathAt: 0, lane: i % 3, attacks: 0, heavy: false }); });
  if (w.rules === 2 && !boss && w.wave === 2) crown(w);
  w.stopX = w.heroX + leg; phase(w, 'RUN_RIGHT');
}
const toward = (value: number, target: number, amount: number) => value < target ? Math.min(target, value + amount) : Math.max(target, value - amount);
/** Semi-implicit acceleration with a stopping distance: continuous starts and braking, never past `limit`. */
function travel(w: World, dt: number, limit: number, top = TRAVEL.run) {
  const remaining = Math.max(0, limit - w.heroX);
  const desired = w.time < w.poseUntil ? 0 : Math.min(top, Math.sqrt(2 * TRAVEL.brake * remaining));
  w.heroV = toward(w.heroV, desired, (desired > w.heroV ? TRAVEL.accel : TRAVEL.brake * 1.6) * dt);
  const dx = Math.min(remaining, w.heroV * dt);
  w.heroX += dx; w.distance += dx;
  if (remaining < .05) w.heroV = 0;
  if (w.time >= w.poseUntil) w.pose = w.heroV > 9 ? 'run' : 'idle';
}
export function update(w: World, delta: number) {
  if (w.paused || ['LOBBY', 'VICTORY', 'DEFEAT'].includes(w.phase)) return;
  const dt = Math.min(.05, Math.max(0, delta));
  if (w.hitStop > 0) { w.hitStop = Math.max(0, w.hitStop - dt); return; }
  w.time += dt;
  w.effects = w.effects.filter(e => w.time - e.born < 1);
  w.energy = Math.min(100, w.energy + dt * BALANCE.regen);
  if (w.autoPotions && w.hp <= w.maxHp * .35) {
    if (!drinkPotion(w, 1)) drinkPotion(w, 0);
  }
  if (w.cleaveImpact && w.time >= w.cleaveImpact) {
    w.cleaveImpact = 0;
    w.enemies.filter(e => w.cleaveTargets.includes(e.id) && e.worldX - w.heroX < 260).forEach(e => { if (e.species === 'boss') w.bossStrikes++; const broken = e.hp > 0 && e.move === 'channel' && e.impact > w.time; if (broken) e.impact = 0; if (e.elite) { e.braceUntil = 0; e.struck = 0; } hurt(w, e, Math.round(BALANCE.cleaveDamage * might(w))); if (broken && e.hp > 0) w.bossOpenUntil = w.time + BOSS_PHASE.brokenSeconds; if (e.species === 'eel' && canReact(w, e)) { e.reacted = true; e.braceUntil = w.time + REACTION.dig; } });
    fx(w, w.heroX + 70, '', 'slash'); w.cleaveTargets = [];
  }
  const age = w.time - w.phaseAt;
  // One physical step per tick, even when a phase hands over to the next one inside this tick.
  let stepped = false;
  const go = (limit: number, top?: number) => { if (!stepped) { stepped = true; travel(w, dt, limit, top); } };
  w.shake = Math.max(0, w.shake - dt * 3.2);
  if (w.phase === 'ENTER' && age > .65) spawn(w);
  if (w.phase === 'RUN_RIGHT') {
    const lead = w.enemies.reduce<Enemy | undefined>((a, b) => b.hp > 0 && (!a || b.worldX < a.worldX) ? b : a, undefined);
    if (lead) {
      // The party is spotted: the road stops here until the pack is beaten.
      go(lead.worldX - 110);
      if (lead.worldX - w.heroX <= (lead.species === 'boss' ? TRAVEL.bossAggro : TRAVEL.aggro)) {
        w.alertAt = w.time; w.enemies.forEach((e, i) => { e.ready = w.time + 1 + i * .4; });
        fx(w, lead.worldX, '!', 'energy', lead.lane); phase(w, 'WAVE_SPAWN');
      }
    } else {
      go(w.stopX);
      if (w.heroX >= w.stopX - .05 && w.heroV === 0) { w.pose = 'idle'; phase(w, 'PORTAL_CHOICE'); }
    }
  }
  if (w.phase === 'WAVE_SPAWN') {
    const lead = w.enemies.find(e => e.hp > 0);
    if (lead) go(lead.worldX - 110);
    if (w.time - w.phaseAt > .25) phase(w, w.enemies.some(e => e.species === 'boss') ? 'BOSS' : 'APPROACH');
  }
  if (['APPROACH', 'FIGHT', 'BOSS'].includes(w.phase)) {
    const alive = w.enemies.filter(e => e.hp > 0);
    const boss = alive.find(e => e.species === 'boss');
    if (boss) w.bossPhase = boss.hp / boss.maxHp > .66 ? 1 : boss.hp / boss.maxHp > .33 ? 2 : 3;
    const nearest = alive.reduce<Enemy | undefined>((a, b) => !a || b.worldX < a.worldX ? b : a, undefined);
    if (nearest) go(nearest.worldX - (nearest.species === 'boss' ? 170 : 110));
    else { w.heroV = 0; if (w.time > w.poseUntil) w.pose = 'idle'; }
    for (const e of alive) {
      const spec = CREATURES[e.species]; const gap = e.worldX - w.heroX;
      if ((e.hopUntil ?? 0) > w.time) { e.worldX += dt * REACTION.hopSpeed; continue; }
      const formationGap = Math.max(spec.range, 80 + alive.indexOf(e) * 56);
      if (gap > formationGap && w.time > e.poseUntil) { e.worldX -= dt * spec.speed; e.pose = 'run'; }
      else if (w.time > e.poseUntil) e.pose = 'idle';
      if (gap <= spec.range + 16 && w.time >= e.ready && e.pose !== 'hit' && !e.impact) {
        e.attacks++; e.heavy = (e.species === 'boss' || !!e.elite) && e.attacks % 3 === 0;
        e.echoed = undefined;
        e.move = e.heavy && e.species === 'boss' ? bossAnswer(w, e) ?? phaseMove(w) : undefined;
        const windup = e.species === 'boss' ? bossWindup(e) : e.heavy ? ELITE.windup : e.feint ? REACTION.feint : .5;
        e.pose = 'attack'; e.poseUntil = w.time + windup + .3; e.impact = w.time + windup; e.ready = w.time + (e.species === 'boss' ? 3.6 - w.bossPhase * .15 + (e.move === 'channel' ? windup - 1.45 : e.move === 'echo' ? BOSS_PHASE.echoGap : 0) : e.heavy ? 2.4 + ELITE.rest : 2.4);
      }
      if (e.impact && w.time >= e.impact) {
        const second = !!e.echoed, half = e.move === 'echo';
        e.impact = 0; e.echoed = undefined;
        if (half && !second) { e.echoed = true; e.impact = w.time + BOSS_PHASE.echoGap; e.pose = 'attack'; e.poseUntil = e.impact + .3; }
        if (Math.abs(e.worldX - w.heroX) <= spec.range + 35) {
          const dodged = w.time < w.dodgeUntil;
          const blocked = !dodged && w.time < w.shieldUntil; const rawPower = Math.round((e.species === 'boss' ? (e.heavy ? 125 + w.bossPhase * 30 : 45 + w.bossPhase * 12) : spec.damage * (e.heavy ? ELITE.power : 1)) * depth(vigor(w)) * (w.rules === 2 && e.species !== 'boss' ? difficulty(w).damage : 1));
          const power = Math.max(1, (rawPower - Math.floor(w.defenseBonus / 15)) / (1 + w.honorBonus)); const force = e.move === 'shove' ? power * BOSS_ANSWER.shovePower : half ? power / 2 : power;
          const damage = dodged ? 0 : blocked ? Math.ceil(force * (e.move === 'breaker' ? BOSS_ANSWER.breakerWard : .15)) : e.move === 'shove' || half ? Math.max(1, Math.round(force)) : power;
          if (e.species === 'boss' && (blocked || dodged)) { w.bossStrikes = 0; if (blocked && !second) w.bossBlocks++; }
          if (blocked) w.blocks++;
          if (dodged) w.dodges++;
          w.hp = Math.max(0, w.hp - damage); w.pose = dodged ? 'dodge' : blocked ? 'block' : 'hit'; w.poseUntil = Math.max(w.poseUntil, w.time + .28); w.heroActionAt = w.time;
          e.feint = undefined;
          if (e.species === 'moth' && blocked && canReact(w, e)) { e.reacted = true; e.feint = true; }
          if (e.elite && e.heavy && dodged) e.openUntil = w.time + ELITE.open;
          if (e.move === 'shove' && !dodged && !blocked) { w.heroImpact = 0; w.heroReady = Math.max(w.heroReady, w.time + BOSS_ANSWER.stagger); }
          if (e.move === 'breaker' && dodged) { w.bossOpenUntil = w.time + BOSS_ANSWER.openSeconds; e.ready += 1; }
          fx(w, w.heroX, dodged ? 'dodge' : blocked ? 'block' : `−${damage}`, dodged ? 'dodge' : blocked ? 'block' : 'hit');
          if ((e.species === 'boss' && !second) || e.species === 'moth') {
            w.followerHp.forEach((hp, i) => {
              if (hp <= 0) return;
              if (!e.heavy && (e.attacks + i) % 3 === 0) { w.followerPose[i] = 'dodge'; w.followerUntil[i] = w.time + .45; fx(w, w.followerX[i], 'dodge', 'dodge', -i - 1); return; }
              const covered = !blocked && w.rules === 2 && e.heavy && w.followerPose[i] === 'block';
              const splash = blocked ? 2 : Math.round((e.species === 'boss' ? 12 + w.bossPhase * 6 : 8) * (covered ? SQUAD.coverSplash : 1));
              w.followerHp[i] = Math.max(0, hp - splash);
              w.followerPose[i] = w.followerHp[i] <= 0 ? 'death' : blocked || covered ? 'block' : 'hit';
              w.followerUntil[i] = w.time + .4;
              fx(w, w.followerX[i], `−${splash}`, blocked || covered ? 'block' : 'hit', -i - 1);
            });
          }
          if (e.species === 'boss') { fx(w, w.heroX + 45, '', 'shock', w.bossPhase); w.shake = Math.max(w.shake, e.heavy ? 1 : .55); }
          else if (!dodged && !blocked) w.shake = Math.max(w.shake, .22);
        }
      }
    }
    if (nearest && nearest.worldX - w.heroX <= (nearest.species === 'boss' ? 185 : 145) && w.time >= w.heroReady && w.time >= w.poseUntil) {
      w.target = nearest.id; w.combo = (w.combo + 1) % 3; w.heroReady = w.time + .95; w.heroImpact = w.time + .3; w.heroActionAt = w.time; w.pose = 'attack'; w.poseUntil = w.time + .7;
      if (w.phase === 'APPROACH') phase(w, 'FIGHT');
    }
    if (w.heroImpact && w.time >= w.heroImpact) {
      w.heroImpact = 0; const e = w.enemies.find(e => e.id === w.target);
      if (e && e.hp > 0 && e.worldX - w.heroX <= (e.species === 'boss' ? 195 : 158)) { if (e.species === 'boss') w.bossStrikes++; hurt(w, e, heroStrikeDamage(w));
        if (e.species === 'shardling' && canReact(w, e) && e.hp <= e.maxHp * .5 && !e.impact) {
          e.reacted = true; e.hopUntil = w.time + REACTION.hop; e.pose = 'dodge'; e.poseUntil = e.hopUntil; e.ready = Math.max(e.ready, w.time + REACTION.hopRest);
        }
        if (e.elite && e.species === 'moth' && e.hp > 0 && !isBraced(w, e)) {
          e.struck = (e.struck ?? 0) + 1;
          if (e.struck >= ELITE.flurry && w.time >= (e.braceReady ?? 0)) { e.struck = 0; e.braceUntil = w.time + ELITE.brace; e.braceReady = w.time + ELITE.braceCooldown; }
        }
        fx(w, e.worldX - 25, '', 'slash', e.lane); }
    }
    const danger = w.rules === 2 && alive.some(e => e.hp > 0 && e.heavy && !e.echoed && e.impact > w.time && (e.species === 'boss' || e.species === 'moth'));
    for (let i = 0; i < 2; i++) {
      if (w.followerHp[i] <= 0) { w.followerPose[i] = 'death'; continue; }
      if (w.followerImpact[i] && w.time >= w.followerImpact[i]) {
        w.followerImpact[i] = 0;
        const target = w.enemies.find(e => e.id === w.followerTarget[i]);
        if (target && target.hp > 0) { hurt(w, target, Math.round((i ? 12 : 15) * might(w))); if (!i) fx(w, target.worldX - 25, '', 'slash', target.lane); }
      }
      if (['hit', 'dodge', 'block'].includes(w.followerPose[i]) && w.followerUntil[i] > w.time) continue;
      if (danger && !w.followerImpact[i] && w.time >= w.followerUntil[i]) { w.followerPose[i] = 'block'; w.followerUntil[i] = w.time + .1; continue; }
      if (nearest && nearest.worldX - w.heroX < 210 && w.time >= w.followerReady[i]) {
        w.followerPose[i] = 'attack'; w.followerUntil[i] = w.time + .75; w.followerReady[i] = w.time + 1.6 + i * .2;
        w.followerTarget[i] = nearest.id; w.followerImpact[i] = w.time + (i ? .52 : .34);
      } else if (w.time >= w.followerUntil[i]) w.followerPose[i] = w.followerV[i] > 9 ? 'run' : 'idle';
    }
    if (w.auto) {
      // Reserve energy for readable boss counterplay; basic attacks remain automatic.
      const channel = alive.find(e => e.move === 'channel' && e.impact > w.time);
      if (channel && !w.cleaveImpact && channel.impact - w.time > .35) skill(w, 'cleave');
      if (alive.some(e => (e.species === 'boss' || e.elite) && e.heavy && !(e.move === 'channel' && w.cleaveImpact) && e.impact > w.time && e.impact - w.time < .6) && w.shieldUntil <= w.time && w.dodgeUntil <= w.time) {
        const [first, second]: Skill[] = alive.some(e => e.move === 'breaker' && e.impact > w.time) ? ['dodge', 'ward'] : ['ward', 'dodge'];
        if (!skill(w, first)) skill(w, second);
      }
      if (w.hp <= w.maxHp - BALANCE.healing * vigor(w)) skill(w, 'heal');
      if ((alive.length >= 2 || alive.some(e => isBraced(w, e))) && w.energy >= SKILLS.cleave.cost + SKILLS.ward.cost) skill(w, 'cleave');
    }
    if (!w.hp) { w.pose = 'death'; w.followerHp = [0, 0]; w.followerPose = ['death', 'death']; w.heroImpact = 0; phase(w, 'DEFEAT'); return; }
    if (!w.enemies.some(e => e.hp > 0)) phase(w, 'CLEAR');
  }
  if (w.phase === 'CLEAR') {
    // A short breath after the fight, then the road continues from this exact spot.
    go(w.heroX);
    if (w.time - w.phaseAt > 1.1) {
      w.enemies = []; w.wave++;
      if (w.rules === 2 && w.bossSpawned) { w.unlockedFloor = Math.max(w.unlockedFloor, Math.min(100, w.floor + 1)); w.pose = 'idle'; phase(w, 'VICTORY'); }
      else if (w.rules === 2 && w.wave < 3) spawn(w);
      else if (w.rules === 2 && w.stars.length === 4) { w.bossSpawned = true; spawn(w, true); }
      else if (w.rules === 2) { w.portalX = w.heroX + TRAVEL.portalLeg; w.stopX = w.portalX - 128; phase(w, 'RUN_RIGHT'); }
      else if (w.room === 2 && w.bossSpawned) { w.pose = 'idle'; phase(w, 'VICTORY'); }
      else if (w.room === 2) { w.bossSpawned = true; spawn(w, true); }
      else if (w.wave < 2) spawn(w);
      else { w.portalX = w.heroX + TRAVEL.portalLeg; w.stopX = w.portalX - 128; phase(w, 'RUN_RIGHT'); }
    }
  }
  if (w.phase === 'PORTAL_CHOICE') { w.heroV = 0; w.pose = 'idle'; w.followerPose = w.followerHp.map(hp => hp > 0 ? 'idle' : 'death'); }
  if (w.phase === 'PORTAL_ENTER') {
    const target = w.portalX + portalOffset(w, w.selected ?? 0);
    go(target, 150);
    if (w.heroX >= target - .05 && age > 1.2) phase(w, 'NEXT_ROOM');
  }
  if (w.phase === 'NEXT_ROOM' && age > .65) {
    // The arch opens on a new stretch of the same world: coordinates keep growing, nothing is rewound.
    w.biome = portalsFor(w)[w.selected ?? 0].biome;
    if (w.rules === 2) { w.stars.push((w.selected ?? 0) + 1); w.room = w.stars.length - 1; if (w.stars.length === 1) w.route = [w.biome]; else w.route.push(w.biome); } else { w.route.push(w.biome); w.room++; } w.wave = 0; w.runeCollected = false;
    w.roomX = Math.ceil((w.portalX + 900) / 100) * 100; w.heroX = w.roomX + 175; w.heroV = 0;
    w.followerX = w.followerHp.map((hp, i) => hp > 0 ? w.heroX - TRAVEL.followerGap[i] : -100000); w.followerV = [0, 0];
    w.cameraX = w.roomX; w.selected = null; w.enemies = []; phase(w, 'ENTER');
  }
  // Companions keep their own pace a few steps behind and never stand inside the hero.
  for (let i = 0; i < 2; i++) {
    if (w.followerHp[i] <= 0) { w.followerV[i] = 0; continue; }
    const goal = w.heroX - (FIGHTING.includes(w.phase) ? SQUAD.fightGap : TRAVEL.followerGap)[i], gap = goal - w.followerX[i];
    // After a fight they wait for the hero to walk on instead of backing away.
    const move = Math.max(0, Math.min((w.heroV + 70) * dt, gap * (1 - Math.exp(-6 * dt))));
    w.followerX[i] += move; w.followerV[i] = Math.abs(move) / Math.max(dt, 1e-6); w.followerStride[i] += Math.abs(move);
    if (!['APPROACH', 'FIGHT', 'BOSS'].includes(w.phase) && w.time >= w.followerUntil[i]) w.followerPose[i] = w.followerV[i] > 9 ? 'run' : 'idle';
  }
  // Exact exponential smoothing: frame-rate independent and never overshoots the hero.
  const lead = w.enemies.reduce<Enemy | undefined>((a, b) => b.hp > 0 && (!a || b.worldX < a.worldX) ? b : a, undefined);
  let desired = w.heroX - TRAVEL.follow;
  if (['APPROACH', 'FIGHT', 'BOSS', 'WAVE_SPAWN'].includes(w.phase) && lead) desired = Math.min(w.heroX - 150, Math.max(w.heroX - TRAVEL.follow, (w.heroX + lead.worldX) / 2 - 232));
  if (w.phase === 'RUN_RIGHT' && !lead && w.portalX > w.roomX) desired = Math.min(desired, w.portalX - (w.rules === 2 ? 190 : TRAVEL.portalScreenX));
  if (['PORTAL_CHOICE', 'PORTAL_ENTER', 'NEXT_ROOM'].includes(w.phase)) desired = w.portalX - (w.rules === 2 ? 190 : TRAVEL.portalScreenX);
  desired = Math.max(w.roomX, desired);
  w.cameraX += (desired - w.cameraX) * (1 - Math.exp(-4 * dt));
  if (Math.abs(desired - w.cameraX) < .02) w.cameraX = desired;
}
