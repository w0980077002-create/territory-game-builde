// #466. Trusted PG17 lab coordinator, one dedicated connection per call.
// Synthetic floor without followers, runes, potions or chest opening. The
// client chooses zones only. Never accept a submitted combat state or RNG.
import { isDeepStrictEqual } from 'node:util';
import { ZONES } from '../../src/game/arenaApi.ts';
import { generateTrial, PVE_STONE_COST } from '../../src/game/engine.ts';
import { buildTrialGauntlet, resolveWaveEnd } from '../../src/game/trialGauntlet.ts';
import { enemySide, playRound } from '../../src/game/pve.ts';

function opening(floor) {
  const hero={name:'fixture',hp:100,maxHp:100,attack:20,defense:5,critChance:5,critDamage:50};
  return {hero,waves:buildTrialGauntlet(generateTrial(floor),hero)};
}

export async function trialRound(db,owner,command) {
  const {fight,operation,revision,attack,blocks}=command;
  const valid=zone=>ZONES.some(z=>z.id===zone);
  if (Object.keys(command).sort().join(',')!=='attack,blocks,fight,operation,revision' ||
      !Number.isSafeInteger(revision) || revision<0 || !valid(attack) ||
      !Array.isArray(blocks) || blocks.length!==2 || !valid(blocks[0]) ||
      !valid(blocks[1]) || blocks[0]===blocks[1]) throw Error('round_invalid');
  const choice={attack,blocks:[...blocks]};
  const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
  await db.query('BEGIN');
  try {
    // Lock before distinguishing a retry from a new payment. A second
    // device sees either a fully committed result or no debit at all.
    const player=await one(`SELECT id FROM public.players WHERE id=$1 AND banned IS NOT TRUE
      AND current_database()='territory_stage8_ci'
      AND current_setting('territory.trial_lab',true)='synthetic' FOR UPDATE`,[owner]);
    if (!player) throw Error('round_unavailable');
    const prior=await one('SELECT choice,outcome FROM attempt_lab.strikes WHERE player=$1 AND operation=$2',
      [owner,operation]);
    const {receipt}=await one('SELECT attempt_lab.strike($1,$2,$3,$4) receipt',
      [owner,fight,operation,revision]);
    let outcome;
    if (prior) {
      // A #590 debit without an outcome must never fund a fresh roll.
      if (!prior.outcome) throw Error('round_missing');
      if (!isDeepStrictEqual(prior.choice,choice)) throw Error('round_choice_changed');
      outcome=prior.outcome;
    } else {
      const previous=await one(`SELECT outcome FROM attempt_lab.strikes
        WHERE player=$1 AND fight=$2 AND revision<=$3 ORDER BY revision DESC LIMIT 1`,
        [owner,fight,revision]);
      if (previous && !previous.outcome) throw Error('round_missing');
      const {floor_no,remaining}=await one('SELECT floor_no,remaining FROM attempt_lab.trial_state WHERE player=$1',[owner]);
      const last=previous?.outcome;
      if (last && !['advance','continue'].includes(last.decision)) throw Error('round_terminal');
      const initial=opening(floor_no);
      const wave=last ? last.wave + Number(last.decision==='advance') : 1;
      const hero=last?.hero ?? initial.hero;
      const enemy=last?.decision==='continue' ? last.enemy : enemySide(initial.waves[wave-1]);
      if (hero.hp<=0 || enemy.hp<=0) throw Error('round_terminal');
      const round=playRound(hero,enemy,choice.attack,choice.blocks,0,'');
      // Preserve the defeated enemy in the receipt. The next paid command
      // consumes the transition once, carrying the same hero HP forward.
      const decision=resolveWaveEnd(round,wave<initial.waves.length,remaining<PVE_STONE_COST);
      const result={...round,wave,decision};
      const saved=await one(`UPDATE attempt_lab.strikes SET choice=$3,outcome=$4
        WHERE player=$1 AND operation=$2 AND outcome IS NULL RETURNING outcome`,
        [owner,operation,choice,result]);
      if (!saved) throw Error('round_write_failed');
      outcome=saved.outcome;
    }
    // A second connection must never see a paid win that can still be
    // abandoned. Reuse the winning strike id, including on lost replies.
    if (outcome.decision==='won')
      await db.query('SELECT attempt_lab.reserve_win($1,$2)',[owner,operation]);
    await db.query('COMMIT');
    return {receipt,outcome};
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}
