// #466. Test-only trusted coordinator. Each call owns a dedicated PG connection
// for the transaction. Both stock callbacks must use that same connection.
// The caller verifies the encounter and owner. Combat and HP remain local.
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
        const session = active ?? await one(`INSERT INTO attempt_lab.fights(id,player,encounter,opening,wins)
          VALUES(gen_random_uuid(),$1,$2,$3,$4) RETURNING *`,
          [owner,encounter,JSON.stringify(await stock.read(db,owner)),player.arena_wins]);
        await db.query('INSERT INTO attempt_lab.starts(player,operation,fight) VALUES($1,$2,$3)',[owner,id,session.id]);
        return session;
      });
    },
    finish(id) { return close(id,false); },
    abandon(id) { return close(id,true); },
    consume(id, operation, revision, slot, item) {
      return locked(async () => {
        if (!Number.isSafeInteger(revision) || revision<0) throw Error('attempt_revision');
        const prior = await one(`SELECT fight,slot,item,revision::text FROM attempt_lab.uses
          WHERE player=$1 AND operation=$2`,[owner,operation]);
        if (prior) {
          if (prior.fight !== id || prior.slot !== slot || prior.item !== item || prior.revision !== String(revision))
            throw Error('attempt_operation_reused');
          // Only reread a receipt, even after finish. Never reapply a dose.
          const receipt = await stock.receipt(db,owner,operation);
          if (!receipt) throw Error('attempt_missing_receipt');
          return receipt;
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
        const uses = (await db.query('SELECT slot FROM attempt_lab.uses WHERE fight=$1',[id])).rows;
        const used = uses.filter(row => row.slot===slot).length;
        if (!canSpendSnapshottedBattleCharge(session.opening,live,slot,used) ||
            !isDeepStrictEqual({...original,qty:original.qty-used},live[slot]))
          throw Error('attempt_changed');
        if (uses.filter(row => sameBeltKind(original,session.opening[row.slot])).length>=BELT_STACK)
          throw Error('attempt_limit');
        // A failed debit rolls back the reservation along with any stock writes.
        await db.query(`INSERT INTO attempt_lab.uses(player,operation,fight,slot,item,revision)
          VALUES($1,$2,$3,$4,$5,$6)`,[owner,operation,id,slot,item,revision]);
        return stock.debit(db,owner,operation,revision,slot,item);
      });
    },
  };
}
