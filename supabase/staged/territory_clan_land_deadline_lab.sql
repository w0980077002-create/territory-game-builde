-- ISOLATED LAB ONLY. Apply after territory_clan_land_lab.sql and expansion/matcher lab, not a migration.
-- 25.12: defender can accept early, otherwise the server processes deadline. No fake consent.
BEGIN;
CREATE OR REPLACE FUNCTION territory_clan_land_lab.open_contest(p_operation uuid, p_region text, p_expected bigint)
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
  -- Due requests are reserved for the worker, never silently superseded.
  IF EXISTS (SELECT 1 FROM territory_clan_land_lab.contests
    WHERE region_id = p_region AND state IN ('pending','bound')) THEN RAISE EXCEPTION 'land_contest_busy'; END IF;
  -- Both clan rows are locked: concurrent outgoing/incoming quotas serialize.
  IF EXISTS (SELECT 1 FROM territory_clan_land_lab.contests WHERE state IN ('pending','bound')
      AND (attacker_clan_id = v_clan OR defender_clan_id = v_region.owner_clan_id)) THEN
    RAISE EXCEPTION 'land_contest_limit';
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
  IF v_now >= v_contest.expires_at + interval '24 hours' THEN RAISE EXCEPTION 'land_start_window_closed'; END IF;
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
  IF EXISTS (SELECT 1 FROM public.clan_wars WHERE status = 'active'
    AND (clan_a IN (v_a.id,v_b.id) OR clan_b IN (v_a.id,v_b.id))) OR
    EXISTS (SELECT 1 FROM public.clan_war_signups WHERE clan_id IN (v_a.id,v_b.id)) THEN
    RAISE EXCEPTION 'land_match_busy';
  END IF;
  -- Verify current ownership, captain and shield before either path.
  SELECT * INTO v_region FROM territory_clan_land_lab.regions WHERE region_id=v_contest.region_id FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_region.revision <> v_contest.expected_revision OR
     v_region.owner_clan_id IS DISTINCT FROM v_contest.defender_clan_id THEN
    RAISE EXCEPTION 'land_stale_revision';
  END IF;
  PERFORM 1 FROM public.clan_members WHERE player_id=v_contest.actor_id
    AND clan_id=v_contest.attacker_clan_id AND role IN ('leader','deputy') FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  PERFORM 1 FROM public.players WHERE id=v_contest.actor_id AND NOT banned FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  v_now := clock_timestamp();
  IF v_now >= v_contest.expires_at + interval '24 hours' THEN RAISE EXCEPTION 'land_start_window_closed'; END IF;
  IF v_region.protected_until > v_now THEN RAISE EXCEPTION 'land_protected'; END IF;
  v_auto := v_now >= v_contest.expires_at;
  -- Deadline path is atomic and does not fabricate a defender's consent.
  -- The same legacy lock excludes ordinary matchmaking; no signup consumed.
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
  IF v_war_id IS NULL AND (v_contest.state NOT IN ('pending','expired') OR (v_contest.state='pending' AND v_contest.expires_at + interval '24 hours' > clock_timestamp()))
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
-- Retry busy matchmaking at 15-minute intervals for at most 24 hours after deadline.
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
  IF v_now < v_row.expires_at + interval '24 hours' AND v_row.next_attempt_at > v_now THEN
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
    IF v_error='land_match_busy' AND clock_timestamp() < v_row.expires_at + interval '24 hours' THEN
      UPDATE territory_clan_land_lab.contests SET next_attempt_at=least(clock_timestamp()+interval '15 minutes',expires_at+interval '24 hours'),
        start_block_reason=v_error WHERE operation_id=p_operation RETURNING * INTO v_row;
      RETURN jsonb_build_object('operation_id',p_operation,'state','retry','reason',v_error,'retry_after_ms',(extract(epoch FROM v_row.next_attempt_at)*1000)::bigint);
    END IF;
    IF v_error NOT IN ('land_match_busy','land_rating_mismatch','land_not_contestable','land_stale_revision','land_protected','land_allied','land_permission','land_start_window_closed') THEN RAISE; END IF;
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
    AND (next_attempt_at IS NULL OR next_attempt_at<=v_now OR expires_at+interval '24 hours'<=v_now)
    ORDER BY expires_at,operation_id LIMIT p_limit LOOP
    v_results:=v_results||jsonb_build_array(territory_clan_land_lab.process_contest(v_op));
  END LOOP;
  RETURN v_results;
END $land_batch$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.process_due_contests(integer) FROM PUBLIC,anon,authenticated;
COMMIT;
