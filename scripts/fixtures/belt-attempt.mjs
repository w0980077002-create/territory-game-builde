// #466. Test-only trusted coordinator. Each call owns a dedicated PG connection
// for the transaction. Both stock callbacks must use that same connection.
// The caller verifies the encounter and owner.
import { resumeTrial, trialDrink } from './stage8-trial-round.mjs';
import { isDeepStrictEqual } from 'node:util';
import { BELT_STACK, BELT_WIN_GOALS, canSpendSnapshottedBattleCharge, sameBeltKind } from '../../src/game/belt.ts';

export function attempts(db, owner, stock) {
  const one = async (sql,args) => (await db.query(sql,args)).rows[0];
  async function locked(action) {
    await db.query('BEGIN');
    try {
      const player = await one('SELECT arena_wins FROM public.players WHERE id=$1 AND banned IS NOT TRUE FOR UPDATE',[owner]);
      if (!player) throw Error('attempt_owner');
      const result = await action(player);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
  }
  // The caller already holds the player lock. Reads and receipt replays
  // never acquire this additional lock or reauthorize a mutation.
  async function lockTrialProof(error) {
    const {valid}=await one('SELECT attempt_lab.lock_trial_proof($1) AS valid',[owner]);
    if (!valid) throw Error(error);
  }
  const fight = id => one('SELECT * FROM attempt_lab.fights WHERE player=$1 AND id=$2',[owner,id]);
  // The fight id is the idempotency key for a terminal decision. Never
  // close "whatever is active" after an offline retry from an older tab.
  const close = (id,abandoned) => locked(async () => {
    const session=await fight(id);
    if (!session) throw Error('attempt_missing');
    if (session.finished && session.abandoned!==abandoned) throw Error('attempt_already_closed');
    if (!session.finished) await db.query(
      'UPDATE attempt_lab.fights SET finished=true, abandoned=$3 WHERE player=$1 AND id=$2',
      [owner,id,abandoned]);
    return {id:session.id,abandoned};
  });
  return {
    // Recovery after loss of the local id. The caller must explicitly
    // choose whether to resume this encounter or abandon this exact id.
    resumeTrial() { return resumeTrial(db,owner); },
    active() {
      return locked(async () => (await one(
        'SELECT id,encounter FROM attempt_lab.fights WHERE player=$1 AND NOT finished',[owner])) ?? null);
    },
    start(id, encounter) {
      return locked(async player => {
        const existing = await one(`SELECT f.* FROM attempt_lab.starts s JOIN attempt_lab.fights f
          ON f.id=s.fight AND f.player=s.player WHERE s.player=$1 AND s.operation=$2`,[owner,id]);
        if (existing) {
          if (existing.encounter !== encounter || existing.finished) throw Error('attempt_closed_or_changed');
          return existing;
        }
        const active = await one('SELECT * FROM attempt_lab.fights WHERE player=$1 AND NOT finished',[owner]);
        if (active && active.encounter !== encounter) throw Error('attempt_active');
        // Explicit abandon + start has no predecessor link. Pin the global
        // strike revision under the same owner lock as the belt snapshot.
        let openingRevision=null;
        if (!active && encounter.startsWith('trial_')) {
          await lockTrialProof('trial_unavailable');
          const trial=await one(`SELECT t.revision FROM attempt_lab.trial_state t
            JOIN public.players p ON p.id=t.player
            WHERE t.player=$1 AND 'trial_'||t.floor_no=$2 AND t.won_by IS NULL AND t.remaining>0
              AND stock_lab.reconcile(p.id,p.game_state)='matched'
              AND current_database()='territory_stage8_ci'
              AND current_setting('territory.trial_lab',true)='synthetic'`,[owner,encounter]);
          if (!trial) throw Error('trial_unavailable');
          openingRevision=trial.revision;
        }
        const session = active ?? await one(`INSERT INTO attempt_lab.fights(id,player,encounter,opening,wins,opening_revision)
          VALUES(gen_random_uuid(),$1,$2,$3,$4,$5) RETURNING *`,
          [owner,encounter,JSON.stringify(await stock.read(db,owner)),player.arena_wins,openingRevision]);
        await db.query('INSERT INTO attempt_lab.starts(player,operation,fight) VALUES($1,$2,$3)',[owner,id,session.id]);
        return session;
      });
    },
    // A reload names the exact attempt it replaces. Two devices can only
    // obtain the same successor. Reconnect via active() does not rewind.
    restartTrial(id, strikeRevision, stockRevision) {
      return locked(async () => {
        if (![strikeRevision,stockRevision].every(n=>Number.isSafeInteger(n) && n>=0))
          throw Error('restart_revision');
        const old=await one(`SELECT * FROM attempt_lab.fights WHERE player=$1 AND id=$2
          AND current_database()='territory_stage8_ci'
          AND current_setting('territory.trial_lab',true)='synthetic'`,[owner,id]);
        if (!old) throw Error('restart_missing');
        const prior=await one(`SELECT id,encounter,finished,opening_revision FROM attempt_lab.fights
          WHERE player=$1 AND restarted_from=$2`,[owner,id]);
        if (prior) {
          if (prior.finished || prior.opening_revision!==strikeRevision ||
              old.closing_revision!==String(stockRevision)) throw Error('restart_superseded');
          // No cached wave or balance: the successor may already have advanced.
          return {id:prior.id,encounter:prior.encounter};
        }
        if (old.finished) throw Error('restart_closed');
        await lockTrialProof('restart_unverified');
        const current=await one(`SELECT t.floor_no,t.revision,t.remaining,s.revision AS stock_revision
          FROM attempt_lab.trial_state t JOIN stock_lab.stock s ON s.owner=t.player
          JOIN public.players p ON p.id=t.player
          WHERE p.id=$1
            AND p.game_state->'battleStones'=to_jsonb(t.remaining)
            AND p.game_state->'trialLevel'=to_jsonb(t.floor_no)
            AND stock_lab.reconcile(p.id,p.game_state)='matched'`,[owner]);
        if (!current || old.encounter!=='trial_'+current.floor_no) throw Error('restart_unverified');
        if (current.revision!==strikeRevision || current.stock_revision!==String(stockRevision))
          throw Error('restart_revision');
        const last=await one(`SELECT outcome->>'decision' AS decision FROM attempt_lab.strikes
          WHERE player=$1 AND fight=$2 ORDER BY revision DESC LIMIT 1`,[owner,id]);
        if (!current.remaining || (last && !['advance','continue'].includes(last.decision)))
          throw Error('restart_terminal');
        await db.query('UPDATE attempt_lab.fights SET finished=true,abandoned=true WHERE player=$1 AND id=$2',
          [owner,id]);
        // Inherit the initial belt and the same usage budget across reloads.
        const next=await one(`INSERT INTO attempt_lab.fights
          (id,player,encounter,opening,wins,restarted_from,opening_revision,quota_root)
          SELECT gen_random_uuid(),player,encounter,opening,wins,id,$3,coalesce(quota_root,id)
          FROM attempt_lab.fights WHERE player=$1 AND id=$2 AND finished AND abandoned
          RETURNING id,encounter`,[owner,id,strikeRevision]);
        if (!next) throw Error('restart_failed');
        return next;
      });
    },
    finish(id) { return close(id,false); },
    abandon(id) { return close(id,true); },
    consume(id, operation, revision, slot, item, strikeRevision=null) {
      return locked(async () => {
        if (!Number.isSafeInteger(revision) || revision<0) throw Error('attempt_revision');
        const prior = await one(`SELECT fight,slot,item,revision::text,strike_revision,hero_after FROM attempt_lab.uses
          WHERE player=$1 AND operation=$2`,[owner,operation]);
        if (prior) {
          if (prior.fight !== id || prior.slot !== slot || prior.item !== item || prior.strike_revision!==strikeRevision || prior.revision !== String(revision))
            throw Error('attempt_operation_reused');
          // Only reread a receipt, even after finish. Never reapply a dose.
          const receipt = await stock.receipt(db,owner,operation);
          if (!receipt) throw Error('attempt_missing_receipt');
          return prior.hero_after ? {...receipt,hero:prior.hero_after} : receipt;
        }
        // An operation already settled outside this attempt must never be
        // imported as a fresh charge. The owner row serializes ledger writes.
        if (await stock.receipt(db,owner,operation)) throw Error('attempt_operation_reused');
        const session = await fight(id);
        if (!session || session.finished) throw Error('attempt_missing');
        if (!Number.isSafeInteger(slot) || slot<0 || slot>=BELT_WIN_GOALS.length ||
            session.wins<BELT_WIN_GOALS[slot]) throw Error('attempt_locked');
        const live = await stock.read(db,owner);
        const original = session.opening[slot];
        const effect = original?.effect;
        if (!original || typeof item !== 'string' || !item || original.id !== item ||
            !['potion','elixir'].includes(original.type) || original.arenaEffect ||
            !['hp','attack','defense','critChance'].includes(effect?.stat) ||
            !Number.isFinite(effect.value) || effect.value<=0 || effect.value>1000000)
          throw Error('attempt_item');
        // The slot count belongs to this opening belt. The five-dose
        // budget spans all attempts on the one registered trial floor.
        const trial=session.encounter.startsWith('trial_');
        const uses = (await db.query(`SELECT u.slot,f.opening->u.slot AS original,
            coalesce(f.quota_root,f.id)=$2 AS same_opening FROM attempt_lab.uses u
          JOIN attempt_lab.fights f ON f.id=u.fight AND f.player=u.player
          WHERE f.player=$1 AND (coalesce(f.quota_root,f.id)=$2 OR f.encounter=$3)`,
          [owner,session.quota_root??id,trial?session.encounter:null])).rows;
        const used = uses.filter(row => row.same_opening && row.slot===slot).length;
        if (!canSpendSnapshottedBattleCharge(session.opening,live,slot,used) ||
            !isDeepStrictEqual({...original,qty:original.qty-used},live[slot]))
          throw Error('attempt_changed');
        if (uses.filter(row => sameBeltKind(original,row.original)).length>=BELT_STACK)
          throw Error('attempt_limit');
        if (!trial && strikeRevision!==null) throw Error('dose_revision');
        if (trial) await lockTrialProof('dose_unverified');
        const hero=trial ? await trialDrink(db,owner,session,strikeRevision,original) : null;
        // A failed debit rolls back the reservation along with any stock writes.
        await db.query(`INSERT INTO attempt_lab.uses(player,operation,fight,slot,item,revision,strike_revision,hero_after)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[owner,operation,id,slot,item,revision,strikeRevision,hero]);
        const receipt=await stock.debit(db,owner,operation,revision,slot,item);
        return trial ? {...receipt,hero} : receipt;
      });
    },
  };
}
