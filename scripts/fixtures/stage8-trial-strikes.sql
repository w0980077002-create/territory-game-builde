-- #466. Isolated debit-only window. No RPC, credits, floor progression or
-- import of balances from saves. Trusted setup supplies the opening facts.
BEGIN;
DO $$
BEGIN
  IF current_database()<>'territory_stage8_ci' OR current_setting('server_version_num')::int/10000<>17
    OR current_setting('territory.trial_lab',true) IS DISTINCT FROM 'synthetic'
  THEN RAISE EXCEPTION 'trial_lab_only'; END IF;
END $$;

CREATE TABLE attempt_lab.trial_openings (
  player uuid PRIMARY KEY REFERENCES stock_lab.stock(owner),
  floor_no integer NOT NULL CHECK (floor_no>0),
  stones integer NOT NULL CHECK (stones>=0)
);
CREATE TABLE attempt_lab.strikes (
  player uuid REFERENCES attempt_lab.trial_openings(player),
  operation uuid NOT NULL,
  fight uuid NOT NULL REFERENCES attempt_lab.fights(id),
  revision integer NOT NULL CHECK (revision>0),
  -- Both null only for the standalone #590 debit tests or during payment.
  choice jsonb, outcome jsonb,
  CHECK ((choice IS NULL AND outcome IS NULL) OR
    (choice IS NOT NULL AND outcome IS NOT NULL AND jsonb_typeof(choice)='object'
     AND jsonb_typeof(outcome)='object' AND outcome ?& ARRAY['hero','enemy','hits'])),
  PRIMARY KEY(player,operation), UNIQUE(player,revision)
);
ALTER TABLE attempt_lab.trial_openings ENABLE ROW LEVEL SECURITY;
ALTER TABLE attempt_lab.strikes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON attempt_lab.trial_openings,attempt_lab.strikes FROM PUBLIC,anon,authenticated,service_role;

-- A completed roll cannot be overwritten, detached or converted back
-- into an unpaid command. The only update fills a new receipt once.
CREATE FUNCTION attempt_lab.seal_round() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.outcome IS NOT NULL THEN RAISE EXCEPTION 'round_sealed'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.outcome IS NOT NULL OR NEW.outcome IS NULL OR
    (OLD.player,OLD.operation,OLD.fight,OLD.revision) IS DISTINCT FROM
    (NEW.player,NEW.operation,NEW.fight,NEW.revision)
  THEN RAISE EXCEPTION 'round_sealed'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION attempt_lab.seal_round() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER seal_round BEFORE UPDATE OR DELETE ON attempt_lab.strikes
  FOR EACH ROW EXECUTE FUNCTION attempt_lab.seal_round();

-- No second mutable counter. One contiguous receipt per paid strike.
CREATE VIEW attempt_lab.trial_state WITH (security_invoker=true) AS
  SELECT t.player,t.floor_no,count(s.operation)::int AS revision,
    t.stones-count(s.operation)::int AS remaining
  FROM attempt_lab.trial_openings t
  LEFT JOIN attempt_lab.strikes s ON s.player=t.player
  LEFT JOIN attempt_lab.fights f ON f.id=s.fight
  GROUP BY t.player
  HAVING count(s.operation)=coalesce(max(s.revision),0) AND count(s.operation)<=t.stones
    AND count(s.operation) FILTER (WHERE f.player=t.player AND f.encounter='trial_'||t.floor_no)=count(s.operation);
REVOKE ALL ON attempt_lab.trial_state FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION attempt_lab.guard_trial() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF EXISTS (SELECT FROM attempt_lab.trial_openings WHERE player=NEW.id)
    AND NOT EXISTS (SELECT FROM attempt_lab.trial_state WHERE player=NEW.id
      AND NEW.game_state->'battleStones'=to_jsonb(remaining)
      AND NEW.game_state->'trialLevel'=to_jsonb(floor_no))
  THEN RAISE EXCEPTION 'trial_snapshot_conflict'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trial_guard AFTER UPDATE ON public.players
  FOR EACH ROW EXECUTE FUNCTION attempt_lab.guard_trial();

-- The trusted coordinator supplies owner and one authorized strike intent.
-- Returning an existing receipt never authorizes a second combat effect.
CREATE FUNCTION attempt_lab.strike(uid uuid, session_id uuid, op uuid, expected integer)
RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  snapshot jsonb;
  current_trial attempt_lab.trial_state%ROWTYPE;
  paid attempt_lab.strikes%ROWTYPE;
BEGIN
  IF current_database()<>'territory_stage8_ci'
    OR current_setting('territory.trial_lab',true) IS DISTINCT FROM 'synthetic'
  THEN RAISE EXCEPTION 'trial_lab_only'; END IF;
  SELECT game_state INTO snapshot FROM public.players WHERE id=uid AND banned IS NOT TRUE FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'trial_unavailable'; END IF;
  SELECT * INTO current_trial FROM attempt_lab.trial_state WHERE player=uid;
  IF NOT FOUND OR snapshot->'battleStones' IS DISTINCT FROM to_jsonb(current_trial.remaining)
    OR snapshot->'trialLevel' IS DISTINCT FROM to_jsonb(current_trial.floor_no)
  THEN RAISE EXCEPTION 'trial_unverified'; END IF;
  SELECT * INTO paid FROM attempt_lab.strikes WHERE player=uid AND operation=op;
  IF FOUND THEN
    IF paid.fight IS DISTINCT FROM session_id OR paid.revision-1 IS DISTINCT FROM expected
    THEN RAISE EXCEPTION 'trial_operation_reused'; END IF;
  ELSE
    IF NOT EXISTS (SELECT FROM attempt_lab.fights WHERE player=uid AND id=session_id
      AND NOT finished AND encounter='trial_'||current_trial.floor_no)
    THEN RAISE EXCEPTION 'trial_inactive'; END IF;
    IF expected IS DISTINCT FROM current_trial.revision THEN RAISE EXCEPTION 'trial_revision'; END IF;
    IF current_trial.remaining=0 THEN RAISE EXCEPTION 'trial_empty'; END IF;
    INSERT INTO attempt_lab.strikes(player,operation,fight,revision) VALUES(uid,op,session_id,expected+1) RETURNING * INTO STRICT paid;
    UPDATE public.players SET game_state=jsonb_set(snapshot,'{battleStones}',to_jsonb(current_trial.remaining-1)),
      updated_at=greatest(clock_timestamp(),updated_at+interval '1 millisecond') WHERE id=uid;
    IF NOT FOUND THEN RAISE EXCEPTION 'trial_write_failed'; END IF;
  END IF;
  RETURN jsonb_build_object('operation',paid.operation,'fight',paid.fight,'revision',paid.revision);
END $$;
REVOKE ALL ON FUNCTION attempt_lab.guard_trial(),attempt_lab.strike(uuid,uuid,uuid,integer)
  FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
