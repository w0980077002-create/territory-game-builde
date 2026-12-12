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
COMMIT;
