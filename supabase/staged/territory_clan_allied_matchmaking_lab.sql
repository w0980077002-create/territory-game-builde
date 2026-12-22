-- DISPOSABLE PG17 LAB ONLY. Not a migration/production patch.
-- Source: final staged install's clan_war_signup, only candidate exclusion.
BEGIN;
DO $lab_only$
BEGIN
  IF current_database()<>'territory_clan_land_ci' OR to_regclass('territory_clan_land_lab.alliances') IS NULL
    THEN RAISE EXCEPTION 'lab_only'; END IF;
END $lab_only$;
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
IF EXISTS (SELECT 1 FROM clan_wars w WHERE (w.clan_a = p_clan OR w.clan_b = p_clan) AND w.status = 'active') THEN
RAISE EXCEPTION 'clan_war_active';
END IF;
v_key := to_char(now(), 'IYYY-"W"IW');
PERFORM clan_war_resolve_if_done();
SELECT s.clan_id, s.rating, opponent.name INTO v_opp
FROM clan_war_signups s JOIN clans opponent ON opponent.id = s.clan_id
WHERE s.clan_id <> p_clan AND s.war_key = v_key
AND s.rating BETWEEN greatest(100, (c.rating / 2)::int) AND (c.rating * 2)
AND NOT EXISTS (SELECT 1 FROM clan_wars w2 WHERE (w2.clan_a = s.clan_id OR w2.clan_b = s.clan_id) AND w2.status = 'active')
AND NOT EXISTS (SELECT 1 FROM territory_clan_land_lab.alliances a WHERE a.state='active'
  AND a.clan_low=least(s.clan_id,p_clan) AND a.clan_high=greatest(s.clan_id,p_clan))
ORDER BY abs(s.rating - c.rating), s.created_at LIMIT 1;
IF v_opp IS NOT NULL THEN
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
