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

-- Independent VIP settlement may not label a defeated hero a winner.
-- Never infer a loss from an empty stone balance or a manual close.
CREATE FUNCTION attempt_lab.verify_trial_result() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
DECLARE decision text;
BEGIN
  IF EXISTS (SELECT FROM attempt_lab.fights WHERE id=NEW.fight AND opening_revision IS NOT NULL) THEN
    SELECT s.outcome->>'decision' INTO decision FROM attempt_lab.strikes s
      WHERE s.fight=NEW.fight ORDER BY s.revision DESC LIMIT 1;
    IF NOT coalesce((NEW.outcome='completed_loss' AND decision='defeated')
      OR (NEW.outcome='paid_win' AND decision='won' AND NEW.award_id IS NULL),false)
    THEN RAISE EXCEPTION 'trial_result_mismatch'; END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION attempt_lab.verify_trial_result() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER verify_trial_result BEFORE INSERT OR UPDATE OF outcome,fight,award_id ON attempt_lab.settled
  FOR EACH ROW EXECUTE FUNCTION attempt_lab.verify_trial_result();

-- One verified final operation for this isolated floor. The existing
-- territory_reserve_trial_chest_v1 trigger alone creates the sealed chest.
CREATE TABLE attempt_lab.trial_wins (
  player uuid NOT NULL,
  floor_no integer NOT NULL CHECK (floor_no BETWEEN 1 AND 10000),
  operation uuid NOT NULL,
  PRIMARY KEY(player,floor_no),
  FOREIGN KEY(player,operation) REFERENCES attempt_lab.strikes(player,operation),
  FOREIGN KEY(player,floor_no) REFERENCES territory_private.trial_chest_v1(player_id,floor)
    DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE attempt_lab.trial_wins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON attempt_lab.trial_wins FROM PUBLIC,anon,authenticated,service_role;

-- No second mutable counter. One contiguous receipt per paid strike.
CREATE VIEW attempt_lab.trial_state WITH (security_invoker=true) AS
  SELECT t.player,t.floor_no,w.operation AS won_by,
    t.floor_no+CASE WHEN w.operation IS NULL THEN 0 ELSE 1 END AS saved_floor,
    count(s.operation)::int AS revision,
    t.stones-count(s.operation)::int AS remaining
  FROM attempt_lab.trial_openings t
  LEFT JOIN attempt_lab.trial_wins w USING(player,floor_no)
  LEFT JOIN attempt_lab.strikes s ON s.player=t.player
  LEFT JOIN attempt_lab.fights f ON f.id=s.fight
  GROUP BY t.player,w.operation
  HAVING count(s.operation)=coalesce(max(s.revision),0) AND count(s.operation)<=t.stones
    AND count(s.operation) FILTER (WHERE f.player=t.player AND f.encounter='trial_'||t.floor_no)=count(s.operation);
REVOKE ALL ON attempt_lab.trial_state FROM PUBLIC,anon,authenticated,service_role;

-- Exists only during the nested vault call under the player's row lock.
CREATE TABLE attempt_lab.opening_chest (
  player uuid PRIMARY KEY, floor_no integer NOT NULL,
  FOREIGN KEY(player,floor_no) REFERENCES attempt_lab.trial_wins(player,floor_no)
);
REVOKE ALL ON attempt_lab.opening_chest FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE attempt_lab.opening_chest ENABLE ROW LEVEL SECURITY;

-- Like stock_lab.guard, this read-only check must see the private ledger
-- even for an authenticated save. Its caller receives no table privileges.
CREATE FUNCTION attempt_lab.guard_trial() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF EXISTS (SELECT FROM attempt_lab.trial_openings WHERE player=NEW.id)
    AND NOT EXISTS (SELECT FROM attempt_lab.trial_state WHERE player=NEW.id
      AND NEW.game_state->'battleStones'=to_jsonb(remaining)
      AND NEW.game_state->'trialLevel'=to_jsonb(saved_floor)
      AND (OLD.game_state->'trialLevel' IS DISTINCT FROM NEW.game_state->'trialLevel'
        OR EXISTS (SELECT FROM attempt_lab.opening_chest o WHERE o.player=NEW.id)
        OR (OLD.game_state->'trialChestClaims' IS NOT DISTINCT FROM NEW.game_state->'trialChestClaims'
        AND OLD.game_state->'trialChestUnopenedFloors' IS NOT DISTINCT FROM NEW.game_state->'trialChestUnopenedFloors'
        AND OLD.game_state->'trialChestOpenedFloors' IS NOT DISTINCT FROM NEW.game_state->'trialChestOpenedFloors')))
  THEN RAISE EXCEPTION 'trial_snapshot_conflict'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trial_guard AFTER UPDATE ON public.players
  FOR EACH ROW EXECUTE FUNCTION attempt_lab.guard_trial();

-- Take after the player lock and before reconciling a new trial action.
-- FOR SHARE conflicts with non-key updates such as revocation. Check the
-- locked version and wall clock after waiting, even inside a long statement.
CREATE FUNCTION attempt_lab.lock_trial_proof(uid uuid) RETURNS boolean
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE proof stock_lab.openings%ROWTYPE;
BEGIN
  SELECT o.* INTO proof FROM stock_lab.openings o
    JOIN stock_lab.stock s ON s.owner=o.owner AND s.evidence=o.evidence
    WHERE o.owner=uid FOR SHARE OF o;
  RETURN FOUND AND proof.revoked_at IS NULL AND proof.valid_until>clock_timestamp();
END $$;
REVOKE ALL ON FUNCTION attempt_lab.lock_trial_proof(uuid) FROM PUBLIC,anon,authenticated,service_role;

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
    OR snapshot->'trialLevel' IS DISTINCT FROM to_jsonb(current_trial.saved_floor)
  THEN RAISE EXCEPTION 'trial_unverified'; END IF;
  SELECT * INTO paid FROM attempt_lab.strikes WHERE player=uid AND operation=op;
  IF FOUND THEN
    IF paid.fight IS DISTINCT FROM session_id OR paid.revision-1 IS DISTINCT FROM expected
    THEN RAISE EXCEPTION 'trial_operation_reused'; END IF;
  ELSE
    IF current_trial.won_by IS NOT NULL OR NOT EXISTS (SELECT FROM attempt_lab.fights WHERE player=uid AND id=session_id
      AND NOT finished AND encounter='trial_'||current_trial.floor_no)
    THEN RAISE EXCEPTION 'trial_inactive'; END IF;
    IF expected IS DISTINCT FROM current_trial.revision THEN RAISE EXCEPTION 'trial_revision'; END IF;
    IF current_trial.remaining=0 THEN RAISE EXCEPTION 'trial_empty'; END IF;
    -- A committed receipt remains readable after expiry. Only a new
    -- debit needs a current, independently reconciled stock snapshot.
    IF NOT attempt_lab.lock_trial_proof(uid) THEN RAISE EXCEPTION 'trial_unverified'; END IF;
    IF stock_lab.reconcile(uid,snapshot) IS DISTINCT FROM 'matched'
      THEN RAISE EXCEPTION 'trial_unverified'; END IF;
    INSERT INTO attempt_lab.strikes(player,operation,fight,revision) VALUES(uid,op,session_id,expected+1) RETURNING * INTO STRICT paid;
    UPDATE public.players SET game_state=jsonb_set(snapshot,'{battleStones}',to_jsonb(current_trial.remaining-1)),
      updated_at=greatest(clock_timestamp(),updated_at+interval '1 millisecond') WHERE id=uid;
    IF NOT FOUND THEN RAISE EXCEPTION 'trial_write_failed'; END IF;
  END IF;
  RETURN jsonb_build_object('operation',paid.operation,'fight',paid.fight,'revision',paid.revision);
END $$;
REVOKE ALL ON FUNCTION attempt_lab.guard_trial(),attempt_lab.strike(uuid,uuid,uuid,integer)
  FROM PUBLIC,anon,authenticated,service_role;
-- Reservation only, on a disposable clone. No wallet, draw or prize writes.
CREATE FUNCTION attempt_lab.reserve_win(uid uuid, op uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  saved jsonb;
  t attempt_lab.trial_state%ROWTYPE;
  session_id uuid;
  claims jsonb;
  pending jsonb;
  chest text;
BEGIN
  IF current_database()<>'territory_stage8_ci'
    OR current_setting('territory.trial_lab',true) IS DISTINCT FROM 'synthetic'
  THEN RAISE EXCEPTION 'trial_lab_only'; END IF;
  SELECT game_state INTO saved FROM public.players WHERE id=uid AND banned IS NOT TRUE FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'win_unavailable'; END IF;
  SELECT * INTO t FROM attempt_lab.trial_state WHERE player=uid;
  IF NOT FOUND OR saved->'battleStones' IS DISTINCT FROM to_jsonb(t.remaining)
    OR saved->'trialLevel' IS DISTINCT FROM to_jsonb(t.saved_floor)
    OR stock_lab.reconcile(uid,saved) IS DISTINCT FROM 'matched'
  THEN RAISE EXCEPTION 'win_unverified'; END IF;

  SELECT s.fight INTO session_id
    FROM attempt_lab.strikes s JOIN attempt_lab.fights f ON f.id=s.fight AND f.player=s.player
    WHERE s.player=uid AND s.operation=op AND s.revision=t.revision
      AND NOT f.abandoned AND f.finished=(t.won_by IS NOT NULL)
      AND s.outcome->>'decision'='won' AND s.outcome->'enemy'->'isBoss'='true'::jsonb
      AND s.outcome->'enemy'->'hp'='0'::jsonb
      AND s.outcome->'enemy'->>'enemyId'='trial_'||t.floor_no||'_wave_'||(s.outcome->>'wave');
  IF NOT FOUND THEN RAISE EXCEPTION 'win_not_final'; END IF;
  claims:=coalesce(saved->'trialChestClaims','[]');
  pending:=coalesce(saved->'trialChestUnopenedFloors','[]');
  IF jsonb_typeof(claims)<>'array' OR jsonb_typeof(pending)<>'array'
  THEN RAISE EXCEPTION 'win_history_conflict'; END IF;
  IF t.won_by IS NULL THEN
    IF EXISTS (SELECT FROM territory_private.trial_chest_v1 WHERE player_id=uid AND floor=t.floor_no)
      OR EXISTS (SELECT FROM jsonb_array_elements_text(claims || pending ||
        coalesce(saved->'trialChestOpenedFloors','[]')) x WHERE x.value=t.floor_no::text)
    THEN RAISE EXCEPTION 'win_history_conflict'; END IF;
    INSERT INTO attempt_lab.trial_wins VALUES(uid,t.floor_no,op);
    UPDATE attempt_lab.fights SET finished=true WHERE id=session_id AND player=uid AND NOT finished;
    IF NOT FOUND THEN RAISE EXCEPTION 'win_not_final'; END IF;
    UPDATE public.players SET game_state=saved || jsonb_build_object(
      'trialLevel',t.floor_no+1,'trialChestClaims',claims||to_jsonb(t.floor_no),
      'trialChestUnopenedFloors',pending||to_jsonb(t.floor_no)),
      updated_at=greatest(clock_timestamp(),updated_at+interval '1 millisecond')
      WHERE id=uid;
    IF NOT FOUND THEN RAISE EXCEPTION 'win_write_failed'; END IF;
  ELSIF t.won_by<>op OR NOT claims @> jsonb_build_array(t.floor_no)
    OR NOT EXISTS (
      SELECT FROM territory_private.trial_chest_v1 v
      LEFT JOIN stock_lab.chest_awards a ON a.owner=v.player_id AND a.floor_no=v.floor
      WHERE v.player_id=uid AND v.floor=t.floor_no
        AND (pending @> jsonb_build_array(t.floor_no))=(v.opened_at IS NULL)
        AND (coalesce(saved->'trialChestOpenedFloors','[]') @> jsonb_build_array(t.floor_no))=(v.opened_at IS NOT NULL)
        AND ((v.opened_at IS NULL AND a.owner IS NULL) OR (a.operation=op AND a.loot=v.receipt)))
  THEN RAISE EXCEPTION 'win_history_conflict'; END IF;
  SELECT tier INTO STRICT chest FROM territory_private.trial_chest_v1
    WHERE player_id=uid AND floor=t.floor_no;
  RETURN jsonb_build_object('operation',op,'fight',session_id,'floor',t.floor_no,'tier',chest);
END $$;
REVOKE ALL ON FUNCTION attempt_lab.reserve_win(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
