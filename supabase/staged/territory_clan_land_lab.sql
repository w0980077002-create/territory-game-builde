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
-- Phase 2B.6: lab-only stake reservation; DOES NOT create or resolve a war.
CREATE TABLE territory_clan_land_lab.contests (
  operation_id uuid PRIMARY KEY,
  actor_id uuid NOT NULL,
  attacker_clan_id uuid NOT NULL,
  defender_clan_id uuid NOT NULL,
  region_id text NOT NULL REFERENCES territory_clan_land_lab.regions(region_id),
  expected_revision bigint NOT NULL CHECK (expected_revision > 0),
  opened_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > opened_at),
  state text NOT NULL CHECK (state IN ('pending','bound','expired')),
  war_id bigint UNIQUE,
  CHECK (attacker_clan_id <> defender_clan_id),
  CHECK ((state = 'bound' AND war_id IS NOT NULL) OR (state <> 'bound' AND war_id IS NULL))
);
CREATE UNIQUE INDEX contests_one_region ON territory_clan_land_lab.contests(region_id)
WHERE state IN ('pending','bound');
ALTER TABLE territory_clan_land_lab.contests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE territory_clan_land_lab.contests FROM PUBLIC, anon, authenticated;

CREATE FUNCTION territory_clan_land_lab.open_contest(p_operation uuid, p_region text, p_expected bigint)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $land_open$
DECLARE
  v_actor uuid := auth.uid();
  v_clan uuid;
  v_role text;
  v_now timestamptz;
  v_region territory_clan_land_lab.regions%ROWTYPE;
  v_old territory_clan_land_lab.contests%ROWTYPE;
BEGIN
  IF v_actor IS NULL OR p_operation IS NULL OR p_region IS NULL OR p_expected IS NULL OR p_expected <= 0 THEN
    RAISE EXCEPTION 'land_bad_request';
  END IF;
  SELECT m.clan_id, m.role INTO v_clan, v_role FROM public.clan_members m
    WHERE m.player_id = v_actor FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_role NOT IN ('leader','deputy') THEN RAISE EXCEPTION 'land_permission'; END IF;
  PERFORM 1 FROM public.players WHERE id = v_actor AND NOT banned FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  PERFORM 1 FROM public.clans WHERE id = v_clan FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  SELECT * INTO v_old FROM territory_clan_land_lab.contests WHERE operation_id = p_operation;
  IF FOUND THEN
    IF v_old.actor_id <> v_actor OR v_old.attacker_clan_id <> v_clan OR
      v_old.region_id <> p_region OR v_old.expected_revision <> p_expected THEN
      RAISE EXCEPTION 'land_operation_conflict';
    END IF;
    RETURN v_old.operation_id;
  END IF;

  SELECT * INTO v_region FROM territory_clan_land_lab.regions WHERE region_id = p_region FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_unknown_region'; END IF;
  IF v_region.revision <> p_expected THEN RAISE EXCEPTION 'land_stale_revision'; END IF;
  IF v_region.owner_clan_id IS NULL OR v_region.owner_clan_id = v_clan THEN RAISE EXCEPTION 'land_not_contestable'; END IF;
  PERFORM 1 FROM public.clans WHERE id = v_region.owner_clan_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_not_contestable'; END IF;
  v_now := clock_timestamp();
  IF v_region.protected_until > v_now THEN RAISE EXCEPTION 'land_protected'; END IF;
  PERFORM 1 FROM territory_clan_land_lab.contests WHERE region_id = p_region
    AND state = 'pending' AND expires_at <= v_now FOR UPDATE NOWAIT;
  UPDATE territory_clan_land_lab.contests SET state = 'expired'
    WHERE region_id = p_region AND state = 'pending' AND expires_at <= v_now;
  IF EXISTS (SELECT 1 FROM territory_clan_land_lab.contests
    WHERE region_id = p_region AND state IN ('pending','bound')) THEN RAISE EXCEPTION 'land_contest_busy'; END IF;
  INSERT INTO territory_clan_land_lab.contests(operation_id,actor_id,attacker_clan_id,
    defender_clan_id,region_id,expected_revision,opened_at,expires_at,state)
  VALUES(p_operation,v_actor,v_clan,v_region.owner_clan_id,p_region,p_expected,v_now,v_now+interval '15 minutes','pending');
  RETURN p_operation;
