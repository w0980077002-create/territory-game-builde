-- STAGED ONLY: apply after territory_cave_video_v1.sql on an isolated DB.
-- Deliberate production approval required. Existing paid receipts and wallets
-- are retained unchanged; only future unsettled attempts use the new rule.
BEGIN;
CREATE OR REPLACE FUNCTION public.territory_cave_video_v1(
  action text, account uuid, zone_id text, attempt uuid, event_type text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  uid uuid:=account;
  ad territory_private.cave_video_v1%ROWTYPE;
  today date;
  used integer;
  stamp timestamptz;
BEGIN
  IF action='postback' THEN
    IF account IS NOT NULL OR event_type IS NULL OR event_type NOT IN ('valued','non_valued')
      THEN RAISE EXCEPTION 'invalid_event'; END IF;
    SELECT player_id INTO uid FROM territory_private.cave_video_v1 WHERE id=attempt AND zone=zone_id;
  ELSIF action IS NULL OR action NOT IN ('status','start','done','check','cancel') OR event_type IS NOT NULL
    THEN RAISE EXCEPTION 'invalid_action';
  END IF;
  -- Serialize both callbacks, device starts and debits on the same wallet.
  PERFORM 1 FROM territory_private.dark_stones_v1 d JOIN public.players p ON p.id=d.player_id
    WHERE d.player_id=uid AND NOT p.banned AND p.telegram_id>0 FOR UPDATE OF d;
  IF NOT FOUND THEN RETURN jsonb_build_object('state','unavailable'); END IF;
  stamp:=clock_timestamp();
  today:=(stamp AT TIME ZONE 'UTC')::date;
  SELECT count(*) INTO used FROM territory_private.cave_video_v1 WHERE player_id=uid AND paid_day=today;
  IF action IN ('start','status') THEN
    IF used>=3 THEN RETURN jsonb_build_object('state','limit'); END IF;
    SELECT * INTO ad FROM territory_private.cave_video_v1
      WHERE player_id=uid AND started>stamp-interval '10 minutes' AND NOT closed
        AND NOT (sdk_done AND network IS NOT DISTINCT FROM 'non_valued')
      ORDER BY started DESC LIMIT 1;
    IF FOUND THEN RETURN jsonb_build_object('state','pending'); END IF;
    IF action='status' THEN RETURN jsonb_build_object('state','ready','remaining',3-used); END IF;
    IF EXISTS (SELECT FROM territory_private.cave_video_v1 WHERE player_id=uid AND started>stamp-interval '10 seconds')
      THEN RETURN jsonb_build_object('state','cooldown'); END IF;
    INSERT INTO territory_private.cave_video_v1(player_id,zone) VALUES(uid,zone_id) RETURNING * INTO ad;
    RETURN jsonb_build_object('state','started','attempt',ad.id,'zone',ad.zone);
  END IF;
  SELECT * INTO ad FROM territory_private.cave_video_v1 WHERE id=attempt AND player_id=uid AND zone=zone_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('state','unavailable'); END IF;
  IF ad.paid_day IS NOT NULL THEN RETURN jsonb_build_object('state','paid'); END IF;
  IF ad.closed OR ad.started<=stamp-interval '10 minutes' THEN RETURN jsonb_build_object('state','expired'); END IF;
  IF action='check' THEN
    IF ad.sdk_done AND ad.network='non_valued' THEN RETURN jsonb_build_object('state','unpaid'); END IF;
    IF ad.sdk_done AND ad.network='valued' AND used>=3 THEN RETURN jsonb_build_object('state','limit'); END IF;
    RETURN jsonb_build_object('state','pending');
  END IF;
  IF action='cancel' AND NOT ad.sdk_done THEN
    UPDATE territory_private.cave_video_v1 SET closed=true WHERE id=attempt;
    RETURN jsonb_build_object('state','cancelled');
  END IF;
  UPDATE territory_private.cave_video_v1 SET sdk_done=sdk_done OR action='done',
    network=CASE WHEN event_type='valued' THEN 'valued' ELSE coalesce(network,event_type) END WHERE id=attempt RETURNING * INTO ad;
  -- A finished non-valued attempt is unpaid, does not block a new attempt,
  -- and remains eligible for a later valued callback during the existing window.
  -- Do not close it, debit the daily quota, or downgrade a valued event.
  IF ad.sdk_done AND ad.network='non_valued' THEN RETURN jsonb_build_object('state','unpaid'); END IF;
  IF NOT ad.sdk_done OR ad.network IS DISTINCT FROM 'valued' THEN
    RETURN jsonb_build_object('state','pending');
  END IF;
  IF used>=3 THEN RETURN jsonb_build_object('state','limit'); END IF;
  UPDATE territory_private.dark_stones_v1 SET balance=balance+1 WHERE player_id=uid;
  UPDATE territory_private.cave_video_v1 SET paid_day=today,closed=true WHERE id=attempt;
  RETURN jsonb_build_object('state','paid');
END $$;
REVOKE ALL ON FUNCTION public.territory_cave_video_v1(text,uuid,text,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.territory_cave_video_v1(text,uuid,text,uuid,text) TO service_role;
COMMIT;
