-- #125/#466: disposable PG17 rehearsal only. Never enroll from player saves.
-- Private ledger primitive for a trusted caller, not a client RPC or combat tick.
BEGIN;
DO $$
BEGIN
  IF current_database() <> 'territory_stage8_ci'
     OR current_setting('territory.stock_lab',true) IS DISTINCT FROM 'synthetic'
     OR current_setting('server_version_num')::int / 10000 <> 17
  THEN RAISE EXCEPTION 'stock_lab_only'; END IF;
END $$;
CREATE SCHEMA stock_lab;
REVOKE ALL ON SCHEMA stock_lab FROM PUBLIC, anon, authenticated, service_role;

-- Independently verified opening stock. No production bootstrap or grants.
CREATE TABLE stock_lab.stock (
  owner uuid PRIMARY KEY REFERENCES public.players(id),
  evidence uuid UNIQUE NOT NULL,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  belt jsonb NOT NULL CHECK (jsonb_typeof(belt)='array' AND jsonb_array_length(belt)=7),
  bag jsonb NOT NULL CHECK (jsonb_typeof(bag)='array')
);
CREATE TABLE stock_lab.receipts (
  owner uuid REFERENCES stock_lab.stock(owner),
  operation uuid,
  request jsonb NOT NULL,
  result jsonb NOT NULL,
  PRIMARY KEY (owner, operation)
);
ALTER TABLE stock_lab.stock ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_lab.receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON stock_lab.stock, stock_lab.receipts FROM PUBLIC, anon, authenticated, service_role;

-- Preserve historical lots and multiplicity. Only expiresAt is obsolete
-- (permanent consumables, 11 Nov). Ignore bag ordering, never belt position.
CREATE FUNCTION stock_lab.project(items jsonb, slots boolean)
RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $$
  SELECT coalesce(jsonb_agg(item ORDER BY CASE WHEN slots THEN pos END, item),'[]'::jsonb)
  FROM (
    SELECT pos, CASE WHEN jsonb_typeof(entry)='object' THEN entry-'expiresAt' ELSE entry END item
    FROM jsonb_array_elements(items) WITH ORDINALITY AS x(entry,pos)
    WHERE slots OR entry->>'type' IN ('potion','elixir','arena')
  ) projected
$$;

CREATE FUNCTION stock_lab.guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE s stock_lab.stock%ROWTYPE;
BEGIN
  SELECT * INTO s FROM stock_lab.stock WHERE owner=NEW.id;
  IF FOUND AND (stock_lab.project(NEW.game_state->'belt',true) IS DISTINCT FROM s.belt
     OR stock_lab.project(NEW.game_state->'inventory',false) IS DISTINCT FROM s.bag)
  THEN RAISE EXCEPTION 'stock_conflict'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stock_guard AFTER UPDATE ON public.players
  FOR EACH ROW EXECUTE FUNCTION stock_lab.guard();

-- Called only after separate battle authorization (session, quota, slot).
-- A trusted operator supplies owner + original revision, never a client effect.
CREATE FUNCTION stock_lab.debit(uid uuid, op uuid, expected bigint, slot integer, item_id text)
RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  prior stock_lab.receipts%ROWTYPE;
  s stock_lab.stock%ROWTYPE;
  request_body jsonb := jsonb_build_array(expected,slot,item_id);
  item jsonb;
  result_body jsonb;
  remaining integer;
BEGIN
  PERFORM FROM public.players WHERE id=uid AND banned IS NOT TRUE FOR UPDATE;
  IF NOT FOUND OR op IS NULL THEN RAISE EXCEPTION 'stock_unavailable'; END IF;
  SELECT * INTO prior FROM stock_lab.receipts WHERE owner=uid AND operation=op;
  IF FOUND THEN
    IF prior.request <> request_body THEN RAISE EXCEPTION 'stock_operation_reused'; END IF;
    RETURN prior.result;
  END IF;
  SELECT * INTO s FROM stock_lab.stock WHERE owner=uid FOR UPDATE;
  IF NOT FOUND OR expected IS DISTINCT FROM s.revision THEN RAISE EXCEPTION 'stock_revision'; END IF;
  item := s.belt->slot;
  IF slot IS NULL OR slot NOT BETWEEN 0 AND 6 OR coalesce(item_id,'')=''
    OR item->>'id' IS DISTINCT FROM item_id
    OR coalesce(item->>'type','') NOT IN ('potion','elixir') OR item ? 'arenaEffect'
    OR jsonb_typeof(item->'qty') IS DISTINCT FROM 'number'
    OR coalesce(item->>'qty','') !~ '^[1-5]$'
  THEN RAISE EXCEPTION 'stock_invalid_slot'; END IF;
  remaining := (item->>'qty')::integer-1;
  s.belt := jsonb_set(s.belt,ARRAY[slot::text],CASE WHEN remaining=0 THEN 'null'::jsonb
    ELSE jsonb_set(item,'{qty}',to_jsonb(remaining)) END);
  UPDATE stock_lab.stock SET revision=revision+1, belt=s.belt WHERE owner=uid;
  UPDATE public.players SET game_state=jsonb_set(game_state,'{belt}',s.belt),
    updated_at=greatest(clock_timestamp(),updated_at+interval '1 millisecond') WHERE id=uid;
  IF NOT FOUND THEN RAISE EXCEPTION 'stock_write_failed'; END IF;
  result_body := jsonb_build_object('operation',op,'revision',expected+1,'remaining',remaining,'item',item_id);
  INSERT INTO stock_lab.receipts VALUES(uid,op,request_body,result_body);
  RETURN result_body;
END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA stock_lab FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
