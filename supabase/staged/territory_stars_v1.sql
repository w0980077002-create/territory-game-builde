-- DRAFT. Telegram Stars (XTR) server ledger for the territory-stars Edge function.
-- Sales stay closed: every catalog row is inactive until the owner approves
-- prices and runs the activation statement at the end of this file by hand.
-- Purchases grant only the server-owned Dark Stone balance, so no client save,
-- gold or gems are touched. One Telegram charge pays exactly one order, once.
BEGIN;
CREATE TABLE territory_private.stars_catalog_v1 (
  sku text PRIMARY KEY CHECK (sku ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 32),
  description text NOT NULL CHECK (length(description) BETWEEN 1 AND 255),
  amount integer NOT NULL CHECK (amount BETWEEN 100 AND 10000),
  dark_stones integer NOT NULL CHECK (dark_stones BETWEEN 1 AND 1000),
  per_player_limit integer CHECK (per_player_limit IS NULL OR per_player_limit > 0),
  sort integer NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT false
);
CREATE TABLE territory_private.stars_orders_v1 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  player_id uuid NOT NULL REFERENCES public.players(id),
  telegram_id bigint NOT NULL CHECK (telegram_id > 0),
  operation_id uuid NOT NULL,
  sku text NOT NULL REFERENCES territory_private.stars_catalog_v1(sku),
  amount integer NOT NULL CHECK (amount BETWEEN 100 AND 10000),
  dark_stones integer NOT NULL CHECK (dark_stones > 0),
  state text NOT NULL DEFAULT 'created' CHECK (state IN ('created','paid','review','refunded')),
  created timestamptz NOT NULL DEFAULT clock_timestamp(),
  precheckout_query text,
  reserved_until timestamptz,
  charge_id text UNIQUE CHECK (charge_id IS NULL OR length(charge_id) BETWEEN 1 AND 256),
  paid_at timestamptz,
  refunded_at timestamptz,
  clawed_back integer CHECK (clawed_back IS NULL OR clawed_back >= 0),
  UNIQUE (player_id, operation_id),
  CHECK ((state = 'created') = (charge_id IS NULL))
);
CREATE INDEX stars_orders_player ON territory_private.stars_orders_v1(player_id, created DESC);
-- Refunds for charges that never matched an order are kept for support.
CREATE TABLE territory_private.stars_unmatched_v1 (
  charge_id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('payment','refund')),
  telegram_id bigint, currency text, amount integer, payload text,
  seen timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE territory_private.stars_catalog_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_private.stars_orders_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_private.stars_unmatched_v1 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON territory_private.stars_catalog_v1, territory_private.stars_orders_v1,
  territory_private.stars_unmatched_v1 FROM PUBLIC, anon, authenticated, service_role;

-- Proposed packs; inactive. Prices are not approved and must not be shown.
INSERT INTO territory_private.stars_catalog_v1(sku,title,description,amount,dark_stones,per_player_limit,sort) VALUES
  ('starter_stones','Starter pack','10 Dark Stones for the Dark Cave. Once per account.',100,10,1,1),
  ('stones_10','10 Dark Stones','10 Dark Stones for the Dark Cave.',150,10,NULL,2),
  ('stones_30','30 Dark Stones','30 Dark Stones for the Dark Cave.',390,30,NULL,3);

CREATE FUNCTION public.territory_stars_catalog_v1() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE uid uuid := auth.uid();
BEGIN
  IF uid IS NULL THEN RAISE EXCEPTION 'not_authenticated'; END IF;
  RETURN jsonb_build_object('items', coalesce((
    SELECT jsonb_agg(jsonb_build_object('sku',c.sku,'title',c.title,'description',c.description,
      'amount',c.amount,'currency','XTR','darkStones',c.dark_stones,
      'available', c.per_player_limit IS NULL OR (SELECT count(*) FROM territory_private.stars_orders_v1 o
         WHERE o.player_id = uid AND o.sku = c.sku AND o.state IN ('paid','review')) < c.per_player_limit)
      ORDER BY c.sort, c.sku)
    FROM territory_private.stars_catalog_v1 c WHERE c.active), '[]'::jsonb));
