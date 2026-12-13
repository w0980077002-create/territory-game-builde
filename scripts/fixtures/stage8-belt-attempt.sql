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
  restart_revision integer CHECK (restart_revision>=0),
  quota_root uuid REFERENCES attempt_lab.fights(id),
  CHECK (num_nonnulls(restarted_from,restart_revision,quota_root) IN (0,3)),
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
  PRIMARY KEY(player,operation)
);
CREATE INDEX attempt_charges ON attempt_lab.uses(fight,slot);
ALTER TABLE attempt_lab.fights ENABLE ROW LEVEL SECURITY;
ALTER TABLE attempt_lab.starts ENABLE ROW LEVEL SECURITY;
ALTER TABLE attempt_lab.uses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA attempt_lab FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
