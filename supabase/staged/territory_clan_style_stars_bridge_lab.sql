-- #653 STAGED only. Apply after existing Stars ledger and clan style lab in disposable DB.
-- No grants until independently accepted. Do not apply/deploy to production.
BEGIN;
ALTER TABLE territory_clan_style_lab.orders ADD COLUMN precheckout_query text CHECK(length(precheckout_query) BETWEEN 1 AND 256);
CREATE UNIQUE INDEX style_precheckout_query_unique ON territory_clan_style_lab.orders(precheckout_query) WHERE precheckout_query IS NOT NULL;
CREATE TABLE territory_clan_style_lab.payment_review(
 kind text NOT NULL CHECK(kind IN('payment','refund')), charge text NOT NULL CHECK(length(charge) BETWEEN 1 AND 256),
 payload text NOT NULL CHECK(length(payload)<=128), telegram_id bigint, currency text, amount int,
 reason text NOT NULL, seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(kind,charge,payload,reason)
);
ALTER TABLE territory_clan_style_lab.payment_review ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON territory_clan_style_lab.payment_review FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION territory_clan_style_lab.review_event(p_kind text,p_charge text,p_payload text,p_telegram bigint,p_currency text,p_amount int,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $f$
BEGIN
 INSERT INTO territory_clan_style_lab.payment_review(kind,charge,payload,telegram_id,currency,amount,reason)
 VALUES(p_kind,p_charge,coalesce(left(p_payload,128),''),p_telegram,p_currency,p_amount,p_reason) ON CONFLICT DO NOTHING;
 RETURN jsonb_build_object('state','review');
END $f$;
-- Backstop even if an old Edge instance bypasses the router. Existing ledger
-- already takes this exact advisory lock before granting stones.
CREATE FUNCTION territory_clan_style_lab.guard_cross_charge()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $f$
DECLARE v_charge text;
BEGIN
 IF TG_TABLE_SCHEMA='territory_private' THEN v_charge:=NEW.charge_id; ELSE v_charge:=NEW.charge; END IF;
 IF v_charge IS NULL THEN RETURN NEW; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('stars-charge:'||v_charge,0));
 IF TG_TABLE_SCHEMA='territory_private' THEN
  IF EXISTS(SELECT 1 FROM territory_clan_style_lab.orders WHERE charge=v_charge) THEN RAISE EXCEPTION 'style_cross_product_charge'; END IF;
 ELSE
  IF EXISTS(SELECT 1 FROM territory_private.stars_orders_v1 WHERE charge_id=v_charge) THEN RAISE EXCEPTION 'style_cross_product_charge'; END IF;
 END IF;
 RETURN NEW;
END $f$;
CREATE TRIGGER style_guard_stones_charge BEFORE INSERT OR UPDATE OF charge_id ON territory_private.stars_orders_v1
 FOR EACH ROW EXECUTE FUNCTION territory_clan_style_lab.guard_cross_charge();
CREATE TRIGGER style_guard_cosmetic_charge BEFORE INSERT OR UPDATE OF charge ON territory_clan_style_lab.orders
 FOR EACH ROW EXECUTE FUNCTION territory_clan_style_lab.guard_cross_charge();

