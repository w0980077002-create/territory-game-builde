// #125/#466. Private PG17 lab adapter. One dedicated connection per call.
// Owner comes from a trusted caller. The command selects a row of the
// canonical bag at this revision, or a belt slot. No client quantity/effect.
import { isDeepStrictEqual } from 'node:util';
import { BELT_STACK, canBelt, putInBelt, sameBeltKind, takeFromBelt } from '../../src/game/belt.ts';

function totals({inventory,belt}) {
  const groups = [];
  for (const item of [...inventory.filter(canBelt), ...belt.filter(i => i !== null)]) {
    if (!canBelt(item) || !Number.isSafeInteger(item.qty) || item.qty < 1 ||
        typeof item.id !== 'string' || !item.id) throw Error('transfer_bad_stock');
    const group = groups.find(g => sameBeltKind(g, item));
    if (group) group.qty += BigInt(item.qty);
    else groups.push({...item,qty:BigInt(item.qty)});
  }
  if (belt.some(item => item && item.qty > BELT_STACK)) throw Error('transfer_bad_stock');
  return groups;
}

export function validateTransfer(command) {
  if (!command || Object.keys(command).sort().join(',') !== 'action,index,operation,revision')
    throw Error('transfer_invalid');
  const {action,index,operation,revision} = command;
  if (!['equip','return'].includes(action) || !Number.isSafeInteger(index) || index<0 ||
      !Number.isSafeInteger(revision) || revision<0 || revision>=Number.MAX_SAFE_INTEGER ||
      typeof operation !== 'string' || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operation))
    throw Error('transfer_invalid');
}

export async function transfer(db, owner, command) {
  validateTransfer(command);
  const {action,index,operation,revision} = command;
  const one = async (sql,args) => (await db.query(sql,args)).rows[0];
  const request = {action,index,revision};
  await db.query('BEGIN');
  try {
    const player = await one(`SELECT arena_wins,game_state->'inventory' AS inventory
      FROM public.players WHERE id=$1 AND banned IS NOT TRUE AND current_database()='territory_stage8_ci'
      AND current_setting('territory.transfer_lab',true)='synthetic' FOR UPDATE`,[owner]);
    if (!player) throw Error('transfer_unavailable');
    const prior = await one('SELECT request,result FROM stock_lab.receipts WHERE owner=$1 AND operation=$2',[owner,operation]);
    if (prior) {
      if (!isDeepStrictEqual(prior.request,request)) throw Error('transfer_operation_reused');
      await db.query('COMMIT');
      return prior.result;
    }
    if (await one('SELECT 1 FROM attempt_lab.fights WHERE player=$1 AND NOT finished',[owner]))
      throw Error('transfer_active');
    const stock = await one(`SELECT s.bag,s.belt,s.revision,
        s.bag=stock_lab.project(p.game_state->'inventory',false)
        AND s.belt=stock_lab.project(p.game_state->'belt',true)
        AND p.game_state->'inventory'=$2::jsonb AS matches
      FROM stock_lab.stock s JOIN public.players p ON p.id=s.owner WHERE s.owner=$1 FOR UPDATE OF s`,
      [owner,JSON.stringify(player.inventory)]);
    if (!stock || !stock.matches) throw Error('transfer_unverified');
    // JSONB numbers may have more precision than JavaScript. Refuse a
    // transfer if converting either container would change the mirror.
    if (!(await one('SELECT belt=$2::jsonb AS exact FROM stock_lab.stock WHERE owner=$1',
      [owner,JSON.stringify(stock.belt)])).exact) throw Error('transfer_unverified');
    if (stock.revision !== String(revision)) throw Error('transfer_revision');
    const current = {inventory:player.inventory,belt:stock.belt};
    const before = totals(current);
    let next;
    if (action==='equip') {
      const item=stock.bag[index];
      if (!item) throw Error('transfer_index');
      next=putInBelt(current,item.id,{arenaWins:player.arena_wins},item);
    } else {
      if (!stock.belt[index]) throw Error('transfer_index');
      next=takeFromBelt(current,index);
    }
    if (!next || next===current) throw Error('transfer_no_room');
    const after=totals(next);
    if (before.length!==after.length || before.some(g=>!after.some(h=>sameBeltKind(g,h) && g.qty===h.qty))
        || !isDeepStrictEqual(current.inventory.filter(i=>!canBelt(i)),next.inventory.filter(i=>!canBelt(i))))
      throw Error('transfer_conservation');
    const args=[owner,JSON.stringify(next.belt),JSON.stringify(next.inventory)];
    const {proof}=await one('SELECT * FROM stock_lab.move($1,$4,$5,$6,$2,$3)',
      [...args,operation,revision,request]);
    const saved=await one(`UPDATE public.players SET
      game_state=jsonb_set(jsonb_set(game_state,'{belt}',$2::jsonb),'{inventory}',$3::jsonb),
      updated_at=greatest(clock_timestamp(),updated_at+interval '1 millisecond') WHERE id=$1 RETURNING id`,args);
    if (!saved) throw Error('transfer_write_failed');
    const result={operation,revision:revision+1,action,index,proof};
    await db.query('INSERT INTO stock_lab.receipts(owner,operation,request,result) VALUES($1,$2,$3,$4)',
      [owner,operation,request,result]);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}
