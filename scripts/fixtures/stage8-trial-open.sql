-- PG17 synthetic vault adapter. Only the existing vault rolls and grants loot.
BEGIN;
DO $$
BEGIN
  IF current_database()<>'territory_stage8_ci' OR current_setting('territory.trial_lab',true) IS DISTINCT FROM 'synthetic'
  THEN RAISE EXCEPTION 'trial_lab_only'; END IF;
END $$;

-- Runs after the vault's player update, before stock_guard and trial_guard.
-- Accept only the exact new lots appended by this private call. Never
-- initialise the registry from the candidate inventory.
CREATE FUNCTION attempt_lab.capture_chest() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  n integer;
  op uuid;
  loot jsonb:=NEW.game_state->'lastTrialChest';
  lots jsonb;
  rev bigint;
  pending jsonb;
BEGIN
  -- The local setting only routes this trigger. A caller can set a custom
  -- GUC, so the private opening and winning operation remain authoritative.
  IF nullif(current_setting('territory.vault_call',true),'') IS NULL THEN RETURN NEW; END IF;
  SELECT o.floor_no,w.operation INTO n,op FROM attempt_lab.opening_chest o
    JOIN attempt_lab.trial_wins w USING(player,floor_no) WHERE o.player=NEW.id;
  IF NOT FOUND OR current_setting('territory.vault_call',true) IS DISTINCT FROM op::text
    THEN RAISE EXCEPTION 'chest_context_mismatch'; END IF;
  SELECT coalesce(jsonb_agg(value ORDER BY ordinality),'[]') INTO pending
    FROM jsonb_array_elements(OLD.game_state->'trialChestUnopenedFloors') WITH ORDINALITY
    WHERE value<>to_jsonb(n);
  IF loot->'floor' IS DISTINCT FROM to_jsonb(n)
    OR OLD.game_state->'trialLevel' IS DISTINCT FROM NEW.game_state->'trialLevel'
    OR OLD.game_state->'trialChestClaims' IS DISTINCT FROM NEW.game_state->'trialChestClaims'
    OR NEW.game_state->'trialChestUnopenedFloors' IS DISTINCT FROM pending
    OR NEW.game_state->'trialChestOpenedFloors' IS DISTINCT FROM
      (coalesce(OLD.game_state->'trialChestOpenedFloors','[]')||jsonb_build_array(n))
  THEN RAISE EXCEPTION 'chest_transition'; END IF;

  SELECT stock_lab.project(coalesce(jsonb_agg(value),'[]'),false) INTO lots
    FROM jsonb_array_elements(NEW.game_state->'inventory') WITH ORDINALITY
    WHERE ordinality>jsonb_array_length(OLD.game_state->'inventory');
  INSERT INTO stock_lab.chest_awards VALUES(NEW.id,n,op,loot,lots);
  IF lots<>'[]' THEN
    UPDATE stock_lab.stock SET revision=revision+1,bag=stock_lab.project(bag||lots,false)
      WHERE owner=NEW.id RETURNING revision INTO STRICT rev;
    INSERT INTO stock_lab.receipts VALUES(NEW.id,op,
      jsonb_build_object('action','chest','floor',n,'lots',lots),
      jsonb_build_object('operation',op,'revision',rev));
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER capture_chest AFTER UPDATE OF game_state ON public.players
  FOR EACH ROW EXECUTE FUNCTION attempt_lab.capture_chest();

CREATE FUNCTION attempt_lab.open_chest(n integer, expected timestamptz) RETURNS jsonb
-- SET scopes the local marker to this function, including nested calls.
LANGUAGE plpgsql SET search_path='' SET territory.vault_call='' AS $$
DECLARE
  uid uuid:=auth.uid();
  op uuid;
  result jsonb;
BEGIN
  IF current_database()<>'territory_stage8_ci' OR current_setting('territory.trial_lab',true) IS DISTINCT FROM 'synthetic'
  THEN RAISE EXCEPTION 'trial_lab_only'; END IF;
  PERFORM 1 FROM public.players WHERE id=uid AND NOT banned FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'chest_unavailable'; END IF;
  SELECT operation INTO op FROM attempt_lab.trial_wins WHERE player=uid AND floor_no=n;
  IF NOT FOUND THEN RAISE EXCEPTION 'chest_unavailable'; END IF;
  -- Read-only replay of the winning operation validates the fight, vault
  -- and stock both before and after the existing idempotent RPC.
  PERFORM attempt_lab.reserve_win(uid,op);
  INSERT INTO attempt_lab.opening_chest VALUES(uid,n);
  PERFORM set_config('territory.vault_call',op::text,true);
  result:=public.territory_trial_chest_open_v1(n,expected);
  DELETE FROM attempt_lab.opening_chest WHERE player=uid;
  PERFORM attempt_lab.reserve_win(uid,op);
  IF NOT EXISTS (SELECT FROM stock_lab.chest_awards WHERE owner=uid AND floor_no=n
    AND operation=op AND loot=result->'receipt')
  THEN RAISE EXCEPTION 'chest_unverified'; END IF;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION attempt_lab.capture_chest(),attempt_lab.open_chest(integer,timestamptz),
  public.territory_trial_chest_open_v1(integer,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
