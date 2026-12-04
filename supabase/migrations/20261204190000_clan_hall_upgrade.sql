-- #565: Keep the clan-level requirement and apply the Hall cap only to other buildings.
CREATE OR REPLACE FUNCTION public.clan_building_upgrade(p_clan uuid, p_key text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_uid uuid := auth.uid(); v_role text; b jsonb; c clans%ROWTYPE;
v_lvl int; v_gold int; v_pts int; v_min int;
BEGIN
IF NOT EXISTS (SELECT 1 FROM public.players WHERE id = auth.uid() AND NOT banned) THEN RAISE EXCEPTION 'clan_login_required'; END IF;
IF v_uid IS NULL OR p_key IS NULL THEN RAISE EXCEPTION 'clan_login_required'; END IF;
IF p_key NOT IN ('hall','forge','library','treasury','tower','heroes') THEN RAISE EXCEPTION 'clan_bad_building'; END IF;
SELECT role INTO v_role FROM clan_members WHERE clan_id = p_clan AND player_id = v_uid;
IF v_role IS NULL OR v_role NOT IN ('leader','deputy') THEN RAISE EXCEPTION 'clan_no_permission'; END IF;
PERFORM clan_building_collect(p_clan);
SELECT * INTO c FROM clans WHERE id = p_clan FOR UPDATE;
IF NOT FOUND THEN RAISE EXCEPTION 'clan_not_found'; END IF;
b := c.buildings;
IF b->p_key ? 'until' THEN RAISE EXCEPTION 'clan_building_busy'; END IF;
v_lvl := COALESCE((b->p_key->>'lvl')::int, 0);
IF v_lvl >= 10 THEN RAISE EXCEPTION 'clan_building_max'; END IF;
v_min := CASE WHEN p_key = 'hall' THEN v_lvl ELSE COALESCE((b->'hall'->>'lvl')::int, 1) END;
IF c.level < v_min THEN RAISE EXCEPTION 'clan_building_locked'; END IF;
IF p_key <> 'hall' AND v_lvl >= v_min THEN RAISE EXCEPTION 'clan_building_locked'; END IF;
v_gold := (v_lvl + 1) * 800;
v_pts := (v_lvl + 1) * 20;
IF c.treasury_gold < v_gold OR c.treasury_points < v_pts THEN RAISE EXCEPTION 'clan_treasury_low'; END IF;
UPDATE clans SET
treasury_gold = treasury_gold - v_gold, treasury_points = treasury_points - v_pts,
buildings = jsonb_set(b, ARRAY[p_key,'until'], to_jsonb(now() + ((v_lvl + 1) * 10) * interval '1 minute')),
updated_at = now()
WHERE id = p_clan;
INSERT INTO clan_treasury_log(clan_id, player_id, kind, gold, points, note)
VALUES (p_clan, v_uid, 'spend', -v_gold, -v_pts, p_key);
PERFORM clan_event(p_clan, 'build', 'building_started:' || p_key);
END $function$;
