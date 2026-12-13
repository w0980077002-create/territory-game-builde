-- #466: trusted admission only, on a disposable PG17 clone. No client RPC.
-- Stock and owner are supplied by the trusted transaction, never by a WebView.
BEGIN;
DO $$
BEGIN
  IF current_database()<>'territory_stage8_ci'
    OR current_setting('territory.attempt_lab',true) IS DISTINCT FROM 'synthetic'
    OR current_setting('server_version_num')::int/10000<>17
  THEN RAISE EXCEPTION 'attempt_lab_only'; END IF;
END $$;
CREATE SCHEMA attempt_lab;
REVOKE ALL ON SCHEMA attempt_lab FROM PUBLIC,anon,authenticated,service_role;
CREATE TABLE attempt_lab.fights(
  id uuid PRIMARY KEY,
  player uuid NOT NULL REFERENCES public.players(id),
  encounter text NOT NULL CHECK (btrim(encounter)<>''),
  opening jsonb NOT NULL CHECK (jsonb_typeof(opening)='array' AND jsonb_array_length(opening)=7),
  wins integer NOT NULL CHECK(wins>=0),
  restarted_from uuid UNIQUE REFERENCES attempt_lab.fights(id),
  opening_revision integer CHECK (opening_revision>=0),
  quota_root uuid REFERENCES attempt_lab.fights(id),
  CHECK ((restarted_from IS NULL)=(quota_root IS NULL)),
  CHECK ((encounter LIKE 'trial\_%')=(opening_revision IS NOT NULL)),
  finished boolean NOT NULL DEFAULT false,
  abandoned boolean NOT NULL DEFAULT false CHECK (NOT abandoned OR finished)
);
CREATE INDEX attempt_budget ON attempt_lab.fights(player,coalesce(quota_root,id));
CREATE UNIQUE INDEX one_active_attempt ON attempt_lab.fights(player) WHERE NOT finished;
-- Remember every successful start key, including a second device that
-- resumed the first device's attempt. A late retry cannot reopen a fight.
CREATE TABLE attempt_lab.starts(
  player uuid NOT NULL,
  operation uuid NOT NULL,
  fight uuid NOT NULL REFERENCES attempt_lab.fights(id),
  PRIMARY KEY(player,operation)
);
CREATE TABLE attempt_lab.uses(
  player uuid NOT NULL,
  operation uuid NOT NULL,
  fight uuid NOT NULL REFERENCES attempt_lab.fights(id),
  slot integer NOT NULL CHECK(slot BETWEEN 0 AND 6),
  item text NOT NULL,
  revision bigint NOT NULL CHECK(revision>=0),
  strike_revision integer CHECK(strike_revision>=0),
  hero_after jsonb,
  CHECK ((strike_revision IS NULL)=(hero_after IS NULL)),
  CHECK (jsonb_typeof(hero_after)='object'),
  PRIMARY KEY(player,operation)
);
-- The interval is part of a paid dose. Reassigning it to a later strike
-- would either discard the effect or apply it twice.
CREATE FUNCTION attempt_lab.seal_dose() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF OLD.strike_revision IS NOT NULL OR (TG_OP='UPDATE' AND NEW.strike_revision IS NOT NULL)
  THEN RAISE EXCEPTION 'dose_sealed'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION attempt_lab.seal_dose() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER seal_dose BEFORE UPDATE OR DELETE ON attempt_lab.uses
  FOR EACH ROW EXECUTE FUNCTION attempt_lab.seal_dose();

CREATE INDEX attempt_charges ON attempt_lab.uses(fight,slot);
ALTER TABLE attempt_lab.fights ENABLE ROW LEVEL SECURITY;
ALTER TABLE attempt_lab.starts ENABLE ROW LEVEL SECURITY;
ALTER TABLE attempt_lab.uses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA attempt_lab FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
