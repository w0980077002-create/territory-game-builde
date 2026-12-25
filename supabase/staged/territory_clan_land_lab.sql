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
  state text NOT NULL CHECK (state IN ('pending','bound','expired','settled','cancelled')),
  accepted_by uuid,
  accepted_at timestamptz,
  started_by_deadline boolean NOT NULL DEFAULT false,
  next_attempt_at timestamptz,
  start_block_reason text CHECK (start_block_reason IN ('land_match_busy','land_rating_mismatch','land_not_contestable','land_stale_revision','land_protected','land_allied','land_permission','land_start_window_closed')),
  war_id bigint UNIQUE,
  war_started_at timestamptz,
  war_ends_at timestamptz,
  outcome text CHECK (outcome IN ('captured','defended','draw','stale','orphan','cancelled')),
  finished_at timestamptz,
  result_revision bigint,
  result_owner_clan_id uuid,
  result_protected_until timestamptz,
  CHECK (attacker_clan_id <> defender_clan_id),
  CHECK ((accepted_by IS NULL) = (accepted_at IS NULL)),
  CHECK ((war_id IS NULL AND war_started_at IS NULL AND war_ends_at IS NULL)
    OR (war_id IS NOT NULL AND war_started_at IS NOT NULL AND war_ends_at IS NOT NULL AND war_ends_at > war_started_at AND (accepted_at IS NOT NULL OR started_by_deadline))),
  CHECK (NOT started_by_deadline OR (war_id IS NOT NULL AND war_started_at >= expires_at)),
  CHECK ((state IN ('bound','settled') AND war_id IS NOT NULL) OR state = 'cancelled'
    OR (state IN ('pending','expired') AND war_id IS NULL)),
  CHECK ((state = 'settled' AND outcome IN ('captured','defended','draw','stale','orphan') AND finished_at IS NOT NULL AND result_revision IS NOT NULL)
    OR (state = 'cancelled' AND outcome = 'cancelled' AND finished_at IS NOT NULL AND result_revision IS NULL AND result_owner_clan_id IS NULL AND result_protected_until IS NULL)
    OR (state IN ('pending','bound','expired') AND outcome IS NULL AND finished_at IS NULL AND result_revision IS NULL AND result_owner_clan_id IS NULL AND result_protected_until IS NULL))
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

