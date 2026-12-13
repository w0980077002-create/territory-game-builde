-- Disposable #466 integration fixture. The trusted settlement and VIP
-- attestation are synthetic inputs, never derived from client game_state.
BEGIN;
DO $$
BEGIN
  IF current_database()<>'territory_stage8_ci' OR current_setting('server_version_num')::int/10000<>17
    OR current_setting('territory.vip_lab',true) IS DISTINCT FROM 'synthetic'
  THEN RAISE EXCEPTION 'vip_lab_only'; END IF;
END $$;
ALTER TABLE attempt_lab.fights ADD COLUMN sequence_no bigint GENERATED ALWAYS AS IDENTITY,
  ADD COLUMN closing_revision bigint;
CREATE INDEX fight_order ON attempt_lab.fights(player,sequence_no);
CREATE FUNCTION attempt_lab.capture_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT revision INTO STRICT NEW.closing_revision FROM stock_lab.stock WHERE owner=NEW.player;
  RETURN NEW;
END $$;
CREATE TRIGGER closing_revision BEFORE UPDATE ON attempt_lab.fights
  FOR EACH ROW WHEN (NEW.finished AND NOT OLD.finished)
  EXECUTE FUNCTION attempt_lab.capture_revision();

-- The settlement issuer attests the effective VIP tier at settlement,
-- including expiry, and writes the row only after rewards are resolved.
CREATE TABLE attempt_lab.settled (
  fight uuid PRIMARY KEY REFERENCES attempt_lab.fights(id),
  settlement_id uuid UNIQUE NOT NULL,
  outcome text NOT NULL CHECK(outcome IN ('paid_win','completed_loss')),
  vip_tier integer NOT NULL CHECK(vip_tier BETWEEN 0 AND 10),
  receipt jsonb
);
CREATE FUNCTION attempt_lab.require_finished() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.receipt IS NOT NULL OR NOT EXISTS (
    SELECT FROM attempt_lab.fights WHERE id=NEW.fight AND finished AND NOT abandoned
  ) THEN RAISE EXCEPTION 'vip_not_completed'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER require_finished BEFORE INSERT ON attempt_lab.settled
  FOR EACH ROW EXECUTE FUNCTION attempt_lab.require_finished();
REVOKE ALL ON FUNCTION attempt_lab.require_finished() FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE attempt_lab.settled ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON attempt_lab.settled FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION attempt_lab.capture_revision() FROM PUBLIC,anon,authenticated,service_role;
-- Isolated issuer fixture. One independently attested synthetic lot per win.
-- Callers supply no amount, tier, effect or replacement game_state.
CREATE TABLE attempt_lab.awards (
  id uuid PRIMARY KEY,
  fight uuid UNIQUE NOT NULL REFERENCES attempt_lab.fights(id),
  player uuid NOT NULL REFERENCES stock_lab.stock(owner),
  vip_tier integer NOT NULL CHECK(vip_tier BETWEEN 0 AND 10),
  lot jsonb NOT NULL CHECK (
    (jsonb_typeof(lot)='object' AND jsonb_typeof(lot->'id')='string'
     AND btrim(lot->>'id')<>'' AND lot->>'type' IN ('potion','elixir')
     AND jsonb_typeof(lot->'qty')='number' AND lot->>'qty' ~ '^[1-9][0-9]{0,6}$') IS TRUE)
);
ALTER TABLE attempt_lab.awards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON attempt_lab.awards FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE attempt_lab.settled ADD COLUMN award_id uuid UNIQUE REFERENCES attempt_lab.awards(id),
  ADD CONSTRAINT matching_award CHECK (award_id IS NULL OR (outcome='paid_win' AND settlement_id=award_id));

CREATE FUNCTION attempt_lab.pay_award(uid uuid, ticket uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  a attempt_lab.awards%ROWTYPE;
  f attempt_lab.fights%ROWTYPE;
  s stock_lab.stock%ROWTYPE;
  p public.players%ROWTYPE;
  prior stock_lab.receipts%ROWTYPE;
  request_body jsonb;
  result_body jsonb;
BEGIN
  SELECT * INTO p FROM public.players WHERE id=uid AND banned IS NOT TRUE FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'award_unavailable'; END IF;
  SELECT * INTO a FROM attempt_lab.awards WHERE id=ticket AND player=uid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'award_unavailable'; END IF;
  SELECT * INTO f FROM attempt_lab.fights WHERE id=a.fight AND player=uid AND finished AND NOT abandoned;
  IF NOT FOUND THEN RAISE EXCEPTION 'award_not_completed'; END IF;
  -- Trial wins use only reserve_win and the vault. Closing a fight
  -- (including defeat) cannot authorize an unrelated generic prize.
  IF f.opening_revision IS NOT NULL THEN RAISE EXCEPTION 'trial_award_forbidden'; END IF;
  request_body:=jsonb_build_object('action','award','fight',f.id,'from',f.closing_revision,'lot',a.lot);
  result_body:=jsonb_build_object('operation',ticket,'revision',f.closing_revision+1);
  SELECT * INTO prior FROM stock_lab.receipts WHERE owner=uid AND operation=ticket;
  IF FOUND THEN
    IF prior.request IS DISTINCT FROM request_body OR prior.result IS DISTINCT FROM result_body
      OR NOT EXISTS (SELECT FROM attempt_lab.settled WHERE fight=f.id AND award_id=ticket)
    THEN RAISE EXCEPTION 'award_operation_reused'; END IF;
    RETURN prior.result;
  END IF;
  IF EXISTS (SELECT FROM attempt_lab.settled WHERE fight=f.id)
    THEN RAISE EXCEPTION 'award_already_settled'; END IF;
  IF EXISTS (SELECT FROM attempt_lab.fights WHERE player=uid AND sequence_no>f.sequence_no)
    THEN RAISE EXCEPTION 'award_superseded'; END IF;
  SELECT * INTO s FROM stock_lab.stock WHERE owner=uid FOR UPDATE;
  IF NOT FOUND OR s.revision IS DISTINCT FROM f.closing_revision
    OR stock_lab.project(p.game_state->'inventory',false) IS DISTINCT FROM s.bag
    OR stock_lab.project(p.game_state->'belt',true) IS DISTINCT FROM s.belt
    THEN RAISE EXCEPTION 'award_stale_stock'; END IF;
  UPDATE stock_lab.stock SET revision=revision+1,
    bag=stock_lab.project(bag||jsonb_build_array(a.lot),false) WHERE owner=uid;
  UPDATE public.players SET game_state=jsonb_set(game_state,'{inventory}',
    (game_state->'inventory')||jsonb_build_array(a.lot)),
    updated_at=greatest(clock_timestamp(),updated_at+interval '1 millisecond') WHERE id=uid;
  IF NOT FOUND THEN RAISE EXCEPTION 'award_write_failed'; END IF;
  INSERT INTO stock_lab.receipts(owner,operation,request,result) VALUES(uid,ticket,request_body,result_body);
  INSERT INTO attempt_lab.settled(fight,settlement_id,outcome,vip_tier,award_id)
    VALUES(f.id,ticket,'paid_win',a.vip_tier,ticket);
  RETURN result_body;
END $$;
REVOKE ALL ON FUNCTION attempt_lab.pay_award(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