CREATE FUNCTION public.territory_clan_style_snapshot_v1() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$ SELECT territory_clan_style_lab.snapshot() $$;
CREATE FUNCTION public.territory_clan_style_order_v1(p_sku text,p_operation uuid,p_clan uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $f$
DECLARE o jsonb; title text; expiry timestamptz;
BEGIN
 IF NOT (SELECT sales_enabled FROM territory_clan_style_lab.settings WHERE singleton) THEN RAISE EXCEPTION 'style_sales_closed'; END IF;
 IF p_clan IS DISTINCT FROM territory_clan_style_lab.captain() THEN RAISE EXCEPTION 'style_clan_changed'; END IF;
 o:=territory_clan_style_lab.create_order(p_operation,p_sku);
 SELECT expires_at INTO expiry FROM territory_clan_style_lab.orders WHERE id=(o->>'order_id')::uuid;
 IF o->>'state'<>'pending' OR expiry<=clock_timestamp() THEN RAISE EXCEPTION 'style_order_closed'; END IF;
 title:=CASE p_sku WHEN 'crest_royal' THEN 'Royal crest frame' WHEN 'banner_sun' THEN 'Sun banner' WHEN 'capital_citadel' THEN 'Golden citadel' ELSE NULL END;
 IF title IS NULL THEN RAISE EXCEPTION 'style_unknown_item'; END IF;
 RETURN jsonb_build_object('orderId',o->>'order_id','payload',o->>'payload','amount',o->'amount','currency','XTR',
 'title',title,'description','Decorative clan appearance. No combat advantage. Belongs to the clan.');
END $f$;
CREATE FUNCTION public.territory_clan_style_select_v1(p_clan uuid,p_operation uuid,p_slot text,p_sku text,p_revision bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $f$
BEGIN
 IF p_clan IS DISTINCT FROM territory_clan_style_lab.captain() THEN RAISE EXCEPTION 'style_clan_changed'; END IF;
 PERFORM territory_clan_style_lab.select_style(p_operation,p_slot,p_sku,p_revision);
 RETURN territory_clan_style_lab.snapshot();
END $f$;
CREATE FUNCTION public.territory_clan_style_status_v1(p_order uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $f$
DECLARE o territory_clan_style_lab.orders%ROWTYPE;
BEGIN
 SELECT * INTO o FROM territory_clan_style_lab.orders WHERE id=p_order AND payer=auth.uid();
 IF NOT FOUND THEN RETURN jsonb_build_object('state','unknown'); END IF;
 RETURN jsonb_build_object('state',CASE WHEN o.state IN('pending','approved') THEN 'pending' ELSE o.state END,'sku',o.sku);
END $f$;
CREATE FUNCTION public.territory_clan_style_precheckout_v1(p_order uuid,p_telegram bigint,p_currency text,p_amount int,p_query text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $f$
DECLARE o territory_clan_style_lab.orders%ROWTYPE;
BEGIN
 IF p_query IS NULL OR length(p_query) NOT BETWEEN 1 AND 256 THEN RETURN false; END IF;
 SELECT * INTO o FROM territory_clan_style_lab.orders WHERE id=p_order FOR UPDATE;
 IF NOT FOUND OR (o.precheckout_query IS NOT NULL AND o.precheckout_query<>p_query) THEN RETURN false; END IF;
 IF NOT territory_clan_style_lab.precheckout(p_order,p_telegram,p_currency,p_amount) THEN RETURN false; END IF;
 UPDATE territory_clan_style_lab.orders SET precheckout_query=p_query WHERE id=p_order;
 RETURN true;
END $f$;

CREATE FUNCTION public.territory_stars_dispatch_payment_v2(p_product text,p_order uuid,p_telegram bigint,p_currency text,p_amount int,p_charge text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $f$
DECLARE o territory_clan_style_lab.orders%ROWTYPE; c uuid; payload text; result text;
BEGIN
 IF p_charge IS NULL OR length(p_charge) NOT BETWEEN 1 AND 256 OR p_product IS NULL OR p_product NOT IN('stones','clan_style') OR p_order IS NULL THEN RAISE EXCEPTION 'invalid_receipt'; END IF;
 payload:=CASE p_product WHEN 'stones' THEN 'territory:' ELSE 'clan-style-lab:' END||p_order;
 PERFORM pg_advisory_xact_lock(hashtextextended('stars-charge:'||p_charge,0));
 IF p_product='stones' THEN
  IF EXISTS(SELECT 1 FROM territory_private.stars_orders_v1 WHERE charge_id=p_charge AND id=p_order) THEN
   RETURN public.territory_stars_fulfill_v1(p_order,p_telegram,p_currency,p_amount,p_charge); END IF;
  IF EXISTS(SELECT 1 FROM territory_clan_style_lab.orders WHERE charge=p_charge)
   OR EXISTS(SELECT 1 FROM territory_clan_style_lab.payment_review r WHERE r.charge=p_charge AND (r.kind='refund' OR r.payload LIKE 'clan-style-lab:%'))
   THEN RETURN territory_clan_style_lab.review_event('payment',p_charge,payload,p_telegram,p_currency,p_amount,'cross_product_or_prior_review'); END IF;
  RETURN public.territory_stars_fulfill_v1(p_order,p_telegram,p_currency,p_amount,p_charge);
 END IF;
 IF EXISTS(SELECT 1 FROM territory_private.stars_orders_v1 WHERE charge_id=p_charge)
  THEN RETURN territory_clan_style_lab.review_event('payment',p_charge,payload,p_telegram,p_currency,p_amount,'cross_product'); END IF;
 SELECT clan_id INTO c FROM territory_clan_style_lab.orders WHERE id=p_order;
 IF NOT FOUND THEN RETURN territory_clan_style_lab.review_event('payment',p_charge,payload,p_telegram,p_currency,p_amount,'unknown_order'); END IF;
 PERFORM 1 FROM public.clans WHERE id=c FOR UPDATE;
 SELECT * INTO o FROM territory_clan_style_lab.orders WHERE id=p_order FOR UPDATE;
 IF o.telegram_id IS DISTINCT FROM p_telegram OR o.amount IS DISTINCT FROM p_amount OR p_currency IS DISTINCT FROM 'XTR'
  OR (o.charge IS NOT NULL AND o.charge<>p_charge) OR EXISTS(SELECT 1 FROM territory_clan_style_lab.orders WHERE charge=p_charge AND id<>p_order)
  THEN RETURN territory_clan_style_lab.review_event('payment',p_charge,payload,p_telegram,p_currency,p_amount,'receipt_mismatch'); END IF;
 IF o.charge IS NOT NULL THEN RETURN jsonb_build_object('state',o.state); END IF;
 IF o.precheckout_query IS NULL OR EXISTS(SELECT 1 FROM territory_clan_style_lab.payment_review WHERE charge=p_charge AND kind IN('refund','payment'))
  OR EXISTS(SELECT 1 FROM territory_private.stars_unmatched_v1 WHERE charge_id='refund:'||p_charge)
  THEN
  UPDATE territory_clan_style_lab.orders SET state='review',charge=p_charge WHERE id=p_order;
  RETURN territory_clan_style_lab.review_event('payment',p_charge,payload,p_telegram,p_currency,p_amount,'unapproved_or_prior_review');
 END IF;
 result:=territory_clan_style_lab.fulfill(p_order,p_telegram,p_currency,p_amount,p_charge);
 IF result='review' THEN RETURN territory_clan_style_lab.review_event('payment',p_charge,payload,p_telegram,p_currency,p_amount,'order_review'); END IF;
 RETURN jsonb_build_object('state',result);
END $f$;

CREATE FUNCTION public.territory_stars_dispatch_refund_v2(p_charge text,p_telegram bigint,p_currency text,p_amount int,p_payload text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $f$
DECLARE o territory_clan_style_lab.orders%ROWTYPE; legacy_id uuid; result text;
BEGIN
 IF p_charge IS NULL OR length(p_charge) NOT BETWEEN 1 AND 256 THEN RAISE EXCEPTION 'invalid_receipt'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('stars-charge:'||p_charge,0));
 SELECT * INTO o FROM territory_clan_style_lab.orders WHERE charge=p_charge;
 IF FOUND THEN
  IF (p_payload IS NOT NULL AND p_payload<>'clan-style-lab:'||o.id) OR o.telegram_id IS DISTINCT FROM p_telegram OR o.amount IS DISTINCT FROM p_amount OR p_currency IS DISTINCT FROM 'XTR'
   THEN RETURN territory_clan_style_lab.review_event('refund',p_charge,p_payload,p_telegram,p_currency,p_amount,'refund_mismatch'); END IF;
  result:=territory_clan_style_lab.refund(p_charge,p_telegram,p_currency,p_amount);
  RETURN jsonb_build_object('state',result);
 END IF;
 SELECT id INTO legacy_id FROM territory_private.stars_orders_v1 WHERE charge_id=p_charge;
 IF FOUND THEN
  IF p_payload IS NOT NULL AND p_payload<>'territory:'||legacy_id THEN RETURN territory_clan_style_lab.review_event('refund',p_charge,p_payload,p_telegram,p_currency,p_amount,'refund_mismatch'); END IF;
  RETURN public.territory_stars_refund_v1(p_charge,p_telegram,p_currency,p_amount);
 END IF;
 -- Unknown or out-of-order refund must survive delivery and block later credit.
 IF p_payload IS NULL OR p_payload LIKE 'territory:%' THEN RETURN public.territory_stars_refund_v1(p_charge,p_telegram,p_currency,p_amount); END IF;
 RETURN territory_clan_style_lab.review_event('refund',p_charge,p_payload,p_telegram,p_currency,p_amount,'unmatched_refund');
END $f$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA territory_clan_style_lab FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.territory_clan_style_snapshot_v1(),public.territory_clan_style_order_v1(text,uuid,uuid),public.territory_clan_style_select_v1(uuid,uuid,text,text,bigint),
 public.territory_clan_style_status_v1(uuid),public.territory_clan_style_precheckout_v1(uuid,bigint,text,int,text),
 public.territory_stars_dispatch_payment_v2(text,uuid,bigint,text,int,text),
 public.territory_stars_dispatch_refund_v2(text,bigint,text,int,text) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
