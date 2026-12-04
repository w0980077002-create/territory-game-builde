-- Keep the existing rollover compatible with pg_safeupdate without disabling its protection.
-- Replace the function only: no season rollover is invoked by applying this patch.
CREATE OR REPLACE FUNCTION public.clan_season_ensure()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_current record; v_top record;
BEGIN
PERFORM pg_advisory_xact_lock(174901, 1);
SELECT * INTO v_current FROM clan_seasons ORDER BY id DESC LIMIT 1;
IF NOT FOUND THEN
INSERT INTO clan_seasons(id, started_at, ends_at) SELECT COALESCE(max(id), 0) + 1, now(), now() + interval '30 days' FROM clan_seasons;
RETURN;
END IF;
IF now() < v_current.ends_at THEN RETURN; END IF;
FOR v_top IN
SELECT id, name, tag, rating,
row_number() OVER (ORDER BY rating DESC, level DESC, id) AS rk
FROM clans ORDER BY rating DESC, level DESC, id LIMIT 50
LOOP
INSERT INTO clan_season_archive(season, clan_id, rank, medal, name, tag, rating)
VALUES (v_current.id, v_top.id, v_top.rk,
CASE WHEN v_top.rk <= 3 THEN 4 - v_top.rk ELSE 0 END,
v_top.name, v_top.tag, v_top.rating);
END LOOP;
UPDATE clans SET season_medal = CASE WHEN s.rk = 1 THEN 3 WHEN s.rk = 2 THEN 2 WHEN s.rk = 3 THEN 1 ELSE 0 END
FROM (
SELECT id AS clan_id, row_number() OVER (ORDER BY rating DESC, level DESC, id) AS rk
FROM clans ORDER BY rating DESC, level DESC, id LIMIT 50
) s WHERE s.clan_id = clans.id;
UPDATE clans SET rating = 1000 WHERE rating IS DISTINCT FROM 1000;
INSERT INTO clan_seasons(id, started_at, ends_at) SELECT COALESCE(max(id), 0) + 1, now(), now() + interval '30 days' FROM clan_seasons;
UPDATE clan_seasons SET archived = true WHERE id = v_current.id;
END $function$;
