// Isolated trusted coordinator. A verified owner and fight id are the only
// inputs. Each invocation owns its connection for the entire transaction.
import { isDeepStrictEqual } from 'node:util';
import { canBelt, sameBeltKind, refillVipBeltAfterBattle } from '../../src/game/belt.ts';

function checkTransfer(before,after) {
  const others=s=>s.inventory.filter(i=>!canBelt(i));
  if (!isDeepStrictEqual(others(before),others(after))) throw Error('vip_unrelated_item');
  const groups=[];
  for (const [state,sign] of [[before,1n],[after,-1n]]) {
    for (const item of [...state.inventory.filter(canBelt),...state.belt.filter(Boolean)]) {
      if (!canBelt(item) || !Number.isSafeInteger(item.qty) || item.qty<1) throw Error('vip_invalid_lot');
      let group=groups.find(g=>sameBeltKind(g.item,item));
      if (!group) groups.push(group={item,total:0n});
      group.total+=sign*BigInt(item.qty);
    }
  }
  if (groups.some(g=>g.total!==0n)) throw Error('vip_conservation');
}

export async function refill(db,owner,fight) {
  const one=async(sql,params)=>(await db.query(sql,params)).rows[0];
  await db.query('BEGIN');
  try {
    const player=await one(`SELECT game_state->'inventory' AS inventory FROM public.players
      WHERE id=$1 AND banned IS NOT TRUE AND current_database()='territory_stage8_ci'
        AND current_setting('territory.vip_lab',true)='synthetic' FOR UPDATE`,[owner]);
    if (!player) throw Error('vip_unavailable');
    const session=await one(`SELECT f.*,EXISTS(SELECT FROM attempt_lab.fights later
      WHERE later.player=f.player AND later.sequence_no>f.sequence_no) AS superseded
      FROM attempt_lab.fights f WHERE player=$1 AND id=$2`,[owner,fight]);
    if (!session?.finished || session.abandoned) throw Error('vip_not_completed');
    const settlement=await one('SELECT * FROM attempt_lab.settled WHERE fight=$1 FOR UPDATE',[fight]);
    if (!settlement) throw Error('vip_unsettled');
    // A lost ACK must remain readable even after a later fight or transfer.
    if (settlement.receipt) {
      await db.query('COMMIT');
      return settlement.receipt;
    }
    if (session.superseded) throw Error('vip_superseded');
    const stock=await one(`SELECT s.revision,s.belt,
        stock_lab.project(p.game_state->'inventory',false)=s.bag
        AND stock_lab.project(p.game_state->'belt',true)=s.belt
        AND p.game_state->'inventory'=$2::jsonb AS matches
      FROM stock_lab.stock s JOIN public.players p ON p.id=s.owner WHERE s.owner=$1 FOR UPDATE OF s`,
      [owner,JSON.stringify(player.inventory)]);
    if (!stock?.matches) throw Error('vip_stale_stock');
    if (settlement.award_id) {
      // Only the exact award committed by this settlement may bridge the
      // closing revision. A different operation advancing it by one cannot.
      const proof=await one(`SELECT 1 FROM attempt_lab.awards a
        JOIN stock_lab.receipts r ON r.owner=a.player AND r.operation=a.id
        WHERE a.id=$1 AND a.fight=$2 AND a.player=$3 AND a.vip_tier=$4
          AND r.request=jsonb_build_object('action','award','fight',a.fight,'from',$5::bigint,'lot',a.lot)
          AND r.result=jsonb_build_object('operation',a.id,'revision',$5::bigint+1)
          AND $6::bigint=$5::bigint+1`,
        [settlement.award_id,fight,owner,settlement.vip_tier,session.closing_revision,stock.revision]);
      if (!proof) throw Error('vip_stale_stock');
    } else if (stock.revision!==session.closing_revision) throw Error('vip_stale_stock');
    if (!(await one('SELECT belt=$2::jsonb AS exact FROM stock_lab.stock WHERE owner=$1',
      [owner,JSON.stringify(stock.belt)])).exact) throw Error('vip_stale_stock');
    const before={belt:stock.belt,inventory:player.inventory,player:{}};
    const after=refillVipBeltAfterBattle(before,session.opening,session.wins,settlement.vip_tier);
    const changed=before!==after;
    let revision=stock.revision, proof;
    if (changed) {
      checkTransfer(before,after);
      const params=[owner,JSON.stringify(after.belt),JSON.stringify(after.inventory)];
      ({revision,proof}=await one('SELECT * FROM stock_lab.move($1,$4,$5,$6,$2,$3)',
        [...params,settlement.settlement_id,stock.revision,{action:'vip',fight:session.id}]));
      const saved=await one(`UPDATE public.players SET
        game_state=jsonb_set(jsonb_set(game_state,'{belt}',$2::jsonb),'{inventory}',$3::jsonb),
        updated_at=greatest(clock_timestamp(),updated_at+interval '1 millisecond')
        WHERE id=$1 RETURNING id`,params);
      if (!saved) throw Error('vip_write_failed');
    }
    const result={fight:session.id,settlement:settlement.settlement_id,changed,revision,...(changed?{proof}:{})};
    const saved=await one(`UPDATE attempt_lab.settled SET receipt=$2
      WHERE fight=$1 AND receipt IS NULL RETURNING receipt`,[fight,result]);
    if (!saved) throw Error('vip_receipt_failed');
    await db.query('COMMIT');
    return saved.receipt;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}
