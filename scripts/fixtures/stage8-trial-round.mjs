// #466. Trusted PG17 lab coordinator, one dedicated connection per call.
// Synthetic floor without followers, runes or chest opening. The
// client chooses zones only. Never accept a submitted combat state or RNG.
import { isDeepStrictEqual } from 'node:util';
import { ZONES } from '../../src/game/arenaApi.ts';
import { generateTrial, PVE_STONE_COST } from '../../src/game/engine.ts';
import { buildTrialGauntlet, resolveWaveEnd } from '../../src/game/trialGauntlet.ts';
import { applyPotion, enemySide, playRound } from '../../src/game/pve.ts';

function initialHero() {
  return {name:'fixture',hp:100,maxHp:100,attack:20,defense:5,critChance:5,critDamage:50};
}

// A drink is a separate action between strikes. A later round includes
// these effects in its own hero, so only this interval may be folded in.
async function afterDrinks(db,owner,fight,revision,hero) {
  const {rows}=await db.query(`SELECT u.hero_after,f.opening->u.slot AS item
    FROM attempt_lab.uses u JOIN attempt_lab.fights f ON f.id=u.fight AND f.player=u.player
    WHERE u.player=$1 AND u.fight=$2 AND u.strike_revision=$3 ORDER BY u.revision`,[owner,fight,revision]);
  if (rows.length) {
    const {rowCount}=await db.query(`SELECT FROM public.players WHERE id=$1
      AND stock_lab.reconcile(id,game_state)='matched'`,[owner]);
    if (!rowCount) throw Error('dose_unverified');
  }
  for (const row of rows) {
    const applied=applyPotion(hero,row.item);
    if (!applied.ok || !isDeepStrictEqual(applied.hero,row.hero_after)) throw Error('dose_unverified');
    hero=applied.hero;
  }
  return hero;
}

// One snapshot for the registered attempt, current combat interval and
// verified stock. No operation id, HP or encounter is taken from the client.
async function currentTrial(db,owner,includeDefeat=false) {
  const {rows:[state]}=await db.query(`SELECT f.id AS fight,t.floor_no,t.revision,t.remaining,
      b.revision::text AS stock_revision,b.belt,s.outcome
    FROM attempt_lab.trial_state t JOIN public.players p ON p.id=t.player
    JOIN stock_lab.stock b ON b.owner=p.id
    JOIN attempt_lab.fights f ON f.player=t.player AND NOT f.abandoned
      AND f.encounter='trial_'||t.floor_no
    LEFT JOIN attempt_lab.strikes s ON s.player=t.player AND s.fight=f.id AND s.revision=t.revision
    WHERE t.player=$1 AND t.won_by IS NULL AND p.banned IS NOT TRUE
      AND current_database()='territory_stage8_ci' AND current_setting('territory.trial_lab',true)='synthetic'
      AND p.game_state->'trialLevel'=to_jsonb(t.floor_no)
      AND p.game_state->'battleStones'=to_jsonb(t.remaining)
      AND stock_lab.reconcile(t.player,p.game_state)='matched'
      AND (s.outcome IS NOT NULL OR (s.operation IS NULL AND t.revision=f.opening_revision))
      -- Only reads may see a closed loss. A successor can start and even
      -- abandon without a strike, leaving the same latest paid revision.
      AND (NOT f.finished OR ($2::boolean AND s.outcome->>'decision'='defeated'
        AND NOT EXISTS (SELECT FROM attempt_lab.fights newer WHERE newer.player=t.player
          AND (NOT newer.finished OR newer.opening_revision>=t.revision))))`,[owner,includeDefeat]);
  if (!state) return null;
  const {fight,revision,outcome}=state;
  const hero=await afterDrinks(db,owner,fight,revision,outcome?.hero ?? initialHero());
  return {...state,hero};
}

function nextOpponent(floor,last) {
  const wave=last ? last.wave+Number(last.decision==='advance') : 1;
  const waves=buildTrialGauntlet(generateTrial(floor),initialHero());
  const enemy=last?.decision==='continue' ? last.enemy : enemySide(waves[wave-1]);
  return {wave,enemy,hasNext:wave<waves.length};
}

// A terminal attempt must not be presented as a new wave. A missing
// snapshot never authorizes a new start, refund or automatic command retry.
export async function resumeTrial(db,owner) {
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const state=await currentTrial(db,owner,true);
    let view=null;
    if (state) {
      const {outcome,...current}=state;
      const terminal=outcome && !['advance','continue'].includes(outcome.decision);
      const {wave,enemy}=terminal ? outcome : nextOpponent(current.floor_no,outcome);
      const status=terminal ? outcome.decision : current.remaining ? 'ready' : 'out_of_stones';
      view={owner,...current,wave,enemy,status};
    }
    await db.query('COMMIT');
    return view;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

// Called only under the attempt coordinator's player lock, before debit.
export async function trialDrink(db,owner,session,revision,item) {
  if (!Number.isSafeInteger(revision) || revision<0) throw Error('dose_revision');
  const state=await currentTrial(db,owner);
  if (!state || state.fight!==session.id) throw Error('dose_unverified');
  if (state.revision!==revision) throw Error('dose_revision');
  if (!state.remaining || (state.outcome && !['advance','continue'].includes(state.outcome.decision)))
    throw Error('dose_terminal');
  const applied=applyPotion(state.hero,item);
  if (!applied.ok) throw Error('dose_ineffective');
  return applied.hero;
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
      const {wave,enemy,hasNext}=nextOpponent(floor_no,last);
      const hero=await afterDrinks(db,owner,fight,revision,last?.hero ?? initialHero());
      if (hero.hp<=0 || enemy.hp<=0) throw Error('round_terminal');
      const round=playRound(hero,enemy,choice.attack,choice.blocks,0,'');
      // Preserve the defeated enemy in the receipt. The next paid command
      // consumes the transition once, carrying the same hero HP forward.
      const decision=resolveWaveEnd(round,hasNext,remaining<PVE_STONE_COST);
      const result={...round,wave,decision};
      const saved=await one(`UPDATE attempt_lab.strikes SET choice=$3,outcome=$4
        WHERE player=$1 AND operation=$2 AND outcome IS NULL RETURNING outcome`,
        [owner,operation,choice,result]);
      if (!saved) throw Error('round_write_failed');
      outcome=saved.outcome;
      // The immutable strike is also the loss receipt. Finish before
      // releasing the player lock. Replays never close a successor.
      if (outcome.decision==='defeated') {
        const closed=await one(`UPDATE attempt_lab.fights SET finished=true
          WHERE player=$1 AND id=$2 AND NOT finished AND NOT abandoned
            AND opening_revision IS NOT NULL RETURNING id`,[owner,fight]);
        if (!closed) throw Error('defeat_close_failed');
      }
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