END $$;

CREATE FUNCTION public.territory_stars_order_v1(p_sku text, p_operation uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  uid uuid := auth.uid();
  tg bigint;
  item territory_private.stars_catalog_v1%ROWTYPE;
  ord territory_private.stars_orders_v1%ROWTYPE;
BEGIN
  IF uid IS NULL THEN RAISE EXCEPTION 'not_authenticated'; END IF;
  IF p_operation IS NULL OR p_sku IS NULL THEN RAISE EXCEPTION 'invalid_request'; END IF;
  SELECT telegram_id INTO tg FROM public.players WHERE id = uid AND NOT coalesce(banned,false) FOR UPDATE;
  IF tg IS NULL OR tg <= 0 THEN RAISE EXCEPTION 'telegram_account_required'; END IF;
  SELECT * INTO ord FROM territory_private.stars_orders_v1 WHERE player_id = uid AND operation_id = p_operation;
  IF FOUND THEN
    IF ord.sku <> p_sku THEN RAISE EXCEPTION 'operation_id_conflict'; END IF;
    IF ord.state <> 'created' THEN RAISE EXCEPTION 'order_closed'; END IF;
  ELSE
    SELECT * INTO item FROM territory_private.stars_catalog_v1 WHERE sku = p_sku AND active;
    IF NOT FOUND THEN RAISE EXCEPTION 'unknown_item'; END IF;
    IF item.per_player_limit IS NOT NULL AND (SELECT count(*) FROM territory_private.stars_orders_v1
        WHERE player_id = uid AND sku = p_sku AND state IN ('paid','review')) >= item.per_player_limit
      THEN RAISE EXCEPTION 'purchase_limit'; END IF;
    IF (SELECT count(*) FROM territory_private.stars_orders_v1
        WHERE player_id = uid AND created > clock_timestamp() - interval '1 hour') >= 20
      THEN RAISE EXCEPTION 'too_many_orders'; END IF;
    INSERT INTO territory_private.stars_orders_v1(player_id,telegram_id,operation_id,sku,amount,dark_stones)
      VALUES (uid, tg, p_operation, item.sku, item.amount, item.dark_stones) RETURNING * INTO ord;
  END IF;
  SELECT * INTO item FROM territory_private.stars_catalog_v1 WHERE sku = ord.sku;
  RETURN jsonb_build_object('orderId',ord.id,'payload','territory:'||ord.id,'title',item.title,
    'description',item.description,'amount',ord.amount,'currency','XTR');
END $$;

-- Telegram asks before taking the Stars. Refuse anything that is not exactly
-- the stored, open, unexpired order of this Telegram user at the stored price.
CREATE FUNCTION public.territory_stars_precheckout_v1(
  p_order uuid, p_telegram bigint, p_currency text, p_amount integer, p_query text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE ord territory_private.stars_orders_v1%ROWTYPE; item territory_private.stars_catalog_v1%ROWTYPE;
BEGIN
  SELECT * INTO ord FROM territory_private.stars_orders_v1 WHERE id = p_order FOR UPDATE;
  IF NOT FOUND OR ord.state <> 'created' OR ord.telegram_id IS DISTINCT FROM p_telegram
     OR p_currency IS DISTINCT FROM 'XTR' OR ord.amount IS DISTINCT FROM p_amount
     OR ord.created < clock_timestamp() - interval '24 hours' THEN RETURN false; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.players WHERE id = ord.player_id AND telegram_id = p_telegram
     AND NOT coalesce(banned,false)) THEN RETURN false; END IF;
  SELECT * INTO item FROM territory_private.stars_catalog_v1 WHERE sku = ord.sku AND active;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_query IS NULL OR length(p_query) NOT BETWEEN 1 AND 256 THEN RETURN false; END IF;
  IF ord.reserved_until > clock_timestamp() THEN RETURN ord.precheckout_query = p_query; END IF;
  IF item.per_player_limit IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(ord.player_id::text || ':' || ord.sku, 0));
    IF (SELECT count(*) FROM territory_private.stars_orders_v1
      WHERE player_id = ord.player_id AND sku = ord.sku AND id <> ord.id
      AND (state IN ('paid','review') OR (state='created' AND reserved_until > clock_timestamp())))
      >= item.per_player_limit THEN RETURN false; END IF;
  END IF;
  UPDATE territory_private.stars_orders_v1 SET precheckout_query = p_query, reserved_until = clock_timestamp() + interval '10 minutes' WHERE id = p_order;
  RETURN true;
