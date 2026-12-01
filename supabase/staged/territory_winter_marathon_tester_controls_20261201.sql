BEGIN;
SET LOCAL lock_timeout = '4s';
ALTER TABLE territory_private.owner_test_bots_v1
  ADD COLUMN auto_winter_marathon boolean NOT NULL DEFAULT false;

-- The owner-authenticated admin Edge Function is the only client of this API.
CREATE FUNCTION public.territory_admin_winter_tester_auto_v1(p_slot smallint, p_enabled boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_enabled boolean;
BEGIN
  IF p_slot IS NULL OR p_slot NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'invalid_winter_tester_slot';
  END IF;
  IF p_enabled IS NULL THEN
    SELECT auto_winter_marathon INTO v_enabled
    FROM territory_private.owner_test_bots_v1 WHERE slot=p_slot;
  ELSE
    -- The same row is held for the duration of a scheduled strike. Once an
    -- OFF response is confirmed, later ticks cannot select this tester.
    UPDATE territory_private.owner_test_bots_v1 SET auto_winter_marathon=p_enabled
    WHERE slot=p_slot RETURNING auto_winter_marathon INTO v_enabled;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'winter_tester_not_found'; END IF;
  RETURN jsonb_build_object('slot',p_slot,'enabled',v_enabled);
END;
$$;
REVOKE ALL ON FUNCTION public.territory_admin_winter_tester_auto_v1(smallint,boolean)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.territory_admin_winter_tester_auto_v1(smallint,boolean) TO service_role;

CREATE OR REPLACE FUNCTION territory_private.winter_marathon_tick_2026()
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  e territory_private.winter_marathon_2026%ROWTYPE;
  b record;
  v_now timestamptz;
  v_reason text;
BEGIN
  SELECT * INTO STRICT e FROM territory_private.winter_marathon_2026 WHERE id FOR UPDATE;
  v_now := clock_timestamp();
  IF e.starts_at IS NULL OR v_now<e.starts_at OR e.finished_at IS NOT NULL THEN RETURN; END IF;
  PERFORM territory_private.winter_marathon_settle_2026(v_now);
  IF v_now>=e.ends_at OR e.hp=0 THEN RETURN; END IF;
  FOR b IN SELECT player_id FROM territory_private.owner_test_bots_v1
    WHERE slot BETWEEN 1 AND 10 AND auto_winter_marathon ORDER BY slot FOR UPDATE SKIP LOCKED
  LOOP
    BEGIN
      PERFORM territory_private.winter_marathon_hit_2026(b.player_id);
    EXCEPTION WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_reason = MESSAGE_TEXT;
      IF v_reason='winter_marathon_closed' THEN EXIT; END IF;
      IF v_reason NOT IN ('winter_marathon_hourly_limit','winter_marathon_cooldown','winter_marathon_player_unavailable')
        THEN RAISE; END IF;
    END;
  END LOOP;
END;
$$;
-- An explicitly labelled result list with no impact on player positions,
-- tie breakers, recorded standings, gifts or last-hit eligibility.
CREATE FUNCTION territory_private.winter_marathon_tester_damage_2026(p_day date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'slot', b.slot,'name',left(coalesce(nullif(p.display_name,''),'Тестер'),32),
    'damage',coalesce(d.damage,w.damage)
  ) ORDER BY coalesce(d.damage,w.damage) DESC,b.slot),'[]'::jsonb)
  FROM territory_private.owner_test_bots_v1 b
  JOIN public.players p ON p.id=b.player_id
  JOIN territory_private.winter_marathon_players_2026 w ON w.player_id=b.player_id
  LEFT JOIN territory_private.winter_marathon_days_2026 d ON d.player_id=b.player_id AND d.day=p_day
  WHERE (p_day IS NULL OR d.player_id IS NOT NULL) AND NOT coalesce(p.banned,false);
$$;
REVOKE ALL ON FUNCTION territory_private.winter_marathon_tester_damage_2026(date)
  FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.territory_winter_marathon_presentation_v1()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_state jsonb;
  v_event territory_private.winter_marathon_2026%ROWTYPE;
  v_day date;
BEGIN
  -- Reuse the raid's authenticated player checks and authoritative timers.
  v_state := public.territory_winter_marathon_state_v1();
  IF NOT (v_state->>'visible')::boolean THEN RETURN v_state; END IF;
  SELECT * INTO STRICT v_event FROM territory_private.winter_marathon_2026 WHERE id;
  v_day := (
    least(statement_timestamp(),coalesce(v_event.finished_at,v_event.ends_at),
      v_event.ends_at-interval '1 microsecond') AT TIME ZONE 'Europe/Kyiv'
  )::date;
  RETURN v_state || jsonb_build_object(
    'visualDaily',territory_private.winter_marathon_display_rank_2026(v_day,v_uid),
    'visualOverall',territory_private.winter_marathon_display_rank_2026(NULL,v_uid),
    'automatedDaily',territory_private.winter_marathon_tester_damage_2026(v_day),
    'automatedOverall',territory_private.winter_marathon_tester_damage_2026(NULL),
    'claimedSources',(SELECT coalesce(jsonb_agg(source ORDER BY source),'[]'::jsonb)
      FROM territory_private.winter_marathon_rewards_2026 WHERE player_id=v_uid AND claimed_at IS NOT NULL)
  );
END;
$$;

COMMIT;
