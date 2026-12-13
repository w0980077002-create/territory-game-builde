import { validStockRevision } from './stage8-daily-recovery.mjs';

// One reader per synthetic screen. current() supplies the authenticated
// account, known fight (null on first load), and last confirmed revisions.
// Invalidate on teardown, account change or a new attempt, even A -> B -> A.
// A null result is never permission to retry a debit or start another fight.
export function trialReader(current) {
  let pending;
  return {
    invalidate() { pending=null; },
    async read(fetchSnapshot) {
      const request={};
      pending=request;
      const context=current();
      if (!context) return null;
      const before={...context};
      const {owner,fight}=before;
      let reply;
      try { reply=await fetchSnapshot(); }
      catch (error) {
        if (pending!==request || current()?.owner!==owner || current()?.fight!==fight) return null;
        throw error;
      }
      const now=current();
      if (pending!==request || !now || !reply || !owner || reply.owner!==owner || now.owner!==owner ||
          typeof reply.fight!=='string' || !reply.fight || (fight!==null && now.fight!==fight) ||
          (now.fight!==null && reply.fight!==now.fight) ||
          ![before.revision,now.revision,reply.revision].every(n=>Number.isSafeInteger(n) && n>=0) ||
          reply.revision<Math.max(before.revision,now.revision) ||
          ![before.stock_revision,now.stock_revision,reply.stock_revision].every(validStockRevision) ||
          BigInt(reply.stock_revision)<BigInt(before.stock_revision) ||
          BigInt(reply.stock_revision)<BigInt(now.stock_revision) ||
          !Array.isArray(reply.belt) || reply.belt.length!==7) return null;
      return reply;
    },
  };
}
