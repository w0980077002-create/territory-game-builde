-- ISOLATED LAB ONLY. Never apply to production; no grants to API roles.
-- Pilot: neutral captures only. No wallet, XP, rewards, existing map, war or save writes.
BEGIN;
CREATE SCHEMA territory_clan_land_lab;
REVOKE ALL ON SCHEMA territory_clan_land_lab FROM PUBLIC, anon, authenticated;

CREATE TABLE territory_clan_land_lab.regions (
  region_id text PRIMARY KEY,
  owner_clan_id uuid,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  protected_until timestamptz,
  CHECK ((owner_clan_id IS NULL AND revision = 0 AND protected_until IS NULL)
    OR (owner_clan_id IS NOT NULL AND revision > 0 AND protected_until IS NOT NULL))
);
CREATE TABLE territory_clan_land_lab.receipts (
  actor_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  clan_id uuid NOT NULL,
  region_id text NOT NULL REFERENCES territory_clan_land_lab.regions(region_id),
  expected_revision bigint NOT NULL CHECK (expected_revision >= 0),
  claimed_revision bigint NOT NULL CHECK (claimed_revision = expected_revision + 1),
  claim_day date NOT NULL,
  PRIMARY KEY(actor_id, operation_id),
  UNIQUE(clan_id, claim_day),
  UNIQUE(region_id, claimed_revision)
);
ALTER TABLE territory_clan_land_lab.regions ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_clan_land_lab.receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA territory_clan_land_lab FROM PUBLIC, anon, authenticated;

-- No production map markers seeded. These are separate lab IDs.
INSERT INTO territory_clan_land_lab.regions(region_id)
VALUES ('lab_north'), ('lab_pass'), ('lab_watch');

CREATE FUNCTION territory_clan_land_lab.claim_neutral(
  p_operation uuid, p_region text, p_expected bigint
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_clan uuid;
  v_role text;
  v_region territory_clan_land_lab.regions%ROWTYPE;
  v_receipt territory_clan_land_lab.receipts%ROWTYPE;
  v_day date := (now() AT TIME ZONE 'UTC')::date;
BEGIN
  IF v_actor IS NULL OR p_operation IS NULL OR p_region IS NULL
      OR p_expected IS NULL OR p_expected < 0 THEN
    RAISE EXCEPTION 'land_bad_request';
  END IF;

  -- Existing RPCs acquire player/clan/member locks in inconsistent orders.
  -- Never wait for another legacy row while holding a legacy row lock; fail closed with retryable 55P03.
  -- The exception subtransaction releases any partial legacy lock acquisition.
  BEGIN
    SELECT m.clan_id, m.role INTO v_clan, v_role
      FROM public.clan_members m WHERE m.player_id = v_actor FOR UPDATE NOWAIT;
    IF NOT FOUND OR v_role NOT IN ('leader','deputy') THEN
      RAISE EXCEPTION 'land_permission';
    END IF;
    PERFORM 1 FROM public.players p WHERE p.id = v_actor AND NOT p.banned FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
    PERFORM 1 FROM public.clans c WHERE c.id = v_clan FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'land_retry' USING ERRCODE = '55P03';
  END;

  SELECT * INTO v_receipt FROM territory_clan_land_lab.receipts
    WHERE actor_id = v_actor AND operation_id = p_operation;
  IF FOUND THEN
    IF v_receipt.clan_id <> v_clan OR v_receipt.region_id <> p_region
      OR v_receipt.expected_revision <> p_expected THEN
      RAISE EXCEPTION 'land_operation_conflict';
    END IF;
    RETURN jsonb_build_object('region_id',v_receipt.region_id,
      'owner_clan_id',v_receipt.clan_id,'revision',v_receipt.claimed_revision,'operation_id',p_operation);
  END IF;

  SELECT * INTO v_region FROM territory_clan_land_lab.regions
    WHERE region_id = p_region FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_unknown_region'; END IF;
  IF v_region.revision <> p_expected THEN RAISE EXCEPTION 'land_stale_revision'; END IF;
  IF v_region.owner_clan_id IS NOT NULL THEN
    -- Same owner, orphan and expired shields are still never neutral.
    IF v_region.owner_clan_id <> v_clan AND
      EXISTS (SELECT 1 FROM public.clans WHERE id = v_region.owner_clan_id) AND
      v_region.protected_until > clock_timestamp() THEN
      RAISE EXCEPTION 'land_protected';
    END IF;
    RAISE EXCEPTION 'land_not_neutral';
  END IF;
  IF EXISTS (SELECT 1 FROM territory_clan_land_lab.receipts WHERE clan_id = v_clan AND claim_day = v_day) THEN
    RAISE EXCEPTION 'land_daily_limit';
  END IF;

  -- Proposed lab protection: precisely 24 hours, from successful server write.
  -- Replays return above, before any write, so cannot extend the protection.
  UPDATE territory_clan_land_lab.regions SET owner_clan_id = v_clan, revision = revision + 1,
    protected_until = clock_timestamp() + interval '24 hours'
    WHERE region_id = p_region;
  INSERT INTO territory_clan_land_lab.receipts(actor_id,operation_id,clan_id,region_id,
      expected_revision,claimed_revision,claim_day)
    VALUES(v_actor,p_operation,v_clan,p_region,p_expected,p_expected+1,v_day);
  RETURN jsonb_build_object('region_id',p_region,'owner_clan_id',v_clan,
    'revision',p_expected+1,'operation_id',p_operation);
END $$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.claim_neutral(uuid,text,bigint) FROM PUBLIC, anon, authenticated;
-- Read-only snapshot; no caller-supplied clan or player identifier.
-- STABLE uses a single statement snapshot for membership and ownership.
CREATE FUNCTION territory_clan_land_lab.ownership_snapshot()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $land_snapshot$
DECLARE
  v_clan uuid;
  v_result jsonb;
BEGIN
  SELECT m.clan_id INTO v_clan
    FROM public.clan_members m
    JOIN public.players p ON p.id = m.player_id AND NOT p.banned
    JOIN public.clans c ON c.id = m.clan_id
    WHERE m.player_id = auth.uid();
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'region_id', r.region_id, 'revision', r.revision,
    'status', CASE
      WHEN r.owner_clan_id IS NULL THEN 'neutral'
      WHEN c.id IS NULL THEN 'unavailable'
      WHEN c.id = v_clan THEN 'own'
      ELSE 'other'
    END,
    'owner_name', c.name, 'owner_tag', c.tag,
    'protection', CASE
      WHEN c.id IS NULL THEN 'none'
      WHEN r.protected_until > statement_timestamp() THEN 'active'
      ELSE 'expired'
    END,
    'protected_until_ms', CASE WHEN c.id IS NOT NULL
      THEN (extract(epoch FROM r.protected_until) * 1000)::bigint ELSE NULL END
  ) ORDER BY r.region_id), '[]'::jsonb) INTO v_result
  FROM territory_clan_land_lab.regions r
  LEFT JOIN public.clans c ON c.id = r.owner_clan_id;
  RETURN v_result;
END $land_snapshot$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.ownership_snapshot() FROM PUBLIC, anon, authenticated;
COMMIT;
