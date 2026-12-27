-- ISOLATED LAB ONLY. Apply after territory_clan_land_lab.sql and expansion/matcher lab, not a migration.
-- 25.12: defender can accept early, otherwise the server processes deadline. No fake consent.
BEGIN;
DO $deadline_lab_only$
BEGIN
  IF current_database()<>'territory_clan_land_ci'
    OR to_regclass('territory_clan_land_lab.alliances') IS NULL
    THEN RAISE EXCEPTION 'lab_only'; END IF;
END $deadline_lab_only$;

-- Used under the shared legacy matchmaking advisory lock, not an API.
CREATE FUNCTION territory_clan_land_lab.has_due_contest(p_clan uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=''
AS $land_due$
  SELECT EXISTS (SELECT 1 FROM territory_clan_land_lab.contests
    WHERE state='pending' AND expires_at<=clock_timestamp()
      AND p_clan IN (attacker_clan_id,defender_clan_id));
$land_due$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.has_due_contest(uuid) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION territory_clan_land_lab.open_contest(p_operation uuid, p_region text, p_expected bigint)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $land_open$
DECLARE
  v_actor uuid := auth.uid();
  v_clan uuid;
  v_role text;
  v_rating integer;
  v_defender_rating integer;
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
  SELECT rating INTO v_rating FROM public.clans WHERE id = v_clan FOR UPDATE NOWAIT;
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
  SELECT rating INTO v_defender_rating FROM public.clans WHERE id = v_region.owner_clan_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_not_contestable'; END IF;
  v_now := clock_timestamp();
  IF v_region.protected_until > v_now THEN RAISE EXCEPTION 'land_protected'; END IF;
  -- Due requests are reserved for the worker, never silently superseded.
  IF EXISTS (SELECT 1 FROM territory_clan_land_lab.contests
    WHERE region_id = p_region AND state IN ('pending','bound')) THEN RAISE EXCEPTION 'land_contest_busy'; END IF;
  -- Reject ineligible challenges before they can reserve another clan's slot.
  IF least(v_rating,v_defender_rating)<100
    OR greatest(v_rating,v_defender_rating)::bigint>least(v_rating,v_defender_rating)::bigint*2 THEN
    RAISE EXCEPTION 'land_rating_mismatch';
  END IF;
  -- Both clan rows are locked: quota and unordered-pair cooldown serialize.
  IF EXISTS (SELECT 1 FROM territory_clan_land_lab.contests WHERE state IN ('pending','bound')
      AND (attacker_clan_id=v_clan OR (
        least(attacker_clan_id,defender_clan_id)=least(v_clan,v_region.owner_clan_id)
        AND greatest(attacker_clan_id,defender_clan_id)=greatest(v_clan,v_region.owner_clan_id))))
    OR (SELECT count(*) FROM territory_clan_land_lab.contests
      WHERE defender_clan_id=v_region.owner_clan_id AND state IN ('pending','bound'))>=3 THEN
    RAISE EXCEPTION 'land_contest_limit';
  END IF;
  IF EXISTS (SELECT 1 FROM territory_clan_land_lab.contests WHERE state='cancelled'
      AND finished_at>v_now-interval '24 hours'
      AND least(attacker_clan_id,defender_clan_id)=least(v_clan,v_region.owner_clan_id)
      AND greatest(attacker_clan_id,defender_clan_id)=greatest(v_clan,v_region.owner_clan_id)) THEN
    RAISE EXCEPTION 'land_pair_cooldown';
  END IF;
  INSERT INTO territory_clan_land_lab.contests(operation_id,actor_id,attacker_clan_id,
    defender_clan_id,region_id,expected_revision,opened_at,expires_at,state)
  VALUES(p_operation,v_actor,v_clan,v_region.owner_clan_id,p_region,p_expected,v_now,v_now+interval '24 hours','pending');
  RETURN p_operation;
EXCEPTION
  WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE = '55P03';
  WHEN unique_violation THEN RAISE EXCEPTION 'land_contest_busy';
END $land_open$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.open_contest(uuid,text,bigint) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION territory_clan_land_lab.start_contest_war(p_operation uuid)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $land_start$
DECLARE
  v_contest territory_clan_land_lab.contests%ROWTYPE;
  v_a public.clans%ROWTYPE;
  v_b public.clans%ROWTYPE;
  v_now timestamptz;
  v_id bigint;
  v_auto boolean;
  v_region territory_clan_land_lab.regions%ROWTYPE;
BEGIN
  IF NOT pg_try_advisory_xact_lock(174901,2) THEN RAISE EXCEPTION 'land_retry' USING ERRCODE = '55P03'; END IF;
  SELECT * INTO v_contest FROM territory_clan_land_lab.contests WHERE operation_id = p_operation FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_unknown_contest'; END IF;
  IF v_contest.state IN ('bound','settled') THEN RETURN v_contest.war_id; END IF;
  IF v_contest.state <> 'pending' THEN RAISE EXCEPTION 'land_contest_expired'; END IF;
  v_now := clock_timestamp();
  IF v_contest.accepted_at IS NULL AND v_now < v_contest.expires_at THEN RAISE EXCEPTION 'land_consent_required'; END IF;
  IF v_contest.next_attempt_at > v_now THEN RAISE EXCEPTION 'land_start_deferred'; END IF;
  SELECT * INTO v_a FROM public.clans WHERE id = v_contest.attacker_clan_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_not_contestable'; END IF;
  SELECT * INTO v_b FROM public.clans WHERE id = v_contest.defender_clan_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_not_contestable'; END IF;
  IF EXISTS (SELECT 1 FROM territory_clan_land_lab.alliances WHERE state='active'
    AND clan_low=least(v_a.id,v_b.id) AND clan_high=greatest(v_a.id,v_b.id)) THEN
    RAISE EXCEPTION 'land_allied';
  END IF;
  IF least(v_a.rating,v_b.rating) < 100 OR greatest(v_a.rating,v_b.rating)::bigint > least(v_a.rating,v_b.rating)::bigint*2 THEN
    RAISE EXCEPTION 'land_rating_mismatch';
  END IF;
  -- Verify current ownership, captain and shield before either path.
  SELECT * INTO v_region FROM territory_clan_land_lab.regions WHERE region_id=v_contest.region_id FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_region.revision <> v_contest.expected_revision OR
     v_region.owner_clan_id IS DISTINCT FROM v_contest.defender_clan_id THEN
    RAISE EXCEPTION 'land_stale_revision';
  END IF;
  v_now := clock_timestamp();
  IF v_region.protected_until > v_now THEN RAISE EXCEPTION 'land_protected'; END IF;
  v_auto := v_now >= v_contest.expires_at;
  -- At deadline the clan owns the challenge. Early consent still requires
  -- the original captain. Never mistake lock contention for a missing captain.
  PERFORM 1 FROM public.clan_members m
    JOIN public.players p ON p.id=m.player_id AND NOT p.banned
    WHERE m.clan_id=v_a.id AND m.role IN ('leader','deputy')
      AND (v_auto OR m.player_id=v_contest.actor_id)
    ORDER BY m.player_id LIMIT 1 FOR UPDATE OF m,p NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  -- A valid due land war waits for the actual active war, not for an
  -- ordinary signup or a time window. Oldest due challenge wins shared slots.
  IF EXISTS (SELECT 1 FROM public.clan_wars WHERE status='active'
      AND (clan_a IN (v_a.id,v_b.id) OR clan_b IN (v_a.id,v_b.id)))
    OR EXISTS (SELECT 1 FROM territory_clan_land_lab.contests c
      WHERE c.state='pending' AND c.operation_id<>p_operation AND c.expires_at<=v_now
        AND (c.attacker_clan_id IN(v_a.id,v_b.id) OR c.defender_clan_id IN(v_a.id,v_b.id))
        AND (NOT v_auto OR (c.expires_at,c.operation_id)<(v_contest.expires_at,v_contest.operation_id)))
    OR (NOT v_auto AND EXISTS (SELECT 1 FROM public.clan_war_signups WHERE clan_id IN(v_a.id,v_b.id))) THEN
    RAISE EXCEPTION 'land_match_busy';
  END IF;
  -- A deadline start atomically preempts only its two stale ordinary signups.
  -- No transfer, no edits to existing wars; rollback restores both rows on failure.
  IF v_auto THEN DELETE FROM public.clan_war_signups WHERE clan_id IN(v_a.id,v_b.id); END IF;
  INSERT INTO public.clan_wars(war_key,clan_a,clan_b,clan_a_name,clan_b_name,started_at,ends_at)
    VALUES(to_char(v_now AT TIME ZONE 'UTC','IYYY-"W"IW'),v_a.id,v_b.id,v_a.name,v_b.name,v_now,v_now+interval '24 hours')
    RETURNING id INTO v_id;
  IF NOT v_auto THEN
    -- Existing explicit-consent callback still checks both captains and war.
    v_id:=territory_clan_land_lab.bind_contest_war(p_operation,v_id);
    UPDATE territory_clan_land_lab.contests SET next_attempt_at=NULL,start_block_reason=NULL WHERE operation_id=p_operation;
    RETURN v_id;
  END IF;
  UPDATE territory_clan_land_lab.contests SET state='bound',war_id=v_id,war_started_at=v_now,
    war_ends_at=v_now+interval '24 hours',started_by_deadline=true,next_attempt_at=NULL,start_block_reason=NULL
    WHERE operation_id=p_operation;
  RETURN v_id;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE = '55P03';
END $land_start$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.start_contest_war(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION territory_clan_land_lab.cancel_contest(p_operation uuid)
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
  IF v_war_id IS NULL AND v_contest.state<>'expired'
    THEN RAISE EXCEPTION 'land_contest_not_expired'; END IF;
  UPDATE territory_clan_land_lab.contests SET state = 'cancelled',outcome = 'cancelled',finished_at = clock_timestamp()
    WHERE operation_id = p_operation RETURNING * INTO v_contest;
  RETURN territory_clan_land_lab.contest_receipt(v_contest);
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE = '55P03';
END $land_cancel$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.cancel_contest(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION territory_clan_land_lab.contest_snapshot()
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
    'state',v.state,
    'deadline_ms',(extract(epoch FROM v.expires_at)*1000)::bigint,
    'retry_after_ms',(extract(epoch FROM v.next_attempt_at)*1000)::bigint,
    'started_by_deadline',v.started_by_deadline,'start_block_reason',v.start_block_reason,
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

-- Trusted per-operation worker. Only the disposable lab owner may execute.
-- Retry an in-flight war / older due challenge at 15-minute intervals until it is resolved.
-- Other business failures are terminal with no land or war write.
CREATE FUNCTION territory_clan_land_lab.process_contest(p_operation uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $land_process$
DECLARE v_row territory_clan_land_lab.contests%ROWTYPE; v_now timestamptz; v_id bigint; v_error text;
BEGIN
  IF p_operation IS NULL THEN RAISE EXCEPTION 'land_bad_request'; END IF;
  IF NOT pg_try_advisory_xact_lock(174901,2) THEN
    RETURN jsonb_build_object('operation_id',p_operation,'state','retry','reason','land_retry');
  END IF;
  SELECT * INTO v_row FROM territory_clan_land_lab.contests WHERE operation_id=p_operation FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_unknown_contest'; END IF;
  IF v_row.state <> 'pending' THEN
    RETURN jsonb_build_object('operation_id',p_operation,'state',v_row.state,'war_id',v_row.war_id,'reason',v_row.start_block_reason);
  END IF;
  v_now := clock_timestamp();
  IF v_row.accepted_at IS NULL AND v_now < v_row.expires_at THEN
    RETURN jsonb_build_object('operation_id',p_operation,'state','waiting');
  END IF;
  IF v_row.next_attempt_at > v_now THEN
    RETURN jsonb_build_object('operation_id',p_operation,'state','retry','reason',v_row.start_block_reason,'retry_after_ms',(extract(epoch FROM v_row.next_attempt_at)*1000)::bigint);
  END IF;
  BEGIN
    v_id:=territory_clan_land_lab.start_contest_war(p_operation);
    UPDATE territory_clan_land_lab.contests SET next_attempt_at=NULL,start_block_reason=NULL WHERE operation_id=p_operation;
    RETURN jsonb_build_object('operation_id',p_operation,'state','bound','war_id',v_id);
  EXCEPTION WHEN lock_not_available THEN
    -- A lock-only failure is not a game decision. Try at next worker tick.
    RETURN jsonb_build_object('operation_id',p_operation,'state','retry','reason','land_retry');
  WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_error = MESSAGE_TEXT;
    -- An explicitly accepted request whose defender captain changed before the
    -- deadline remains eligible for the automatic path, not cancelled early.
    IF v_error='land_permission' AND v_row.accepted_at IS NOT NULL AND clock_timestamp()<v_row.expires_at THEN
      UPDATE territory_clan_land_lab.contests SET next_attempt_at=expires_at,start_block_reason=v_error
        WHERE operation_id=p_operation RETURNING * INTO v_row;
      RETURN jsonb_build_object('operation_id',p_operation,'state','retry','reason',v_error,'retry_after_ms',(extract(epoch FROM v_row.next_attempt_at)*1000)::bigint);
    END IF;
    IF v_error IN ('land_contest_expired','land_start_deferred','land_consent_required') THEN
      -- A deadline crossing in the early bind path rolls the insert back.
      RETURN jsonb_build_object('operation_id',p_operation,'state','retry','reason',v_error);
    END IF;
    IF v_error='land_match_busy' THEN
      UPDATE territory_clan_land_lab.contests SET next_attempt_at=clock_timestamp()+interval '15 minutes',
        start_block_reason=v_error WHERE operation_id=p_operation RETURNING * INTO v_row;
      RETURN jsonb_build_object('operation_id',p_operation,'state','retry','reason',v_error,'retry_after_ms',(extract(epoch FROM v_row.next_attempt_at)*1000)::bigint);
    END IF;
    IF v_error NOT IN ('land_rating_mismatch','land_not_contestable','land_stale_revision','land_protected','land_allied','land_permission') THEN RAISE; END IF;
    UPDATE territory_clan_land_lab.contests SET state='cancelled',outcome='cancelled',finished_at=clock_timestamp(),
      next_attempt_at=NULL,start_block_reason=v_error WHERE operation_id=p_operation;
    RETURN jsonb_build_object('operation_id',p_operation,'state','cancelled','reason',v_error);
  END;
EXCEPTION WHEN lock_not_available THEN
  RETURN jsonb_build_object('operation_id',p_operation,'state','retry','reason','land_retry');
END $land_process$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.process_contest(uuid) FROM PUBLIC,anon,authenticated;

-- Bounded batch entry point for future server task; not installed as a cron.
CREATE FUNCTION territory_clan_land_lab.process_due_contests(p_limit integer DEFAULT 20)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $land_batch$
DECLARE v_op uuid; v_results jsonb:='[]'::jsonb; v_now timestamptz:=clock_timestamp();
BEGIN
  IF p_limit IS NULL OR p_limit<1 OR p_limit>50 THEN RAISE EXCEPTION 'land_bad_request'; END IF;
  IF NOT pg_try_advisory_xact_lock(174901,2) THEN RAISE EXCEPTION 'land_retry' USING ERRCODE='55P03'; END IF;
  FOR v_op IN SELECT operation_id FROM territory_clan_land_lab.contests WHERE state='pending'
    AND (accepted_at IS NOT NULL OR expires_at<=v_now)
    AND (next_attempt_at IS NULL OR next_attempt_at<=v_now)
    ORDER BY expires_at,operation_id LIMIT p_limit LOOP
    BEGIN
      v_results:=v_results||jsonb_build_array(territory_clan_land_lab.process_contest(v_op));
    EXCEPTION WHEN OTHERS THEN
      -- Per-record subtransaction rolls back a partial start and preserves
      -- the rest of the bounded batch. Log only SQLSTATE, not data/SQL text.
      RAISE WARNING 'land worker operation failed (SQLSTATE %)',SQLSTATE;
      v_results:=v_results||jsonb_build_array(jsonb_build_object('operation_id',v_op,'state','error','reason','land_worker_error'));
    END;
  END LOOP;
  RETURN v_results;
END $land_batch$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.process_due_contests(integer) FROM PUBLIC,anon,authenticated;

-- Same expansion routines, only all pending/bound claims retain their protection.
CREATE OR REPLACE FUNCTION territory_clan_land_lab.respond_alliance(p_op uuid,p_accept boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $ally_response$
DECLARE v_clan uuid:=territory_clan_land_lab.expansion_captain(); v_row territory_clan_land_lab.alliances%ROWTYPE; v_now timestamptz; v_other uuid; v_next text;
BEGIN
  IF p_op IS NULL OR p_accept IS NULL THEN RAISE EXCEPTION 'land_bad_request'; END IF;
  SELECT * INTO v_row FROM territory_clan_land_lab.alliances WHERE operation_id=p_op FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_clan NOT IN(v_row.clan_low,v_row.clan_high) OR v_clan=v_row.requester THEN RAISE EXCEPTION 'land_permission'; END IF;
  v_next:=CASE WHEN p_accept THEN 'active' ELSE 'rejected' END;
  IF v_row.state=v_next THEN RETURN v_next; END IF;
  v_now:=clock_timestamp();
  IF v_row.state<>'pending' OR v_row.expires_at<=v_now THEN RAISE EXCEPTION 'land_alliance_expired'; END IF;
  v_other:=v_row.requester;
  PERFORM 1 FROM public.clans WHERE id=v_other FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_unknown_clan'; END IF;
  IF p_accept THEN
    -- Serialize the acceptance check with existing ordinary matchmaking.
    IF NOT pg_try_advisory_xact_lock(174901,2) THEN RAISE EXCEPTION 'land_retry' USING ERRCODE='55P03'; END IF;
    IF EXISTS(SELECT 1 FROM public.clan_wars WHERE status='active' AND
      least(clan_a,clan_b)=v_row.clan_low AND greatest(clan_a,clan_b)=v_row.clan_high)
      OR EXISTS(SELECT 1 FROM territory_clan_land_lab.contests WHERE
        least(attacker_clan_id,defender_clan_id)=v_row.clan_low AND greatest(attacker_clan_id,defender_clan_id)=v_row.clan_high
        AND state IN ('pending','bound')) THEN RAISE EXCEPTION 'land_alliance_conflict'; END IF;
    IF (SELECT count(*) FROM territory_clan_land_lab.alliances a
      JOIN public.clans l ON l.id=a.clan_low JOIN public.clans h ON h.id=a.clan_high
      WHERE a.state='active' AND v_clan IN(a.clan_low,a.clan_high))>=2
      OR (SELECT count(*) FROM territory_clan_land_lab.alliances a
      JOIN public.clans l ON l.id=a.clan_low JOIN public.clans h ON h.id=a.clan_high
      WHERE a.state='active' AND v_other IN(a.clan_low,a.clan_high))>=2
      THEN RAISE EXCEPTION 'land_alliance_limit'; END IF;
  END IF;
  UPDATE territory_clan_land_lab.alliances SET state=v_next,changed_at=v_now WHERE operation_id=p_op;
  RETURN v_next;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE='55P03';
END $ally_response$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.respond_alliance(uuid,boolean) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION territory_clan_land_lab.begin_fortification(p_op uuid,p_region text,p_revision bigint)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $fort_begin$
DECLARE v_clan uuid:=territory_clan_land_lab.expansion_captain(); v_region territory_clan_land_lab.regions%ROWTYPE; v_old territory_clan_land_lab.fortification_builds%ROWTYPE; v_level int; v_now timestamptz;
BEGIN
  IF p_op IS NULL OR p_region IS NULL OR p_revision IS NULL OR p_revision<=0 THEN RAISE EXCEPTION 'land_bad_request'; END IF;
  SELECT * INTO v_old FROM territory_clan_land_lab.fortification_builds WHERE operation_id=p_op;
  IF FOUND THEN
    IF v_old.actor_id<>auth.uid() OR v_old.owner_clan_id<>v_clan OR v_old.region_id<>p_region
      OR v_old.ownership_revision<>p_revision THEN RAISE EXCEPTION 'land_operation_conflict'; END IF;
    RETURN p_op;
  END IF;
  SELECT * INTO v_region FROM territory_clan_land_lab.regions WHERE region_id=p_region FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_region.owner_clan_id IS DISTINCT FROM v_clan OR v_region.revision<>p_revision
    THEN RAISE EXCEPTION 'land_stale_revision'; END IF;
  v_now:=clock_timestamp();
  IF EXISTS(SELECT 1 FROM territory_clan_land_lab.contests WHERE region_id=p_region AND state IN ('pending','bound'))
    THEN RAISE EXCEPTION 'land_contest_busy'; END IF;
  IF EXISTS(SELECT 1 FROM territory_clan_land_lab.fortification_builds WHERE region_id=p_region AND ownership_revision=p_revision AND completed_at IS NULL)
    THEN RAISE EXCEPTION 'land_fort_busy'; END IF;
  SELECT coalesce(max(target_level),0)+1 INTO v_level FROM territory_clan_land_lab.fortification_builds
    WHERE region_id=p_region AND ownership_revision=p_revision AND completed_at IS NOT NULL;
  IF v_level>3 THEN RAISE EXCEPTION 'land_fort_max'; END IF;
  INSERT INTO territory_clan_land_lab.fortification_builds(operation_id,actor_id,region_id,owner_clan_id,ownership_revision,target_level,started_at,ready_at)
    VALUES(p_op,auth.uid(),p_region,v_clan,p_revision,v_level,v_now,v_now+interval '12 hours');
  RETURN p_op;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE='55P03';
WHEN unique_violation THEN RAISE EXCEPTION 'land_fort_busy';
END $fort_begin$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.begin_fortification(uuid,text,bigint) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION territory_clan_land_lab.complete_fortification(p_op uuid)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $fort_done$
DECLARE v_clan uuid:=territory_clan_land_lab.expansion_captain(); v_row territory_clan_land_lab.fortification_builds%ROWTYPE; v_region territory_clan_land_lab.regions%ROWTYPE; v_now timestamptz;
BEGIN
  SELECT * INTO v_row FROM territory_clan_land_lab.fortification_builds WHERE operation_id=p_op FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_row.owner_clan_id<>v_clan THEN RAISE EXCEPTION 'land_permission'; END IF;
  IF v_row.completed_at IS NOT NULL THEN RETURN v_row.target_level; END IF;
  SELECT * INTO v_region FROM territory_clan_land_lab.regions WHERE region_id=v_row.region_id FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_region.owner_clan_id IS DISTINCT FROM v_clan OR v_region.revision<>v_row.ownership_revision
    THEN RAISE EXCEPTION 'land_stale_revision'; END IF;
  v_now:=clock_timestamp();
  IF v_now<v_row.ready_at THEN RAISE EXCEPTION 'land_fort_not_ready'; END IF;
  IF EXISTS(SELECT 1 FROM territory_clan_land_lab.contests WHERE region_id=v_row.region_id AND state IN ('pending','bound'))
    THEN RAISE EXCEPTION 'land_contest_busy'; END IF;
  -- No currency/combat stat changes; one non-additive defense window per completed level.
  UPDATE territory_clan_land_lab.regions SET protected_until=greatest(protected_until,v_now+(v_row.target_level*6)*interval '1 hour')
    WHERE region_id=v_row.region_id;
  UPDATE territory_clan_land_lab.fortification_builds SET completed_at=v_now WHERE operation_id=p_op;
  RETURN v_row.target_level;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE='55P03';
END $fort_done$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.complete_fortification(uuid) FROM PUBLIC,anon,authenticated;

-- The legacy lab matcher retains its ally filter and all ordinary rules,
-- except a due land challenge reserves both parties before a new normal match.
CREATE OR REPLACE FUNCTION public.clan_war_signup(p_clan uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_uid uuid := auth.uid(); v_role text; c clans%ROWTYPE; v_key text;
v_opp record;
BEGIN
IF NOT EXISTS (SELECT 1 FROM public.players WHERE id = auth.uid() AND NOT banned) THEN RAISE EXCEPTION 'clan_login_required'; END IF;
IF v_uid IS NULL THEN RAISE EXCEPTION 'clan_login_required'; END IF;
-- Pairing must be atomic: two leaders must not consume the same waiting
-- opponent and create overlapping wars in concurrent Telegram requests.
PERFORM pg_advisory_xact_lock(174901, 2);
SELECT role INTO v_role FROM clan_members WHERE clan_id = p_clan AND player_id = v_uid;
IF v_role IS NULL OR v_role NOT IN ('leader','deputy','officer') THEN RAISE EXCEPTION 'clan_no_permission'; END IF;
SELECT * INTO c FROM clans WHERE id = p_clan;
IF NOT FOUND THEN RAISE EXCEPTION 'clan_not_found'; END IF;
IF territory_clan_land_lab.has_due_contest(p_clan) THEN RAISE EXCEPTION 'land_contest_due'; END IF;
IF EXISTS (SELECT 1 FROM clan_wars w WHERE (w.clan_a = p_clan OR w.clan_b = p_clan) AND w.status = 'active') THEN
RAISE EXCEPTION 'clan_war_active';
END IF;
v_key := to_char(now(), 'IYYY-"W"IW');
PERFORM clan_war_resolve_if_done();
SELECT s.clan_id, s.rating, opponent.name INTO v_opp
FROM clan_war_signups s JOIN clans opponent ON opponent.id = s.clan_id
WHERE s.clan_id <> p_clan AND s.war_key = v_key
AND NOT territory_clan_land_lab.has_due_contest(s.clan_id)
AND s.rating BETWEEN greatest(100, (c.rating / 2)::int) AND (c.rating * 2)
AND NOT EXISTS (SELECT 1 FROM clan_wars w2 WHERE (w2.clan_a = s.clan_id OR w2.clan_b = s.clan_id) AND w2.status = 'active')
AND NOT EXISTS (SELECT 1 FROM territory_clan_land_lab.alliances a WHERE a.state='active'
  AND a.clan_low=least(s.clan_id,p_clan) AND a.clan_high=greatest(s.clan_id,p_clan))
ORDER BY abs(s.rating - c.rating), s.created_at LIMIT 1;
IF territory_clan_land_lab.has_due_contest(p_clan) THEN RAISE EXCEPTION 'land_contest_due'; END IF;
IF v_opp IS NOT NULL THEN
IF territory_clan_land_lab.has_due_contest(v_opp.clan_id) THEN RAISE EXCEPTION 'land_contest_due'; END IF;
DELETE FROM clan_war_signups WHERE clan_id IN (p_clan, v_opp.clan_id);
INSERT INTO clan_wars(war_key, clan_a, clan_b, clan_a_name, clan_b_name, ends_at)
VALUES (v_key, p_clan, v_opp.clan_id, c.name, v_opp.name, now() + interval '24 hours');
PERFORM clan_event(p_clan, 'war', 'war_started');
PERFORM clan_event(v_opp.clan_id, 'war', 'war_started');
ELSE
INSERT INTO clan_war_signups(war_key, clan_id, rating) VALUES (v_key, p_clan, c.rating)
ON CONFLICT (clan_id) DO UPDATE SET rating = EXCLUDED.rating, created_at = now();
END IF;
END $function$;
REVOKE ALL ON FUNCTION public.clan_war_signup(uuid) FROM PUBLIC,anon,authenticated;
COMMIT;