-- Defender consent is explicit; only the current leader/deputy may accept.
CREATE FUNCTION territory_clan_land_lab.accept_contest(p_operation uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $land_accept$
DECLARE
  v_actor uuid := auth.uid();
  v_clan uuid;
  v_contest territory_clan_land_lab.contests%ROWTYPE;
  v_region territory_clan_land_lab.regions%ROWTYPE;
  v_now timestamptz;
BEGIN
  IF p_operation IS NULL OR v_actor IS NULL THEN RAISE EXCEPTION 'land_bad_request'; END IF;
  SELECT clan_id INTO v_clan FROM public.clan_members WHERE player_id = v_actor
    AND role IN ('leader','deputy') FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  PERFORM 1 FROM public.players WHERE id = v_actor AND NOT banned FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  PERFORM 1 FROM public.clans WHERE id = v_clan FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  SELECT * INTO v_contest FROM territory_clan_land_lab.contests WHERE operation_id = p_operation FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_contest.defender_clan_id <> v_clan THEN RAISE EXCEPTION 'land_permission'; END IF;
  IF v_contest.accepted_at IS NOT NULL AND v_contest.state IN ('pending','bound','settled') THEN RETURN p_operation; END IF;
  IF v_contest.state <> 'pending' THEN RAISE EXCEPTION 'land_contest_expired'; END IF;
  SELECT * INTO v_region FROM territory_clan_land_lab.regions WHERE region_id = v_contest.region_id FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_region.revision <> v_contest.expected_revision OR
    v_region.owner_clan_id IS DISTINCT FROM v_clan THEN RAISE EXCEPTION 'land_stale_revision'; END IF;
  v_now := clock_timestamp();
  IF v_contest.expires_at <= v_now THEN RAISE EXCEPTION 'land_contest_expired'; END IF;
  IF v_region.protected_until > v_now THEN RAISE EXCEPTION 'land_protected'; END IF;
  UPDATE territory_clan_land_lab.contests SET accepted_at = v_now,accepted_by = v_actor WHERE operation_id = p_operation;
  RETURN p_operation;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE = '55P03';
END $land_accept$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.accept_contest(uuid) FROM PUBLIC, anon, authenticated;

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
  IF v_contest.accepted_at IS NULL THEN RAISE EXCEPTION 'land_consent_required'; END IF;
  -- Validate both original captains again before binding.
  PERFORM 1 FROM public.clan_members WHERE player_id = v_contest.accepted_by
    AND clan_id = v_contest.defender_clan_id AND role IN ('leader','deputy') FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  PERFORM 1 FROM public.players WHERE id = v_contest.accepted_by AND NOT banned FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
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
    OR v_war.started_at < v_contest.accepted_at OR v_war.started_at < v_contest.opened_at OR v_war.started_at >= v_contest.expires_at
    OR v_war.started_at > v_now OR v_war.ends_at <= v_now OR v_war.ends_at <= v_war.started_at
    OR v_region.protected_until > v_war.started_at OR v_war.score_a <> 0 OR v_war.score_b <> 0
    OR EXISTS (SELECT 1 FROM public.clan_war_strikes WHERE war_id = p_war)
  THEN RAISE EXCEPTION 'land_war_mismatch'; END IF;
  UPDATE territory_clan_land_lab.contests SET state = 'bound',war_id = p_war, war_started_at = v_war.started_at, war_ends_at = v_war.ends_at WHERE operation_id = p_operation;
  RETURN p_war;
EXCEPTION
  WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE = '55P03';
  WHEN unique_violation THEN RAISE EXCEPTION 'land_war_already_bound';
END $land_bind$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.bind_contest_war(uuid,bigint) FROM PUBLIC, anon, authenticated;
-- Only a trusted lab matchmaking service can create the dedicated war.
-- Shares the legacy matchmaking advisory lock; never consumes ordinary signups.
CREATE FUNCTION territory_clan_land_lab.start_contest_war(p_operation uuid)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $land_start$
DECLARE
  v_contest territory_clan_land_lab.contests%ROWTYPE;
  v_a public.clans%ROWTYPE;
  v_b public.clans%ROWTYPE;
  v_now timestamptz;
  v_id bigint;
BEGIN
  IF NOT pg_try_advisory_xact_lock(174901,2) THEN RAISE EXCEPTION 'land_retry' USING ERRCODE = '55P03'; END IF;
  SELECT * INTO v_contest FROM territory_clan_land_lab.contests WHERE operation_id = p_operation FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_unknown_contest'; END IF;
  IF v_contest.state IN ('bound','settled') THEN RETURN v_contest.war_id; END IF;
  IF v_contest.state <> 'pending' OR v_contest.expires_at <= clock_timestamp() THEN RAISE EXCEPTION 'land_contest_expired'; END IF;
  IF v_contest.accepted_at IS NULL THEN RAISE EXCEPTION 'land_consent_required'; END IF;
  SELECT * INTO v_a FROM public.clans WHERE id = v_contest.attacker_clan_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_not_contestable'; END IF;
  SELECT * INTO v_b FROM public.clans WHERE id = v_contest.defender_clan_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_not_contestable'; END IF;
  IF least(v_a.rating,v_b.rating) < 100 OR greatest(v_a.rating,v_b.rating)::bigint > least(v_a.rating,v_b.rating)::bigint*2 THEN
    RAISE EXCEPTION 'land_rating_mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM public.clan_wars WHERE status = 'active'
    AND (clan_a IN (v_a.id,v_b.id) OR clan_b IN (v_a.id,v_b.id))) OR
    EXISTS (SELECT 1 FROM public.clan_war_signups WHERE clan_id IN (v_a.id,v_b.id)) THEN
    RAISE EXCEPTION 'land_match_busy';
  END IF;
  v_now := clock_timestamp();
  -- Only this disposable lab path writes a new legacy war row; bind in same
  -- transaction, rollback the insert on any permission/revision/expiry failure.
  INSERT INTO public.clan_wars(war_key,clan_a,clan_b,clan_a_name,clan_b_name,started_at,ends_at)
    VALUES(to_char(v_now AT TIME ZONE 'UTC','IYYY-"W"IW'),v_a.id,v_b.id,v_a.name,v_b.name,v_now,v_now+interval '24 hours')
    RETURNING id INTO v_id;
  RETURN territory_clan_land_lab.bind_contest_war(p_operation,v_id);
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE = '55P03';
END $land_start$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.start_contest_war(uuid) FROM PUBLIC, anon, authenticated;

-- The terminal contest row is the immutable replay receipt. No player rewards.
CREATE FUNCTION territory_clan_land_lab.contest_receipt(p_row territory_clan_land_lab.contests)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = ''
AS $land_receipt$
  SELECT jsonb_build_object('operation_id',p_row.operation_id,'war_id',p_row.war_id,
    'outcome',p_row.outcome,'region_id',p_row.region_id,'revision',p_row.result_revision,
    'owner_clan_id',p_row.result_owner_clan_id,'protected_until_ms',(extract(epoch FROM p_row.result_protected_until)*1000)::bigint,
    'finished_ms',(extract(epoch FROM p_row.finished_at)*1000)::bigint);