END $$;

-- Telegram has taken the Stars. Never refuse: deliver once, or keep the charge
-- for support when it does not match. Sales being closed does not block delivery.
CREATE FUNCTION public.territory_stars_fulfill_v1(
  p_order uuid, p_telegram bigint, p_currency text, p_amount integer, p_charge text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE ord territory_private.stars_orders_v1%ROWTYPE; clash uuid;
BEGIN
  IF p_charge IS NULL OR length(p_charge) NOT BETWEEN 1 AND 256 THEN RAISE EXCEPTION 'invalid_charge'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stars-charge:' || p_charge, 0));
  SELECT id INTO clash FROM territory_private.stars_orders_v1 WHERE charge_id = p_charge;
  IF FOUND AND clash IS DISTINCT FROM p_order THEN
    INSERT INTO territory_private.stars_unmatched_v1(charge_id,kind,telegram_id,currency,amount,payload)
      VALUES (p_charge||':'||coalesce(p_order::text,'-'),'payment',p_telegram,p_currency,p_amount,'territory:'||p_order)
      ON CONFLICT DO NOTHING;
    RETURN jsonb_build_object('state','review');
  END IF;
  SELECT * INTO ord FROM territory_private.stars_orders_v1 WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO territory_private.stars_unmatched_v1(charge_id,kind,telegram_id,currency,amount,payload)
      VALUES (p_charge,'payment',p_telegram,p_currency,p_amount,'territory:'||p_order) ON CONFLICT DO NOTHING;
    RETURN jsonb_build_object('state','review');
  END IF;
  IF ord.state <> 'created' THEN
    IF ord.charge_id = p_charge THEN RETURN jsonb_build_object('state',ord.state); END IF;
    INSERT INTO territory_private.stars_unmatched_v1(charge_id,kind,telegram_id,currency,amount,payload)
      VALUES (p_charge,'payment',p_telegram,p_currency,p_amount,'territory:'||p_order) ON CONFLICT DO NOTHING;
    RETURN jsonb_build_object('state','review');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ord.player_id::text || ':' || ord.sku, 0));
  IF (SELECT count(*) FROM territory_private.stars_orders_v1 WHERE player_id=ord.player_id AND sku=ord.sku AND state IN ('paid','review'))
     >= (SELECT per_player_limit FROM territory_private.stars_catalog_v1 WHERE sku=ord.sku)
     OR EXISTS (SELECT 1 FROM territory_private.stars_unmatched_v1 WHERE kind='refund' AND charge_id='refund:'||p_charge)
     OR ord.telegram_id IS DISTINCT FROM p_telegram OR p_currency IS DISTINCT FROM 'XTR'
     OR ord.amount IS DISTINCT FROM p_amount THEN
    UPDATE territory_private.stars_orders_v1 SET state = 'review', charge_id = p_charge, paid_at = clock_timestamp()
      WHERE id = p_order;
    RETURN jsonb_build_object('state','review');
  END IF;
  PERFORM territory_private.dark_stone_touch_v1(ord.player_id);
  UPDATE territory_private.dark_stones_v1 SET balance = balance + ord.dark_stones WHERE player_id = ord.player_id;
  UPDATE territory_private.stars_orders_v1 SET state = 'paid', charge_id = p_charge, paid_at = clock_timestamp()
    WHERE id = p_order;
  RETURN jsonb_build_object('state','paid');