EXCEPTION
  WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE = '55P03';
  WHEN unique_violation THEN RAISE EXCEPTION 'land_contest_busy';
END $land_open$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.open_contest(uuid,text,bigint) FROM PUBLIC, anon, authenticated;

-- Trusted matchmaking callback only. No authenticated grants, not called by live signup.
-- A new active, untouched war must start AFTER the reservation and before expiry.
CREATE FUNCTION territory_clan_land_lab.bind_contest_war(p_operation uuid, p_war bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $land_bind$
DECLARE
  v_contest territory_clan_land_lab.contests%ROWTYPE;
  v_war public.clan_wars%ROWTYPE;
  v_region territory_clan_land_lab.regions%ROWTYPE;
  v_now timestamptz;
  v_count integer;
BEGIN
  IF p_operation IS NULL OR p_war IS NULL THEN RAISE EXCEPTION 'land_bad_request'; END IF;
  SELECT * INTO v_war FROM public.clan_wars WHERE id = p_war FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_unknown_war'; END IF;
  SELECT * INTO v_contest FROM territory_clan_land_lab.contests WHERE operation_id = p_operation FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_unknown_contest'; END IF;
  IF v_contest.state = 'bound' THEN
    IF v_contest.war_id <> p_war THEN RAISE EXCEPTION 'land_operation_conflict'; END IF;
    RETURN p_war;
  END IF;
  IF v_contest.state <> 'pending' OR v_contest.expires_at <= clock_timestamp() THEN RAISE EXCEPTION 'land_contest_expired'; END IF;
  -- Validate the reservation's original actor again before binding.
  PERFORM 1 FROM public.clan_members WHERE player_id = v_contest.actor_id
    AND clan_id = v_contest.attacker_clan_id AND role IN ('leader','deputy') FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  PERFORM 1 FROM public.players WHERE id = v_contest.actor_id AND NOT banned FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  PERFORM 1 FROM public.clans WHERE id IN (v_contest.attacker_clan_id,v_contest.defender_clan_id)
    ORDER BY id FOR UPDATE NOWAIT;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 2 THEN RAISE EXCEPTION 'land_not_contestable'; END IF;
  SELECT * INTO v_region FROM territory_clan_land_lab.regions
    WHERE region_id = v_contest.region_id FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_region.revision <> v_contest.expected_revision OR
    v_region.owner_clan_id IS DISTINCT FROM v_contest.defender_clan_id THEN RAISE EXCEPTION 'land_stale_revision'; END IF;
  v_now := clock_timestamp();
  IF v_contest.expires_at <= v_now THEN RAISE EXCEPTION 'land_contest_expired'; END IF;
  IF NOT ((v_war.clan_a = v_contest.attacker_clan_id AND v_war.clan_b = v_contest.defender_clan_id)
    OR (v_war.clan_b = v_contest.attacker_clan_id AND v_war.clan_a = v_contest.defender_clan_id))
    OR v_war.status <> 'active' OR v_war.winner IS NOT NULL OR v_war.resolved_at IS NOT NULL
    OR v_war.started_at < v_contest.opened_at OR v_war.started_at >= v_contest.expires_at
    OR v_war.started_at > v_now OR v_war.ends_at <= v_now OR v_war.ends_at <= v_war.started_at
    OR v_region.protected_until > v_war.started_at OR v_war.score_a <> 0 OR v_war.score_b <> 0
    OR EXISTS (SELECT 1 FROM public.clan_war_strikes WHERE war_id = p_war)
  THEN RAISE EXCEPTION 'land_war_mismatch'; END IF;
  UPDATE territory_clan_land_lab.contests SET state = 'bound',war_id = p_war WHERE operation_id = p_operation;
  RETURN p_war;
EXCEPTION
  WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE = '55P03';
  WHEN unique_violation THEN RAISE EXCEPTION 'land_war_already_bound';
END $land_bind$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.bind_contest_war(uuid,bigint) FROM PUBLIC, anon, authenticated;
COMMIT;
