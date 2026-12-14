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

// One reader per screen. Each login must supply a fresh session object,
// even when returning to the same owner. A null result authorizes no write.
export function stockReader(current,prepare) {
  let latest;
  return async function read(db) {
    const request={};
    latest=request;
    const context=current();
    const {session,owner,revision}=context ?? {};
    if (!session || typeof session!=='object' || !owner || !validStockRevision(revision)) return null;
    const plan=prepare(context);
    if (!plan) return null;
    function active() {
      const now=current();
      if (latest!==request || now?.session!==session || now.owner!==owner ||
          !validStockRevision(now.revision) || !plan.matches(now)) return null;
      return now;
    }
    let reply;
    try { reply=await plan.read(db); }
    catch (error) {
      if (!active()) return null;
      throw error;
    }
    const now=active();
    if (!now) return null;
    const floor=BigInt(revision)>BigInt(now.revision) ? revision : now.revision;
    return plan.view(reply,floor);
  };
}

export function dailyReader(current) {
  return stockReader(current,({owner,day})=>{
    if (typeof day!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
    return {
      matches:now=>now.day===day,
      read:db=>recoverDaily(db,owner,day),
      view:(reply,revision)=>dailyView({owner,day,revision},reply),
    };
  });
}
