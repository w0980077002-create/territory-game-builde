// Disposable PG17 only. A trusted coordinator supplies the owner. One
// statement pins proof, receipt and current stock to the same MVCC snapshot.
// A missing result must block local grants too (unknown, pending or corrupt).
export async function recoverDaily(db, owner, day) {
  const {rows}=await db.query(`
    SELECT s.owner, to_char(a.earned_on,'YYYY-MM-DD') AS day, a.ticket,
           s.revision::text AS revision, s.bag, s.belt
    FROM stock_lab.stock s
    JOIN public.players p ON p.id=s.owner AND p.banned IS NOT TRUE
    JOIN stock_lab.daily_awards a ON a.owner=s.owner
    WHERE s.owner=$1 AND a.earned_on=$2::date AND a.applied_revision IS NOT NULL
      AND current_database()='territory_stage8_ci'
      AND current_setting('territory.provenance_lab',true)='synthetic'
      AND stock_lab.reconcile(s.owner,p.game_state)='matched'`,[owner,day]);
  return rows.length===1?rows[0]:null;
}

// Read-only consumables view, never a replacement for the whole inventory.
// A reply can race a spend, an account switch or a new daily request.
// No invocation of claimDaily, even on timeout. No calendar/wallet writes.
export function dailyView({owner,day,revision}, reply) {
  if (!reply || reply.day!==day) return null;
  return stockView({owner,revision},reply);
}

export const validStockRevision = v=>typeof v==='string' && /^(0|[1-9][0-9]*)$/.test(v);

export function stockView({owner,revision}, reply) {
  if (!reply || reply.owner!==owner ||
      !Array.isArray(reply.bag) || !Array.isArray(reply.belt) || reply.belt.length!==7 ||
      ![revision,reply.revision].every(validStockRevision) ||
      BigInt(reply.revision)<BigInt(revision)) return null;
  return {owner,revision:reply.revision,bag:reply.bag,belt:reply.belt};
}
