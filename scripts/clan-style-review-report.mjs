// Read-only support helper for a separately authorized, private, dedicated QA database.
// Does not connect, write, invoke a payment RPC, issue refunds or reveal any customer identifiers.
// It deliberately does not decide whether a real receipt is valid or actionable.
const schemas=new Set(['territory_clan_style_lab','territory_clan_style_v1']);

export async function inspectClanStyleCharge(db,schema,charge){
 if(!schemas.has(schema))throw new Error('Unsupported staged schema');
 if(typeof charge!=='string'||charge.trim().length===0||charge.length>256)throw new Error('Invalid receipt reference');
 if(!db||typeof db.query!=='function')throw new Error('Dedicated read-only DB session required');
 const result=await db.query(`
 WITH s AS (
  SELECT id,clan_id,sku,state,telegram_id,amount FROM ${schema}.orders WHERE charge=$1
 ), l AS (
  SELECT id,state,telegram_id,amount FROM territory_private.stars_orders_v1 WHERE charge_id=$1
 ), r AS (
  SELECT kind,payload,reason,telegram_id,currency,amount FROM ${schema}.payment_review WHERE charge=$1
 ), u AS (
  SELECT kind FROM territory_private.stars_unmatched_v1 WHERE charge_id=$1 OR charge_id='refund:'||$1
 )
 SELECT
  (SELECT state FROM s) AS style_state,
  (SELECT state FROM l) AS legacy_state,
  (SELECT count(*)::int FROM r WHERE kind='payment') AS payment_reviews,
  (SELECT count(*)::int FROM r WHERE kind='refund') AS refund_reviews,
  EXISTS(SELECT 1 FROM u WHERE kind='payment') AS legacy_unmatched_payment,
  EXISTS(SELECT 1 FROM u WHERE kind='refund') AS legacy_unmatched_refund,
  EXISTS(SELECT 1 FROM r WHERE reason IN('cross_product','cross_product_or_prior_review')) AS cross_product_review,
  EXISTS(SELECT 1 FROM r WHERE reason IN('receipt_mismatch','refund_mismatch')) AS mismatch_review,
  EXISTS(SELECT 1 FROM r JOIN ${schema}.orders o ON r.payload='clan-style-v1:'||o.id::text WHERE o.charge IS DISTINCT FROM $1) AS other_style_order,
  EXISTS(SELECT 1 FROM r JOIN territory_private.stars_orders_v1 o ON r.payload='territory:'||o.id::text WHERE o.charge_id IS DISTINCT FROM $1) AS other_legacy_order,
  EXISTS(SELECT 1 FROM s JOIN ${schema}.orders o ON o.clan_id=s.clan_id AND o.sku=s.sku AND o.id<>s.id WHERE o.state='paid') AS same_sku_paid_elsewhere,
  EXISTS(SELECT 1 FROM r CROSS JOIN s WHERE r.telegram_id IS DISTINCT FROM s.telegram_id OR r.amount IS DISTINCT FROM s.amount OR r.currency IS DISTINCT FROM 'XTR')
   OR EXISTS(SELECT 1 FROM r CROSS JOIN l WHERE r.telegram_id IS DISTINCT FROM l.telegram_id OR r.amount IS DISTINCT FROM l.amount OR r.currency IS DISTINCT FROM 'XTR') AS stored_metadata_mismatch
 `,[charge]);
 if(result.rows.length!==1)throw new Error('Unexpected diagnostic result');
 const row=result.rows[0];
 // Conservatively route every stored review/unmatched event to a human, even after
 // a ledger shows paid/refunded. Never label disputed money as already reconciled.
 const disputed=row.payment_reviews>0||row.refund_reviews>0||row.legacy_unmatched_payment||row.legacy_unmatched_refund||
  row.cross_product_review||row.mismatch_review||row.other_style_order||row.other_legacy_order||
  row.same_sku_paid_elsewhere||row.stored_metadata_mismatch||row.style_state==='review'||row.legacy_state==='review';
 const state=row.style_state??row.legacy_state;
 const classification=row.style_state&&row.legacy_state?'dual_ledger_conflict':
  disputed?'manual_review':state==='paid'?'ledger_paid':state==='refunded'?'ledger_refunded':state?'unexpected_state':'no_evidence';
 // Explicit allowlist: never echo the input charge, payload, IDs, amount, or arbitrary rows.
 return {classification,style_state:row.style_state,legacy_state:row.legacy_state,
  payment_reviews:row.payment_reviews,refund_reviews:row.refund_reviews,
  legacy_unmatched_payment:row.legacy_unmatched_payment,legacy_unmatched_refund:row.legacy_unmatched_refund,
  cross_product_review:row.cross_product_review,mismatch_review:row.mismatch_review,
  other_style_order:row.other_style_order,other_legacy_order:row.other_legacy_order,
  same_sku_paid_elsewhere:row.same_sku_paid_elsewhere,stored_metadata_mismatch:row.stored_metadata_mismatch,
  action:'none'};
}
