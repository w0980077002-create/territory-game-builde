-- Winter marathon testers rank like Mortarion's: owner-enabled testers (admin «Боты» →
-- «Морозный титан — автоучастие») stand in the public daily/overall rankings with real players.
-- They keep their places, so players below them move down, and they never receive rank,
-- medal or attendance rewards. Collective rewards already exclude them. Owner-approved 2026-12-01.
BEGIN;
SET LOCAL lock_timeout = '4s';

CREATE OR REPLACE FUNCTION territory_private.winter_marathon_ranks_2026(p_day date)
RETURNS TABLE(place bigint, player_id uuid, name text, damage bigint, hits bigint)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT row_number() OVER (ORDER BY s.damage DESC,s.last_hit_at,s.player_id),
    s.player_id,left(coalesce(nullif(p.display_name,''),'Герой'),32),s.damage,s.hits
  FROM (
    SELECT d.player_id,d.damage,d.hits::bigint,d.last_hit_at
    FROM territory_private.winter_marathon_days_2026 d WHERE d.day=p_day AND d.hits>=5
    UNION ALL
    SELECT d.player_id,d.damage,d.hits::bigint,d.recent_hits[cardinality(d.recent_hits)]
    FROM territory_private.winter_marathon_players_2026 d WHERE p_day IS NULL AND d.hits>=5
  ) s
  JOIN public.players p ON p.id=s.player_id
  JOIN territory_private.winter_marathon_players_2026 w ON w.player_id=s.player_id
  WHERE NOT coalesce(p.banned,false)
  ORDER BY s.damage DESC,s.last_hit_at,s.player_id;
$$;

CREATE OR REPLACE FUNCTION territory_private.winter_marathon_display_rank_2026(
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
    WHERE NOT coalesce(p.banned,false)
  )
  SELECT jsonb_build_object(
    'top',coalesce(jsonb_agg(to_jsonb(r) ORDER BY rank) FILTER (WHERE rank<=20),'[]'::jsonb),
    'mine',(jsonb_agg(to_jsonb(r)) FILTER (WHERE mine))->0
  ) FROM ranked r;
$$;

CREATE OR REPLACE FUNCTION territory_private.winter_marathon_close_period_2026(p_day date)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_period text := coalesce(to_char(p_day,'YYYY-MM-DD'),'final');
BEGIN
  WITH ranked AS MATERIALIZED (
    SELECT * FROM territory_private.winter_marathon_ranks_2026(p_day)
  ), paid AS (
    -- Testers keep their places (as with Mortarion) but never receive rewards.
    SELECT r.* FROM ranked r
    WHERE NOT EXISTS (SELECT 1 FROM territory_private.owner_test_bots_v1 b WHERE b.player_id=r.player_id)
      AND NOT EXISTS (SELECT 1 FROM territory_private.winter_marathon_players_2026 w WHERE w.player_id=r.player_id AND w.automated)
  ), closed_period AS (
    INSERT INTO territory_private.winter_marathon_results_2026(period,leaders)
    SELECT v_period, coalesce(jsonb_agg(jsonb_build_object(
      'rank',place,'name',name,'damage',damage,'hits',hits) ORDER BY place)
      FILTER (WHERE place<=20),'[]'::jsonb)
    FROM ranked
    ON CONFLICT DO NOTHING
    RETURNING period
  )
  INSERT INTO territory_private.winter_marathon_rewards_2026(player_id,source,bundle,place)
  SELECT r.player_id,c.period,territory_private.winter_marathon_rank_bundle_2026(
    r.place,CASE WHEN p_day IS NULL THEN 3 ELSE 1 END),
    CASE WHEN r.place<=20 THEN r.place::integer END
  FROM paid r CROSS JOIN closed_period c
  WHERE p_day IS NOT NULL OR r.place<=20

  UNION ALL

  SELECT r.player_id,'medal',territory_private.winter_marathon_bundle_2026(),NULL
  FROM paid r CROSS JOIN closed_period
  WHERE p_day IS NULL AND r.place>20

  UNION ALL

  SELECT r.player_id,'attendance:'||a.days::text,
    territory_private.winter_marathon_rank_bundle_2026(NULL,a.days),NULL
  FROM paid r CROSS JOIN closed_period
  CROSS JOIN LATERAL (
    SELECT count(*)::integer AS days FROM territory_private.winter_marathon_days_2026 h
    WHERE h.player_id=r.player_id AND h.day<=p_day AND h.hits>=5
  ) a
  WHERE p_day IS NOT NULL AND a.days IN (3,5,7,10,14)
  ON CONFLICT DO NOTHING;
END;
$$;

-- The separate «outside the standings» list is no longer needed: testers are in the rankings.
CREATE OR REPLACE FUNCTION territory_private.winter_marathon_tester_damage_2026(p_day date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$ SELECT '[]'::jsonb $$;

COMMIT;
