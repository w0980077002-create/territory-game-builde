-- Presentation of the live raid. Existing attack, settlement and claim functions
-- remain the authority for all state changes and reward eligibility.
BEGIN;
CREATE FUNCTION territory_private.winter_marathon_display_rank_2026(
  p_day date, p_viewer uuid
) RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
  WITH ranked AS (
    SELECT row_number() OVER (ORDER BY h.damage DESC,h.last_hit_at,h.player_id) AS rank,
      left(coalesce(nullif(p.display_name,''),'Герой'),32) AS name,
      h.damage,h.player_id=p_viewer AS mine,h.hits>=5 AS eligible,
      CASE WHEN p.photo_url ~ '^https://[a-zA-Z0-9]' THEN left(p.photo_url,1500) END AS photo,
      p.game_state->>'appearance' AS appearance
    FROM (
      SELECT d.player_id,d.damage,d.hits,d.last_hit_at
      FROM territory_private.winter_marathon_days_2026 d WHERE d.day=p_day
      UNION ALL
      SELECT w.player_id,w.damage,w.hits,w.recent_hits[cardinality(w.recent_hits)]
      FROM territory_private.winter_marathon_players_2026 w WHERE p_day IS NULL
    ) h
    JOIN territory_private.winter_marathon_players_2026 w USING (player_id)
    JOIN public.players p ON p.id=h.player_id
    WHERE NOT w.automated AND NOT coalesce(p.banned,false)
      AND NOT EXISTS (SELECT 1 FROM territory_private.owner_test_bots_v1 b WHERE b.player_id=h.player_id)
  )
  SELECT jsonb_build_object(
    'top',coalesce(jsonb_agg(to_jsonb(r) ORDER BY rank) FILTER (WHERE rank<=20),'[]'::jsonb),
    'mine',(jsonb_agg(to_jsonb(r)) FILTER (WHERE mine))->0
  ) FROM ranked r;
$$;

CREATE FUNCTION public.territory_winter_marathon_presentation_v1()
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
    'claimedSources',(SELECT coalesce(jsonb_agg(source ORDER BY source),'[]'::jsonb)
      FROM territory_private.winter_marathon_rewards_2026 WHERE player_id=v_uid AND claimed_at IS NOT NULL)
  );
END;
$$;

REVOKE ALL ON FUNCTION territory_private.winter_marathon_display_rank_2026(date,uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.territory_winter_marathon_presentation_v1()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.territory_winter_marathon_presentation_v1() TO authenticated;
COMMIT;
