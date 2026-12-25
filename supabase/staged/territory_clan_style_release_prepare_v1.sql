-- Release candidate, phase A: free cosmetics ONLY. No changes to existing ledgers.
-- Generated from the tested isolated source; run only after review and staging acceptance.
BEGIN;
SET LOCAL lock_timeout='3s';
DO $preflight$
DECLARE v_sig text; v_def text;
BEGIN
 IF to_regclass('public.clans') IS NULL OR to_regclass('public.clan_members') IS NULL OR to_regclass('public.players') IS NULL THEN RAISE EXCEPTION 'clan_style_missing_clan_schema'; END IF;
 IF to_regprocedure('auth.uid()') IS NULL THEN RAISE EXCEPTION 'clan_style_missing_auth'; END IF;
END $preflight$;
CREATE SCHEMA territory_clan_style_v1;
CREATE TABLE territory_clan_style_v1.catalog(
 sku text PRIMARY KEY, slot text NOT NULL CHECK(slot IN('crest','banner','capital')),
 stars int NOT NULL CHECK(stars=0 OR stars BETWEEN 100 AND 10000)
);
INSERT INTO territory_clan_style_v1.catalog VALUES
 ('crest_iron','crest',0),('banner_frontier','banner',0),('capital_stone','capital',0),
 ('crest_royal','crest',150),('banner_sun','banner',100),('capital_citadel','capital',200);
CREATE TABLE territory_clan_style_v1.settings(singleton boolean PRIMARY KEY CHECK(singleton), sales_enabled boolean NOT NULL, routing_ready boolean NOT NULL DEFAULT false, CHECK(NOT sales_enabled OR routing_ready));
INSERT INTO territory_clan_style_v1.settings(singleton,sales_enabled) VALUES(true,false);
CREATE TABLE territory_clan_style_v1.orders(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), operation_id uuid UNIQUE NOT NULL,
 clan_id uuid NOT NULL, payer uuid NOT NULL, telegram_id bigint NOT NULL CHECK(telegram_id>0),
 sku text NOT NULL REFERENCES territory_clan_style_v1.catalog, amount int NOT NULL CHECK(amount>=100),
 state text NOT NULL CHECK(state IN('pending','approved','expired','paid','review','refunded')),
 expires_at timestamptz NOT NULL, charge text UNIQUE,
 CHECK((state IN('paid','review','refunded'))=(charge IS NOT NULL)),
 CHECK(charge IS NULL OR length(charge) BETWEEN 1 AND 256)
);
CREATE UNIQUE INDEX style_one_order ON territory_clan_style_v1.orders(clan_id,sku)
 WHERE state IN('pending','approved','paid');
-- A fresh retry operation may point to the same unpaid invoice; never rebind it.
CREATE TABLE territory_clan_style_v1.order_retries(
 operation_id uuid PRIMARY KEY, order_id uuid NOT NULL REFERENCES territory_clan_style_v1.orders(id)
);
ALTER TABLE territory_clan_style_v1.order_retries ENABLE ROW LEVEL SECURITY;
CREATE TABLE territory_clan_style_v1.appearance(
 clan_id uuid PRIMARY KEY, revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0),
 crest text REFERENCES territory_clan_style_v1.catalog, banner text REFERENCES territory_clan_style_v1.catalog, capital text REFERENCES territory_clan_style_v1.catalog
);
CREATE TABLE territory_clan_style_v1.selection_receipts(
 operation_id uuid PRIMARY KEY, clan_id uuid NOT NULL, actor uuid NOT NULL,
 slot text NOT NULL CHECK(slot IN('crest','banner','capital')), sku text REFERENCES territory_clan_style_v1.catalog,
 expected_revision bigint NOT NULL, result_revision bigint NOT NULL CHECK(result_revision=expected_revision+1)
);
ALTER TABLE territory_clan_style_v1.catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_clan_style_v1.settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_clan_style_v1.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_clan_style_v1.appearance ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_clan_style_v1.selection_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON SCHEMA territory_clan_style_v1 FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON ALL TABLES IN SCHEMA territory_clan_style_v1 FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION territory_clan_style_v1.captain()
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $f$
DECLARE c uuid;
BEGIN
 SELECT m.clan_id INTO c FROM public.clan_members m JOIN public.players p ON p.id=m.player_id AND NOT p.banned
 WHERE m.player_id=auth.uid() AND m.role IN('leader','deputy');
 IF NOT FOUND THEN RAISE EXCEPTION 'style_permission'; END IF;
 PERFORM 1 FROM public.clans WHERE id=c FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'style_permission'; END IF;
 -- Recheck membership after acquiring the authoritative clan lock.
 PERFORM 1 FROM public.clan_members m JOIN public.players p ON p.id=m.player_id AND NOT p.banned
 WHERE m.player_id=auth.uid() AND m.clan_id=c AND m.role IN('leader','deputy') FOR UPDATE OF m NOWAIT;
 IF NOT FOUND THEN RAISE EXCEPTION 'style_permission'; END IF;
 RETURN c;
