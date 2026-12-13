// Private PG17 coordinator. The owner is trusted, the selected index is not.
// Only a confirmed revision conflict invalidates the selection here. Unknown
// outcomes must keep the original operation for receipt lookup.
import { transfer } from './belt-transfer.mjs';

export async function transferOrRefresh(db, owner, command) {
  const submitted={...command};
  try {
    return {status:'confirmed',receipt:await transfer(db,owner,submitted)};
  } catch (error) {
    if (error.message !== 'transfer_revision') throw error;
  }

  // transfer rolled back. Read both containers and verify their evidence
  // in a single new snapshot. No daily ticket or daily grant is involved.
  const {rows}=await db.query(`
    SELECT s.owner,s.revision::text AS revision,s.bag,s.belt
    FROM stock_lab.stock s JOIN public.players p ON p.id=s.owner
    WHERE s.owner=$1 AND s.revision>$2 AND p.banned IS NOT TRUE
      AND current_database()='territory_stage8_ci'
      AND current_setting('territory.transfer_lab',true)='synthetic'
      AND stock_lab.reconcile(s.owner,p.game_state)='matched'`,
    [owner,submitted.revision]);
  if (rows.length!==1) throw Error('transfer_refresh_unverified');
  return {status:'reselect',stock:rows[0]};
}