$land_receipt$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.contest_receipt(territory_clan_land_lab.contests) FROM PUBLIC, anon, authenticated;

-- Only the trusted resolver may settle; never accepts a caller's winner/score.
CREATE FUNCTION territory_clan_land_lab.settle_contest(p_operation uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $land_settle$
DECLARE
  v_contest territory_clan_land_lab.contests%ROWTYPE;
  v_war public.clan_wars%ROWTYPE;
  v_region territory_clan_land_lab.regions%ROWTYPE;
  v_winner uuid;
  v_score_a numeric;
  v_score_b numeric;
  v_invalid bigint;
  v_count integer;
  v_now timestamptz;
  v_outcome text;
BEGIN
  SELECT * INTO v_contest FROM territory_clan_land_lab.contests WHERE operation_id = p_operation;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_unknown_contest'; END IF;
  IF v_contest.state IN ('settled','cancelled') THEN RETURN territory_clan_land_lab.contest_receipt(v_contest); END IF;
  IF v_contest.state <> 'bound' THEN RAISE EXCEPTION 'land_contest_not_bound'; END IF;
  SELECT * INTO v_war FROM public.clan_wars WHERE id = v_contest.war_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_unknown_war'; END IF;
  SELECT * INTO v_contest FROM territory_clan_land_lab.contests WHERE operation_id = p_operation FOR UPDATE NOWAIT;
  IF v_contest.state IN ('settled','cancelled') THEN RETURN territory_clan_land_lab.contest_receipt(v_contest); END IF;
  IF v_contest.state <> 'bound' OR v_contest.war_id <> v_war.id THEN RAISE EXCEPTION 'land_contest_not_bound'; END IF;
  IF v_war.status <> 'resolved' OR v_war.resolved_at IS NULL OR v_war.resolved_at < v_war.ends_at OR
    v_war.resolved_at > clock_timestamp() OR v_war.ends_at > clock_timestamp() THEN RAISE EXCEPTION 'land_war_unresolved'; END IF;
  IF NOT ((v_war.clan_a = v_contest.attacker_clan_id AND v_war.clan_b = v_contest.defender_clan_id)
    OR (v_war.clan_b = v_contest.attacker_clan_id AND v_war.clan_a = v_contest.defender_clan_id))
    OR v_war.started_at <> v_contest.war_started_at OR v_war.ends_at <> v_contest.war_ends_at
    THEN RAISE EXCEPTION 'land_war_mismatch'; END IF;
  SELECT coalesce(sum(score) FILTER (WHERE clan_id = v_war.clan_a),0),
    coalesce(sum(score) FILTER (WHERE clan_id = v_war.clan_b),0),
    count(*) FILTER (WHERE clan_id NOT IN (v_war.clan_a,v_war.clan_b) OR score <= 0
      OR created_at < v_war.started_at OR created_at > v_war.ends_at)
  INTO v_score_a,v_score_b,v_invalid FROM public.clan_war_strikes WHERE war_id = v_war.id;
  v_winner := CASE WHEN v_score_a > v_score_b THEN v_war.clan_a WHEN v_score_b > v_score_a THEN v_war.clan_b ELSE NULL END;
  IF v_invalid <> 0 OR v_score_a <> v_war.score_a OR v_score_b <> v_war.score_b OR v_winner IS DISTINCT FROM v_war.winner
    THEN RAISE EXCEPTION 'land_war_score_mismatch'; END IF;
  PERFORM 1 FROM public.clans WHERE id IN (v_contest.attacker_clan_id,v_contest.defender_clan_id) ORDER BY id FOR UPDATE NOWAIT;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  SELECT * INTO v_region FROM territory_clan_land_lab.regions WHERE region_id = v_contest.region_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_unknown_region'; END IF;
  v_now := clock_timestamp();
  IF v_count <> 2 THEN v_outcome := 'orphan';
  ELSIF v_region.revision <> v_contest.expected_revision OR v_region.owner_clan_id IS DISTINCT FROM v_contest.defender_clan_id
    OR v_region.protected_until > v_contest.war_started_at THEN v_outcome := 'stale';
  ELSIF v_winner IS NULL THEN v_outcome := 'draw';
  ELSIF v_winner = v_contest.defender_clan_id THEN v_outcome := 'defended';
  ELSE
    v_outcome := 'captured';
    UPDATE territory_clan_land_lab.regions SET owner_clan_id = v_contest.attacker_clan_id,
      revision = revision + 1, protected_until = v_now + interval '24 hours'
      WHERE region_id = v_contest.region_id RETURNING * INTO v_region;
  END IF;
  UPDATE territory_clan_land_lab.contests SET state = 'settled',outcome = v_outcome,finished_at = v_now,
    result_revision = v_region.revision,result_owner_clan_id = v_region.owner_clan_id,
    result_protected_until = v_region.protected_until WHERE operation_id = p_operation RETURNING * INTO v_contest;
  RETURN territory_clan_land_lab.contest_receipt(v_contest);
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE = '55P03';
END $land_settle$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.settle_contest(uuid) FROM PUBLIC, anon, authenticated;

-- Trusted cleanup: expired pending or cancelled/missing bound war. Never
-- cancel an active or resolved war merely because the reservation expired.
CREATE FUNCTION territory_clan_land_lab.cancel_contest(p_operation uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $land_cancel$
DECLARE
  v_contest territory_clan_land_lab.contests%ROWTYPE;
  v_war public.clan_wars%ROWTYPE;
  v_war_id bigint;
BEGIN
  SELECT * INTO v_contest FROM territory_clan_land_lab.contests WHERE operation_id = p_operation;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_unknown_contest'; END IF;
  IF v_contest.state IN ('settled','cancelled') THEN RETURN territory_clan_land_lab.contest_receipt(v_contest); END IF;
  v_war_id := v_contest.war_id;
  IF v_war_id IS NOT NULL THEN
    SELECT * INTO v_war FROM public.clan_wars WHERE id = v_war_id FOR UPDATE NOWAIT;
    IF FOUND AND v_war.status <> 'cancelled' THEN RAISE EXCEPTION 'land_war_not_cancelled'; END IF;
  END IF;
  SELECT * INTO v_contest FROM territory_clan_land_lab.contests WHERE operation_id = p_operation FOR UPDATE NOWAIT;
  IF v_contest.state IN ('settled','cancelled') THEN RETURN territory_clan_land_lab.contest_receipt(v_contest); END IF;
  IF v_contest.war_id IS DISTINCT FROM v_war_id THEN RAISE EXCEPTION 'land_retry' USING ERRCODE = '55P03'; END IF;
  IF v_war_id IS NULL AND (v_contest.state NOT IN ('pending','expired') OR v_contest.expires_at > clock_timestamp())
    THEN RAISE EXCEPTION 'land_contest_not_expired'; END IF;
  UPDATE territory_clan_land_lab.contests SET state = 'cancelled',outcome = 'cancelled',finished_at = clock_timestamp()
    WHERE operation_id = p_operation RETURNING * INTO v_contest;
  RETURN territory_clan_land_lab.contest_receipt(v_contest);
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE = '55P03';
END $land_cancel$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.cancel_contest(uuid) FROM PUBLIC, anon, authenticated;
-- Participant-only read model: no actor IDs, no private receipts exposed.
CREATE FUNCTION territory_clan_land_lab.contest_snapshot()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $land_history$
DECLARE v_clan uuid; v_result jsonb;
BEGIN
  SELECT m.clan_id INTO v_clan FROM public.clan_members m
    JOIN public.players p ON p.id=m.player_id AND NOT p.banned
    JOIN public.clans c ON c.id=m.clan_id WHERE m.player_id=auth.uid();
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',v.operation_id,'region_id',v.region_id,
    'side',CASE WHEN v.attacker_clan_id=v_clan THEN 'attacker' ELSE 'defender' END,
    'state',CASE WHEN v.state='pending' AND v.expires_at<=statement_timestamp() THEN 'expired' ELSE v.state END,
    'accepted',v.accepted_at IS NOT NULL,'opponent_name',c.name,'opponent_tag',c.tag,
    'outcome',v.outcome,'opened_ms',(extract(epoch FROM v.opened_at)*1000)::bigint)
    ORDER BY (v.state IN ('pending','bound')) DESC,v.opened_at DESC,v.operation_id), '[]'::jsonb)
    INTO v_result
    FROM (SELECT * FROM territory_clan_land_lab.contests WHERE v_clan IN (attacker_clan_id,defender_clan_id)
      ORDER BY (state IN ('pending','bound')) DESC,opened_at DESC,operation_id LIMIT 20) v
    LEFT JOIN public.clans c ON c.id=CASE WHEN v.attacker_clan_id=v_clan THEN v.defender_clan_id ELSE v.attacker_clan_id END;
  RETURN v_result;
END $land_history$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.contest_snapshot() FROM PUBLIC, anon, authenticated;
COMMIT;