END $f$;

CREATE FUNCTION territory_clan_style_v1.snapshot()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $f$
DECLARE c uuid; a jsonb; items jsonb;
BEGIN
 SELECT m.clan_id INTO c FROM public.clan_members m JOIN public.players p ON p.id=m.player_id AND NOT p.banned
 JOIN public.clans cl ON cl.id=m.clan_id WHERE m.player_id=auth.uid();
 IF NOT FOUND THEN RAISE EXCEPTION 'style_permission'; END IF;
 SELECT jsonb_build_object('revision',revision,'crest',crest,'banner',banner,'capital',capital)
 INTO a FROM territory_clan_style_v1.appearance WHERE clan_id=c;
 SELECT jsonb_agg(jsonb_build_object('sku',s.sku,'slot',s.slot,'stars',s.stars,'owned',s.stars=0 OR EXISTS(
 SELECT 1 FROM territory_clan_style_v1.orders o WHERE o.clan_id=c AND o.sku=s.sku AND o.state='paid')) ORDER BY s.slot,s.stars,s.sku)
 INTO items FROM territory_clan_style_v1.catalog s;
 RETURN jsonb_build_object('clan_id',c,'appearance',coalesce(a,jsonb_build_object('revision',0,'crest',null,'banner',null,'capital',null)),
  'items',items,'sales_enabled',(SELECT sales_enabled FROM territory_clan_style_v1.settings WHERE singleton));
END $f$;

