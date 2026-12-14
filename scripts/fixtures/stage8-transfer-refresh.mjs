// Private PG17 coordinator. The owner is trusted, the selected index is not.
// Only a confirmed revision conflict invalidates the selection here. Unknown
// outcomes must keep the original operation for receipt lookup.
import { transfer, validateTransfer } from './belt-transfer.mjs';
import { stockView, stockReader } from './stage8-daily-recovery.mjs';

export async function transferOrRefresh(db, owner, command) {
  const submitted={...command};
  try {
    return {status:'confirmed',receipt:await transfer(db,owner,submitted)};
  } catch (error) {
    if (error.message !== 'transfer_revision') throw error;
  }

  const result=await recoverTransfer(db,owner,{owner,command:submitted});
  if (result.status!=='reselect') throw Error('transfer_refresh_unverified');
  return result;
}

// Read only. The session supplies owner independently of the saved intent.
// A receipt confirms what happened at its own revision. Only current stock
// may be displayed. Missing receipts at the original revision do not prove
// failure (the transaction could still be in flight). Never send from here.
export async function recoverTransfer(db,owner,pending) {
  if (!pending || pending.owner!==owner) throw Error('transfer_wrong_owner');
  validateTransfer(pending.command);
  const {operation,...request}=pending.command;
  const {rows}=await db.query(`
    SELECT s.owner,s.revision::text AS revision,s.bag,s.belt,
           r.result AS receipt, r.request=$3::jsonb AS matches
    FROM stock_lab.stock s JOIN public.players p ON p.id=s.owner
    LEFT JOIN stock_lab.receipts r ON r.owner=s.owner AND r.operation=$2
    WHERE s.owner=$1 AND s.revision>=$4 AND p.banned IS NOT TRUE
      AND current_database()='territory_stage8_ci'
      AND current_setting('territory.transfer_lab',true)='synthetic'
      AND stock_lab.reconcile(s.owner,p.game_state)='matched'`,
    [owner,operation,JSON.stringify(request),request.revision]);
  if (rows.length!==1) throw Error('transfer_refresh_unverified');
  const {receipt,matches,...stock}=rows[0];
  if (receipt!==null) {
    if (!matches) throw Error('transfer_operation_reused');
    return {status:'confirmed',receipt,stock};
  }
  if (stock.revision===String(request.revision)) return {status:'pending'};
  return {status:'reselect',stock};
}

// One reader per synthetic transfer screen. current() supplies a fresh local
// session object on each login, the authenticated owner, last confirmed stock
// revision and the pending intent. Never persist the session with the intent.
// A discarded response must not clear the intent or trigger another debit.
export function transferReader(current) {
  return stockReader(current,({owner,pending})=>{
    if (pending?.owner!==owner) return null;
    validateTransfer(pending.command);
    const command={...pending.command};
    return {
      matches:now=>now.pending?.owner===owner &&
        Object.keys(command).every(key=>now.pending.command?.[key]===command[key]),
      read:db=>recoverTransfer(db,owner,{owner,command}),
      view(reply,revision) {
        // Even a delayed "pending" cannot displace a newer confirmation.
        if (reply.status==='pending') return BigInt(revision)<=BigInt(command.revision) ? reply : null;
        return stockView({owner,revision},reply.stock) ? reply : null;
      },
    };
  });
}
