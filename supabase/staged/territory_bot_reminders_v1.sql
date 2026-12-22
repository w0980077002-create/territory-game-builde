-- DRAFT only. Opt-in bot reminders. Reads player rows, never writes them.
BEGIN;
CREATE TABLE territory_private.bot_reminders_v1 (
  player_id uuid PRIMARY KEY REFERENCES public.players(id) ON DELETE CASCADE,
  enabled boolean NOT NULL,
  lang text NOT NULL CHECK (lang IN ('ru','en')),
  utc_offset integer NOT NULL CHECK (utc_offset BETWEEN -720 AND 840),
  last_sent timestamptz,
  unanswered integer NOT NULL DEFAULT 0
);
ALTER TABLE territory_private.bot_reminders_v1 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON territory_private.bot_reminders_v1 FROM PUBLIC,anon,authenticated,service_role;

-- No row means no consent. The Edge function authenticates the account.
CREATE FUNCTION public.territory_bot_reminders_v1(
  action text, account uuid, p_lang text, p_offset integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE tg bigint;
BEGIN
  IF action IS NULL OR action NOT IN ('status','on','off') THEN RAISE EXCEPTION 'invalid_action'; END IF;
  SELECT telegram_id INTO tg FROM public.players WHERE id=account AND NOT coalesce(banned,false) AND telegram_id>0;
  IF NOT FOUND THEN RETURN jsonb_build_object('state','unavailable'); END IF;
  IF action='on' THEN
    INSERT INTO territory_private.bot_reminders_v1(player_id,enabled,lang,utc_offset)
      VALUES(account,true,p_lang,p_offset)
      ON CONFLICT (player_id) DO UPDATE SET enabled=true,lang=excluded.lang,utc_offset=excluded.utc_offset,unanswered=0;
  ELSIF action='off' THEN
    UPDATE territory_private.bot_reminders_v1 SET enabled=false WHERE player_id=account;
  END IF;
  RETURN jsonb_build_object('telegram_id',tg,'state',CASE WHEN EXISTS (
    SELECT FROM territory_private.bot_reminders_v1 WHERE player_id=account AND enabled) THEN 'on' ELSE 'off' END);
END $$;

-- Marks each reminder before it is sent, so a crash or a parallel run can only
-- lose a message, never repeat it. Limits: 10:00-20:59 local time, one message
-- per 20 hours, three in a row without the player returning.
CREATE FUNCTION public.territory_bot_reminders_claim_v1(p_limit integer, p_now timestamptz DEFAULT clock_timestamp())
RETURNS TABLE(account uuid, telegram_id bigint, lang text, kind text)
LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
  WITH seen AS (
    SELECT r.player_id, p.telegram_id AS tg, p.updated_at, p.energy, p.max_energy,
      greatest(p.updated_at,coalesce(p.last_seen_at,p.updated_at)) AS at,
      CASE WHEN p.game_state->>'lastEnergyAt' ~ '^[0-9]{13}$'
        THEN to_timestamp((p.game_state->>'lastEnergyAt')::bigint/1000.0) END AS energy_at
    FROM territory_private.bot_reminders_v1 r JOIN public.players p ON p.id=r.player_id
    WHERE r.enabled AND NOT coalesce(p.banned,false) AND p.telegram_id>0
  ), ready AS (
    SELECT player_id, tg, at, CASE
      WHEN energy<max_energy AND energy_at+(max_energy-energy)*interval '5 minutes'<=p_now THEN 'energy'
      -- No save since 00:00 UTC, so today's gift cannot have been claimed.
      WHEN (updated_at AT TIME ZONE 'UTC')::date<(p_now AT TIME ZONE 'UTC')::date THEN 'gift'
    END AS kind FROM seen
  ), due AS (
    SELECT r.player_id, s.tg, s.at, s.kind
    FROM territory_private.bot_reminders_v1 r JOIN ready s USING(player_id)
    WHERE r.enabled AND s.kind IS NOT NULL AND s.at<p_now-interval '3 hours'
      AND (r.last_sent IS NULL OR r.last_sent<=p_now-interval '20 hours')
      AND (r.unanswered<3 OR s.at>r.last_sent)
      AND extract(hour FROM (p_now AT TIME ZONE 'UTC')+r.utc_offset*interval '1 minute') BETWEEN 10 AND 20
    ORDER BY r.last_sent NULLS FIRST, r.player_id
    LIMIT greatest(0,least(p_limit,50)) FOR UPDATE OF r SKIP LOCKED
  )
  UPDATE territory_private.bot_reminders_v1 r SET last_sent=p_now,
    unanswered=CASE WHEN r.last_sent IS NULL OR due.at>r.last_sent THEN 1 ELSE r.unanswered+1 END
  FROM due WHERE r.player_id=due.player_id
  RETURNING r.player_id, due.tg, r.lang, due.kind
$$;
REVOKE ALL ON FUNCTION public.territory_bot_reminders_v1(text,uuid,text,integer) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.territory_bot_reminders_claim_v1(integer,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.territory_bot_reminders_v1(text,uuid,text,integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.territory_bot_reminders_claim_v1(integer,timestamptz) TO service_role;
COMMIT;