CREATE FUNCTION territory_clan_style_v1.select_style(p_op uuid,p_slot text,p_sku text,p_revision bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $f$
DECLARE c uuid:=territory_clan_style_v1.captain(); a territory_clan_style_v1.appearance%ROWTYPE; r territory_clan_style_v1.selection_receipts%ROWTYPE;
BEGIN
 IF p_op IS NULL OR p_slot IS NULL OR p_slot NOT IN('crest','banner','capital') OR p_revision IS NULL OR p_revision<0 THEN RAISE EXCEPTION 'style_bad_request'; END IF;
 SELECT * INTO r FROM territory_clan_style_v1.selection_receipts WHERE operation_id=p_op;
 IF FOUND THEN
  IF r.clan_id<>c OR r.actor<>auth.uid() OR r.slot<>p_slot OR r.sku IS DISTINCT FROM p_sku OR r.expected_revision<>p_revision THEN RAISE EXCEPTION 'style_operation_conflict'; END IF;
  RETURN r.result_revision;
 END IF;
 IF p_sku IS NOT NULL AND NOT EXISTS(SELECT 1 FROM territory_clan_style_v1.catalog s WHERE s.sku=p_sku AND s.slot=p_slot AND
 (s.stars=0 OR EXISTS(SELECT 1 FROM territory_clan_style_v1.orders o WHERE o.clan_id=c AND o.sku=s.sku AND o.state='paid'))) THEN RAISE EXCEPTION 'style_not_owned'; END IF;
 INSERT INTO territory_clan_style_v1.appearance(clan_id) VALUES(c) ON CONFLICT DO NOTHING;
 SELECT * INTO a FROM territory_clan_style_v1.appearance WHERE clan_id=c FOR UPDATE;
 IF a.revision<>p_revision THEN RAISE EXCEPTION 'style_stale_revision'; END IF;
 UPDATE territory_clan_style_v1.appearance SET revision=revision+1,
 crest=CASE WHEN p_slot='crest' THEN p_sku ELSE crest END,
 banner=CASE WHEN p_slot='banner' THEN p_sku ELSE banner END,
 capital=CASE WHEN p_slot='capital' THEN p_sku ELSE capital END WHERE clan_id=c;
 INSERT INTO territory_clan_style_v1.selection_receipts VALUES(p_op,c,auth.uid(),p_slot,p_sku,p_revision,p_revision+1);
 RETURN p_revision+1;
END $f$;

CREATE FUNCTION territory_clan_style_v1.create_order(p_op uuid,p_sku text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $f$
DECLARE c uuid:=territory_clan_style_v1.captain(); o territory_clan_style_v1.orders%ROWTYPE; cost int; tg bigint;
BEGIN
 IF p_op IS NULL OR p_sku IS NULL THEN RAISE EXCEPTION 'style_bad_request'; END IF;
 SELECT telegram_id INTO tg FROM public.players WHERE id=auth.uid() AND NOT banned;
 IF tg IS NULL OR tg<=0 THEN RAISE EXCEPTION 'style_telegram_required'; END IF;
 -- Serialize operation identifiers across clans and canonical/retry receipts.
 PERFORM pg_advisory_xact_lock(hashtextextended('territory_clan_style_v1:order:'||p_op::text,0));
 SELECT * INTO o FROM territory_clan_style_v1.orders WHERE operation_id=p_op OR id=(SELECT order_id FROM territory_clan_style_v1.order_retries WHERE operation_id=p_op);
 IF FOUND THEN
  IF o.clan_id<>c OR o.payer<>auth.uid() OR o.sku<>p_sku OR o.telegram_id<>tg THEN RAISE EXCEPTION 'style_operation_conflict'; END IF;
 ELSE
  IF NOT (SELECT sales_enabled FROM territory_clan_style_v1.settings WHERE singleton) THEN RAISE EXCEPTION 'style_sales_closed'; END IF;
  SELECT stars INTO cost FROM territory_clan_style_v1.catalog WHERE sku=p_sku AND stars>=100;
  IF NOT FOUND THEN RAISE EXCEPTION 'style_unknown_item'; END IF;
  UPDATE territory_clan_style_v1.orders SET state='expired' WHERE clan_id=c AND sku=p_sku AND state IN('pending','approved') AND expires_at<=clock_timestamp();
  IF EXISTS(SELECT 1 FROM territory_clan_style_v1.orders WHERE clan_id=c AND sku=p_sku AND state IN('approved','paid','review')) THEN RAISE EXCEPTION 'style_order_exists'; END IF;
  SELECT * INTO o FROM territory_clan_style_v1.orders WHERE clan_id=c AND sku=p_sku AND state='pending' FOR UPDATE;
  IF FOUND THEN
   IF o.payer<>auth.uid() OR o.telegram_id<>tg OR o.amount<>cost OR o.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'style_order_exists'; END IF;
   INSERT INTO territory_clan_style_v1.order_retries(operation_id,order_id) VALUES(p_op,o.id);
  ELSE
   INSERT INTO territory_clan_style_v1.orders(operation_id,clan_id,payer,telegram_id,sku,amount,state,expires_at)
    VALUES(p_op,c,auth.uid(),tg,p_sku,cost,'pending',clock_timestamp()+interval '15 minutes') RETURNING * INTO o;
  END IF;
 END IF;
 RETURN jsonb_build_object('order_id',o.id,'amount',o.amount,'currency','XTR','state',o.state,'payload','clan-style-v1:'||o.id);
END $f$;

CREATE FUNCTION territory_clan_style_v1.precheckout(p_order uuid,p_tg bigint,p_currency text,p_amount int)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $f$
DECLARE o territory_clan_style_v1.orders%ROWTYPE;
BEGIN
 SELECT * INTO o FROM territory_clan_style_v1.orders WHERE id=p_order FOR UPDATE;
 IF NOT FOUND OR o.telegram_id IS DISTINCT FROM p_tg OR p_currency IS DISTINCT FROM 'XTR' OR o.amount IS DISTINCT FROM p_amount
 OR NOT (SELECT sales_enabled FROM territory_clan_style_v1.settings WHERE singleton)
 OR o.state NOT IN('pending','approved') OR o.expires_at<=clock_timestamp()
 OR EXISTS(SELECT 1 FROM territory_clan_style_v1.orders x WHERE x.clan_id=o.clan_id AND x.sku=o.sku AND x.id<>o.id AND x.state='review') THEN RETURN false; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.clans c JOIN public.clan_members m ON m.clan_id=c.id JOIN public.players p ON p.id=m.player_id
 WHERE c.id=o.clan_id AND m.player_id=o.payer AND m.role IN('leader','deputy') AND NOT p.banned AND p.telegram_id=o.telegram_id FOR UPDATE OF m NOWAIT) THEN RETURN false; END IF;
 -- Match the existing Stars reservation window; retries never extend it.
 UPDATE territory_clan_style_v1.orders SET state='approved',expires_at=CASE WHEN state='pending' THEN clock_timestamp()+interval '10 minutes' ELSE expires_at END WHERE id=p_order;
 RETURN true;
END $f$;

CREATE FUNCTION territory_clan_style_v1.fulfill(p_order uuid,p_tg bigint,p_currency text,p_amount int,p_charge text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $f$
DECLARE o territory_clan_style_v1.orders%ROWTYPE; c uuid; next_state text;
BEGIN
 SELECT clan_id INTO c FROM territory_clan_style_v1.orders WHERE id=p_order;
 IF NOT FOUND THEN RAISE EXCEPTION 'style_unknown_order'; END IF;
 PERFORM 1 FROM public.clans WHERE id=c FOR UPDATE;
 SELECT * INTO o FROM territory_clan_style_v1.orders WHERE id=p_order FOR UPDATE;
 IF o.telegram_id IS DISTINCT FROM p_tg OR p_currency IS DISTINCT FROM 'XTR' OR o.amount IS DISTINCT FROM p_amount
 OR p_charge IS NULL OR length(p_charge) NOT BETWEEN 1 AND 256 THEN RAISE EXCEPTION 'style_receipt_mismatch'; END IF;
 IF o.charge IS NOT NULL THEN
  IF o.charge<>p_charge THEN RAISE EXCEPTION 'style_receipt_mismatch'; END IF;
  RETURN o.state;
 END IF;
 IF EXISTS(SELECT 1 FROM territory_clan_style_v1.orders WHERE charge=p_charge) THEN RAISE EXCEPTION 'style_charge_reused'; END IF;
 next_state:='review';
 -- Delivery continues when sales close, but never gives an entitlement on
 -- unapproved/mismatched/superseded orders. Review must reconcile/refund off-line.
 -- The reservation deadline gates new pre-checkout/order attempts, not delivery
 -- of an already approved receipt. create_order expires the old row under the
 -- same clan lock before a replacement can exist. Delayed webhook retries on an
 -- unsuperseded approved order therefore retain the right to settle exactly once.
 IF o.state='approved' AND EXISTS(SELECT 1 FROM public.clans cl JOIN public.clan_members m ON m.clan_id=cl.id
 JOIN public.players p ON p.id=m.player_id WHERE cl.id=c AND m.player_id=o.payer AND m.role IN('leader','deputy') AND NOT p.banned AND p.telegram_id=o.telegram_id FOR UPDATE OF m NOWAIT)
 AND NOT EXISTS(SELECT 1 FROM territory_clan_style_v1.orders WHERE clan_id=c AND sku=o.sku AND id<>o.id AND state IN('paid','review')) THEN next_state:='paid'; END IF;
 -- Late receipts on expired orders are recorded as review even while a
 -- replacement exists; no second entitlement can be granted.
 UPDATE territory_clan_style_v1.orders SET state=next_state,charge=p_charge WHERE id=p_order;
 RETURN next_state;
END $f$;

CREATE FUNCTION territory_clan_style_v1.refund(p_charge text,p_tg bigint,p_currency text,p_amount int)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $f$
DECLARE o territory_clan_style_v1.orders%ROWTYPE; c uuid;
BEGIN
 SELECT clan_id INTO c FROM territory_clan_style_v1.orders WHERE charge=p_charge;
 IF NOT FOUND THEN RAISE EXCEPTION 'style_unknown_charge'; END IF;
 PERFORM 1 FROM public.clans WHERE id=c FOR UPDATE;
 SELECT * INTO o FROM territory_clan_style_v1.orders WHERE charge=p_charge FOR UPDATE;
 IF o.telegram_id IS DISTINCT FROM p_tg OR p_currency IS DISTINCT FROM 'XTR' OR o.amount IS DISTINCT FROM p_amount THEN RAISE EXCEPTION 'style_receipt_mismatch'; END IF;
 IF o.state='refunded' THEN RETURN 'refunded'; END IF;
 UPDATE territory_clan_style_v1.orders SET state='refunded' WHERE id=o.id;
 IF o.state='paid' THEN
  UPDATE territory_clan_style_v1.appearance SET revision=revision+1,
  crest=CASE WHEN crest=o.sku THEN NULL ELSE crest END,
  banner=CASE WHEN banner=o.sku THEN NULL ELSE banner END,
  capital=CASE WHEN capital=o.sku THEN NULL ELSE capital END
  WHERE clan_id=c AND o.sku IN(crest,banner,capital);
 END IF;
 RETURN 'refunded';
END $f$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA territory_clan_style_v1 FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION public.territory_clan_style_snapshot_v1() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$ SELECT territory_clan_style_v1.snapshot() $$;
CREATE FUNCTION public.territory_clan_style_select_v1(p_clan uuid,p_operation uuid,p_slot text,p_sku text,p_revision bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $f$
BEGIN
 IF p_clan IS DISTINCT FROM territory_clan_style_v1.captain() THEN RAISE EXCEPTION 'style_clan_changed'; END IF;
 PERFORM territory_clan_style_v1.select_style(p_operation,p_slot,p_sku,p_revision);
 RETURN territory_clan_style_v1.snapshot();
END $f$;

REVOKE ALL ON FUNCTION public.territory_clan_style_snapshot_v1(),public.territory_clan_style_select_v1(uuid,uuid,text,text,bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.territory_clan_style_snapshot_v1(),public.territory_clan_style_select_v1(uuid,uuid,text,text,bigint) TO authenticated;
COMMIT;