END $$;

-- Telegram refunded a charge. Record it once and take back what is still unspent.
CREATE FUNCTION public.territory_stars_refund_v1(
  p_charge text, p_telegram bigint, p_currency text, p_amount integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE ord territory_private.stars_orders_v1%ROWTYPE; taken integer;
BEGIN
  IF p_charge IS NULL OR length(p_charge) NOT BETWEEN 1 AND 256 THEN RAISE EXCEPTION 'invalid_charge'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stars-charge:' || p_charge, 0));
  SELECT * INTO ord FROM territory_private.stars_orders_v1 WHERE charge_id = p_charge FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO territory_private.stars_unmatched_v1(charge_id,kind,telegram_id,currency,amount)
      VALUES ('refund:'||p_charge,'refund',p_telegram,p_currency,p_amount) ON CONFLICT DO NOTHING;
    RETURN jsonb_build_object('state','review');
  END IF;
  IF ord.telegram_id IS DISTINCT FROM p_telegram OR p_currency IS DISTINCT FROM 'XTR' OR ord.amount IS DISTINCT FROM p_amount THEN
    INSERT INTO territory_private.stars_unmatched_v1(charge_id,kind,telegram_id,currency,amount)
      VALUES ('refund:'||p_charge,'refund',p_telegram,p_currency,p_amount) ON CONFLICT DO NOTHING;
    RETURN jsonb_build_object('state','review');
  END IF;
  IF ord.state = 'refunded' THEN RETURN jsonb_build_object('state','refunded'); END IF;
  taken := 0;
  IF ord.state = 'paid' THEN
    taken := least(territory_private.dark_stone_touch_v1(ord.player_id), ord.dark_stones);
    UPDATE territory_private.dark_stones_v1 SET balance = balance - taken WHERE player_id = ord.player_id;
  END IF;
  UPDATE territory_private.stars_orders_v1 SET state = 'refunded', refunded_at = clock_timestamp(), clawed_back = taken
    WHERE id = ord.id;
  RETURN jsonb_build_object('state','refunded');
END $$;

CREATE FUNCTION public.territory_stars_status_v1(p_order uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE uid uuid := auth.uid(); ord territory_private.stars_orders_v1%ROWTYPE;
BEGIN
  IF uid IS NULL THEN RAISE EXCEPTION 'not_authenticated'; END IF;
  SELECT * INTO ord FROM territory_private.stars_orders_v1 WHERE id = p_order AND player_id = uid;
  IF NOT FOUND THEN RETURN jsonb_build_object('state','unknown'); END IF;
  RETURN jsonb_build_object('state', CASE ord.state WHEN 'created' THEN 'pending' ELSE ord.state END,
    'darkStones', ord.dark_stones);
END $$;

REVOKE ALL ON FUNCTION public.territory_stars_catalog_v1(), public.territory_stars_order_v1(text,uuid),
  public.territory_stars_status_v1(uuid), public.territory_stars_precheckout_v1(uuid,bigint,text,integer,text),
  public.territory_stars_fulfill_v1(uuid,bigint,text,integer,text),
  public.territory_stars_refund_v1(text,bigint,text,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.territory_stars_catalog_v1(), public.territory_stars_order_v1(text,uuid),
  public.territory_stars_status_v1(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.territory_stars_precheckout_v1(uuid,bigint,text,integer,text),
  public.territory_stars_fulfill_v1(uuid,bigint,text,integer,text),
  public.territory_stars_refund_v1(text,bigint,text,integer) TO service_role;
COMMIT;

-- Owner activation, after prices are approved (not part of this migration):
--   UPDATE territory_private.stars_catalog_v1 SET active = true WHERE sku IN (...);
