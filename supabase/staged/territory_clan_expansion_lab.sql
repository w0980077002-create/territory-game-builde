-- TERRITORY #653, isolated expansion lab, AFTER territory_clan_land_lab.sql.
-- Never apply to production. No API grants or legacy writes. No economy/rewards.
BEGIN;
CREATE TABLE territory_clan_land_lab.alliances (
  operation_id uuid PRIMARY KEY,
  clan_low uuid NOT NULL,
  clan_high uuid NOT NULL,
  requester uuid NOT NULL,
  actor_id uuid NOT NULL,
  state text NOT NULL CHECK(state IN ('pending','active','rejected','expired','ended')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK(expires_at>created_at),
  changed_at timestamptz NOT NULL,
  CHECK(clan_low<clan_high AND requester IN (clan_low,clan_high))
);
CREATE UNIQUE INDEX alliances_current_pair ON territory_clan_land_lab.alliances(clan_low,clan_high)
WHERE state IN ('pending','active');
CREATE TABLE territory_clan_land_lab.fortification_builds (
  operation_id uuid PRIMARY KEY,
  actor_id uuid NOT NULL,
  region_id text NOT NULL REFERENCES territory_clan_land_lab.regions(region_id),
  owner_clan_id uuid NOT NULL,
  ownership_revision bigint NOT NULL CHECK(ownership_revision>0),
  target_level int NOT NULL CHECK(target_level BETWEEN 1 AND 3),
  started_at timestamptz NOT NULL,
  ready_at timestamptz NOT NULL CHECK(ready_at>started_at),
  completed_at timestamptz,
  CHECK(completed_at IS NULL OR completed_at>=ready_at),
  UNIQUE(region_id,ownership_revision,target_level)
);
CREATE UNIQUE INDEX fortification_one_build ON territory_clan_land_lab.fortification_builds(region_id,ownership_revision) WHERE completed_at IS NULL;
CREATE TABLE territory_clan_land_lab.season_ledger (
  operation_id uuid NOT NULL REFERENCES territory_clan_land_lab.contests(operation_id),
  clan_id uuid NOT NULL,
  season_id int NOT NULL,
  name text NOT NULL,
  tag text NOT NULL,
  outcome text NOT NULL CHECK(outcome IN ('captured','defended','draw')),
  points int NOT NULL,
  scored_at timestamptz NOT NULL,
  PRIMARY KEY(operation_id,clan_id),
  CHECK(points=CASE outcome WHEN 'captured' THEN 3 WHEN 'defended' THEN 2 ELSE 1 END)
);
CREATE INDEX land_season_ledger_rank ON territory_clan_land_lab.season_ledger(season_id,clan_id);
-- One eligible scoring contest per unordered clan pair per UTC day.
CREATE TABLE territory_clan_land_lab.season_scored_pairs (
  operation_id uuid PRIMARY KEY REFERENCES territory_clan_land_lab.contests(operation_id),
  season_id int NOT NULL,
  clan_low uuid NOT NULL,
  clan_high uuid NOT NULL,
  score_day date NOT NULL,
  CHECK(clan_low<clan_high),
  UNIQUE(season_id,clan_low,clan_high,score_day)
);
ALTER TABLE territory_clan_land_lab.season_scored_pairs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE territory_clan_land_lab.season_scored_pairs FROM PUBLIC,anon,authenticated;
ALTER TABLE territory_clan_land_lab.alliances ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_clan_land_lab.fortification_builds ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_clan_land_lab.season_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE territory_clan_land_lab.alliances,territory_clan_land_lab.fortification_builds,territory_clan_land_lab.season_ledger FROM PUBLIC,anon,authenticated;

-- Mutations use authoritative current membership; no user-supplied actor.
CREATE FUNCTION territory_clan_land_lab.expansion_captain()
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $captain$
DECLARE v_actor uuid:=auth.uid(); v_clan uuid;
BEGIN
  SELECT clan_id INTO v_clan FROM public.clan_members WHERE player_id=v_actor
    AND role IN ('leader','deputy') FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  PERFORM 1 FROM public.players WHERE id=v_actor AND NOT banned FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  PERFORM 1 FROM public.clans WHERE id=v_clan FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  RETURN v_clan;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE='55P03';
END $captain$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.expansion_captain() FROM PUBLIC,anon,authenticated;

CREATE FUNCTION territory_clan_land_lab.request_alliance(p_op uuid,p_target uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $ally_request$
DECLARE v_clan uuid:=territory_clan_land_lab.expansion_captain(); v_old territory_clan_land_lab.alliances%ROWTYPE; v_now timestamptz;
BEGIN
  IF p_op IS NULL OR p_target IS NULL OR p_target=v_clan THEN RAISE EXCEPTION 'land_bad_request'; END IF;
  PERFORM 1 FROM public.clans WHERE id=p_target FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_unknown_clan'; END IF;
  SELECT * INTO v_old FROM territory_clan_land_lab.alliances WHERE operation_id=p_op;
  IF FOUND THEN
    IF v_old.actor_id<>auth.uid() OR v_old.requester<>v_clan OR
      v_old.clan_low<>least(v_clan,p_target) OR v_old.clan_high<>greatest(v_clan,p_target)
      THEN RAISE EXCEPTION 'land_operation_conflict'; END IF;
    RETURN p_op;
  END IF;
  v_now:=clock_timestamp();
  PERFORM 1 FROM territory_clan_land_lab.alliances WHERE clan_low=least(v_clan,p_target)
    AND clan_high=greatest(v_clan,p_target) AND state='pending' AND expires_at<=v_now FOR UPDATE NOWAIT;
  UPDATE territory_clan_land_lab.alliances SET state='expired',changed_at=v_now WHERE clan_low=least(v_clan,p_target)
    AND clan_high=greatest(v_clan,p_target) AND state='pending' AND expires_at<=v_now;
  IF EXISTS(SELECT 1 FROM territory_clan_land_lab.alliances WHERE clan_low=least(v_clan,p_target)
    AND clan_high=greatest(v_clan,p_target) AND state IN ('pending','active')) THEN RAISE EXCEPTION 'land_alliance_busy'; END IF;
  IF (SELECT count(*) FROM territory_clan_land_lab.alliances WHERE requester=v_clan AND state='pending' AND expires_at>v_now)>=3
    THEN RAISE EXCEPTION 'land_alliance_pending_limit'; END IF;
  INSERT INTO territory_clan_land_lab.alliances(operation_id,clan_low,clan_high,requester,actor_id,state,created_at,expires_at,changed_at)
    VALUES(p_op,least(v_clan,p_target),greatest(v_clan,p_target),v_clan,auth.uid(),'pending',v_now,v_now+interval '48 hours',v_now);
  RETURN p_op;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE='55P03';
WHEN unique_violation THEN RAISE EXCEPTION 'land_alliance_busy';
END $ally_request$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.request_alliance(uuid,uuid) FROM PUBLIC,anon,authenticated;

CREATE FUNCTION territory_clan_land_lab.respond_alliance(p_op uuid,p_accept boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $ally_response$
DECLARE v_clan uuid:=territory_clan_land_lab.expansion_captain(); v_row territory_clan_land_lab.alliances%ROWTYPE; v_now timestamptz; v_other uuid; v_next text;
BEGIN
  IF p_op IS NULL OR p_accept IS NULL THEN RAISE EXCEPTION 'land_bad_request'; END IF;
  SELECT * INTO v_row FROM territory_clan_land_lab.alliances WHERE operation_id=p_op FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_clan NOT IN(v_row.clan_low,v_row.clan_high) OR v_clan=v_row.requester THEN RAISE EXCEPTION 'land_permission'; END IF;
  v_next:=CASE WHEN p_accept THEN 'active' ELSE 'rejected' END;
  IF v_row.state=v_next THEN RETURN v_next; END IF;
  v_now:=clock_timestamp();
  IF v_row.state<>'pending' OR v_row.expires_at<=v_now THEN RAISE EXCEPTION 'land_alliance_expired'; END IF;
  v_other:=v_row.requester;
  PERFORM 1 FROM public.clans WHERE id=v_other FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'land_unknown_clan'; END IF;
  IF p_accept THEN
    -- Serialize the acceptance check with existing ordinary matchmaking.
    IF NOT pg_try_advisory_xact_lock(174901,2) THEN RAISE EXCEPTION 'land_retry' USING ERRCODE='55P03'; END IF;
    IF EXISTS(SELECT 1 FROM public.clan_wars WHERE status='active' AND
      least(clan_a,clan_b)=v_row.clan_low AND greatest(clan_a,clan_b)=v_row.clan_high)
      OR EXISTS(SELECT 1 FROM territory_clan_land_lab.contests WHERE
        least(attacker_clan_id,defender_clan_id)=v_row.clan_low AND greatest(attacker_clan_id,defender_clan_id)=v_row.clan_high
        AND (state='bound' OR(state='pending' AND expires_at>v_now))) THEN RAISE EXCEPTION 'land_alliance_conflict'; END IF;
    IF (SELECT count(*) FROM territory_clan_land_lab.alliances a
      JOIN public.clans l ON l.id=a.clan_low JOIN public.clans h ON h.id=a.clan_high
      WHERE a.state='active' AND v_clan IN(a.clan_low,a.clan_high))>=2
      OR (SELECT count(*) FROM territory_clan_land_lab.alliances a
      JOIN public.clans l ON l.id=a.clan_low JOIN public.clans h ON h.id=a.clan_high
      WHERE a.state='active' AND v_other IN(a.clan_low,a.clan_high))>=2
      THEN RAISE EXCEPTION 'land_alliance_limit'; END IF;
  END IF;
  UPDATE territory_clan_land_lab.alliances SET state=v_next,changed_at=v_now WHERE operation_id=p_op;
  RETURN v_next;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE='55P03';
END $ally_response$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.respond_alliance(uuid,boolean) FROM PUBLIC,anon,authenticated;

CREATE FUNCTION territory_clan_land_lab.end_alliance(p_op uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $ally_end$
DECLARE v_clan uuid:=territory_clan_land_lab.expansion_captain(); v_row territory_clan_land_lab.alliances%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM territory_clan_land_lab.alliances WHERE operation_id=p_op FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_clan NOT IN(v_row.clan_low,v_row.clan_high) THEN RAISE EXCEPTION 'land_permission'; END IF;
  IF v_row.state='ended' THEN RETURN 'ended'; END IF;
  IF v_row.state<>'active' THEN RAISE EXCEPTION 'land_alliance_not_active'; END IF;
  UPDATE territory_clan_land_lab.alliances SET state='ended',changed_at=clock_timestamp() WHERE operation_id=p_op;
  RETURN 'ended';
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE='55P03';
END $ally_end$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.end_alliance(uuid) FROM PUBLIC,anon,authenticated;

-- Base open_contest already locks BOTH clans NOWAIT before inserting.
-- This trigger adds only a lab restriction; legacy ordinary wars unchanged.
CREATE FUNCTION territory_clan_land_lab.guard_allied_contest()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $allied_guard$
BEGIN
  IF EXISTS(SELECT 1 FROM territory_clan_land_lab.alliances WHERE state='active'
    AND clan_low=least(NEW.attacker_clan_id,NEW.defender_clan_id)
    AND clan_high=greatest(NEW.attacker_clan_id,NEW.defender_clan_id)) THEN RAISE EXCEPTION 'land_allied'; END IF;
  RETURN NEW;
END $allied_guard$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.guard_allied_contest() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER lab_guard_allied_contest BEFORE INSERT ON territory_clan_land_lab.contests
FOR EACH ROW EXECUTE FUNCTION territory_clan_land_lab.guard_allied_contest();

CREATE FUNCTION territory_clan_land_lab.begin_fortification(p_op uuid,p_region text,p_revision bigint)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $fort_begin$
DECLARE v_clan uuid:=territory_clan_land_lab.expansion_captain(); v_region territory_clan_land_lab.regions%ROWTYPE; v_old territory_clan_land_lab.fortification_builds%ROWTYPE; v_level int; v_now timestamptz;
BEGIN
  IF p_op IS NULL OR p_region IS NULL OR p_revision IS NULL OR p_revision<=0 THEN RAISE EXCEPTION 'land_bad_request'; END IF;
  SELECT * INTO v_old FROM territory_clan_land_lab.fortification_builds WHERE operation_id=p_op;
  IF FOUND THEN
    IF v_old.actor_id<>auth.uid() OR v_old.owner_clan_id<>v_clan OR v_old.region_id<>p_region
      OR v_old.ownership_revision<>p_revision THEN RAISE EXCEPTION 'land_operation_conflict'; END IF;
    RETURN p_op;
  END IF;
  SELECT * INTO v_region FROM territory_clan_land_lab.regions WHERE region_id=p_region FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_region.owner_clan_id IS DISTINCT FROM v_clan OR v_region.revision<>p_revision
    THEN RAISE EXCEPTION 'land_stale_revision'; END IF;
  v_now:=clock_timestamp();
  IF EXISTS(SELECT 1 FROM territory_clan_land_lab.contests WHERE region_id=p_region AND (state='bound' OR(state='pending' AND expires_at>v_now)))
    THEN RAISE EXCEPTION 'land_contest_busy'; END IF;
  IF EXISTS(SELECT 1 FROM territory_clan_land_lab.fortification_builds WHERE region_id=p_region AND ownership_revision=p_revision AND completed_at IS NULL)
    THEN RAISE EXCEPTION 'land_fort_busy'; END IF;
  SELECT coalesce(max(target_level),0)+1 INTO v_level FROM territory_clan_land_lab.fortification_builds
    WHERE region_id=p_region AND ownership_revision=p_revision AND completed_at IS NOT NULL;
  IF v_level>3 THEN RAISE EXCEPTION 'land_fort_max'; END IF;
  INSERT INTO territory_clan_land_lab.fortification_builds(operation_id,actor_id,region_id,owner_clan_id,ownership_revision,target_level,started_at,ready_at)
    VALUES(p_op,auth.uid(),p_region,v_clan,p_revision,v_level,v_now,v_now+interval '12 hours');
  RETURN p_op;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE='55P03';
WHEN unique_violation THEN RAISE EXCEPTION 'land_fort_busy';
END $fort_begin$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.begin_fortification(uuid,text,bigint) FROM PUBLIC,anon,authenticated;

CREATE FUNCTION territory_clan_land_lab.complete_fortification(p_op uuid)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $fort_done$
DECLARE v_clan uuid:=territory_clan_land_lab.expansion_captain(); v_row territory_clan_land_lab.fortification_builds%ROWTYPE; v_region territory_clan_land_lab.regions%ROWTYPE; v_now timestamptz;
BEGIN
  SELECT * INTO v_row FROM territory_clan_land_lab.fortification_builds WHERE operation_id=p_op FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_row.owner_clan_id<>v_clan THEN RAISE EXCEPTION 'land_permission'; END IF;
  IF v_row.completed_at IS NOT NULL THEN RETURN v_row.target_level; END IF;
  SELECT * INTO v_region FROM territory_clan_land_lab.regions WHERE region_id=v_row.region_id FOR UPDATE NOWAIT;
  IF NOT FOUND OR v_region.owner_clan_id IS DISTINCT FROM v_clan OR v_region.revision<>v_row.ownership_revision
    THEN RAISE EXCEPTION 'land_stale_revision'; END IF;
  v_now:=clock_timestamp();
  IF v_now<v_row.ready_at THEN RAISE EXCEPTION 'land_fort_not_ready'; END IF;
  IF EXISTS(SELECT 1 FROM territory_clan_land_lab.contests WHERE region_id=v_row.region_id AND (state='bound' OR(state='pending' AND expires_at>v_now)))
    THEN RAISE EXCEPTION 'land_contest_busy'; END IF;
  -- No currency/combat stat changes; one non-additive defense window per completed level.
  UPDATE territory_clan_land_lab.regions SET protected_until=greatest(protected_until,v_now+(v_row.target_level*6)*interval '1 hour')
    WHERE region_id=v_row.region_id;
  UPDATE territory_clan_land_lab.fortification_builds SET completed_at=v_now WHERE operation_id=p_op;
  RETURN v_row.target_level;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'land_retry' USING ERRCODE='55P03';
END $fort_done$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.complete_fortification(uuid) FROM PUBLIC,anon,authenticated;

-- Record only a new successful terminal outcome, using existing season interval.
-- Never call clan_season_ensure, change ratings/medals, create calendar or rewards.
CREATE FUNCTION territory_clan_land_lab.score_contest_season()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $land_season$
DECLARE v_season int; v_count int;
BEGIN
  IF NEW.state<>'settled' OR OLD.state='settled' OR NEW.outcome NOT IN('captured','defended','draw') THEN RETURN NEW; END IF;
  -- Coordinate with existing rollover. Retry settlement instead of crossing archive boundary.
  IF NOT pg_try_advisory_xact_lock(174901,1) THEN RAISE EXCEPTION 'land_retry' USING ERRCODE='55P03'; END IF;
  SELECT min(id),count(*) INTO v_season,v_count FROM public.clan_seasons
    WHERE NOT archived AND started_at<=NEW.finished_at AND NEW.finished_at<ends_at;
  IF v_count<>1 THEN RETURN NEW; END IF;
  -- A walkover still settles the land, but does not farm seasonal points.
  -- Existing strike/resolver has already verified the authoritative totals.
  IF NOT EXISTS(SELECT 1 FROM public.clan_war_strikes WHERE war_id=NEW.war_id AND clan_id=NEW.attacker_clan_id AND score>0)
    OR NOT EXISTS(SELECT 1 FROM public.clan_war_strikes WHERE war_id=NEW.war_id AND clan_id=NEW.defender_clan_id AND score>0)
    THEN RETURN NEW; END IF;
  INSERT INTO territory_clan_land_lab.season_scored_pairs(operation_id,season_id,clan_low,clan_high,score_day)
    VALUES(NEW.operation_id,v_season,least(NEW.attacker_clan_id,NEW.defender_clan_id),
      greatest(NEW.attacker_clan_id,NEW.defender_clan_id),(NEW.finished_at AT TIME ZONE 'UTC')::date)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN NEW; END IF;
  INSERT INTO territory_clan_land_lab.season_ledger(operation_id,clan_id,season_id,name,tag,outcome,points,scored_at)
    SELECT NEW.operation_id,c.id,v_season,c.name,c.tag,NEW.outcome,
      CASE NEW.outcome WHEN 'captured' THEN 3 WHEN 'defended' THEN 2 ELSE 1 END,NEW.finished_at
    FROM public.clans c WHERE
      (NEW.outcome='captured' AND c.id=NEW.attacker_clan_id) OR
      (NEW.outcome='defended' AND c.id=NEW.defender_clan_id) OR
      (NEW.outcome='draw' AND c.id IN(NEW.attacker_clan_id,NEW.defender_clan_id));
  RETURN NEW;
END $land_season$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.score_contest_season() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER lab_score_contest_season AFTER UPDATE OF state ON territory_clan_land_lab.contests
FOR EACH ROW EXECUTE FUNCTION territory_clan_land_lab.score_contest_season();

-- Read only: participant diplomacy, own fortification state, and territorial
-- standings for requested existing season. No private actor IDs or rewards.
CREATE FUNCTION territory_clan_land_lab.expansion_snapshot(p_season int)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=''
AS $exp_snapshot$
DECLARE v_clan uuid; v_alliances jsonb; v_forts jsonb; v_standings jsonb; v_season jsonb; v_hall jsonb; v_goals jsonb; v_titles jsonb;
BEGIN
  SELECT m.clan_id INTO v_clan FROM public.clan_members m JOIN public.players p ON p.id=m.player_id AND NOT p.banned
    JOIN public.clans c ON c.id=m.clan_id WHERE m.player_id=auth.uid();
  IF NOT FOUND THEN RAISE EXCEPTION 'land_permission'; END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',a.operation_id,
    'state',CASE WHEN c.id IS NULL THEN 'unavailable' WHEN a.state='pending' AND a.expires_at<=statement_timestamp() THEN 'expired' ELSE a.state END,
    'direction',CASE WHEN a.requester=v_clan THEN 'outgoing' ELSE 'incoming' END,'name',c.name,'tag',c.tag)
    ORDER BY a.changed_at DESC,a.operation_id),'[]'::jsonb) INTO v_alliances
    FROM (SELECT * FROM territory_clan_land_lab.alliances WHERE v_clan IN(clan_low,clan_high)
      ORDER BY (state IN('active','pending')) DESC,changed_at DESC,operation_id LIMIT 20) a
    LEFT JOIN public.clans c ON c.id=CASE WHEN a.clan_low=v_clan THEN a.clan_high ELSE a.clan_low END;
  SELECT coalesce(jsonb_agg(jsonb_build_object('region_id',r.region_id,'revision',r.revision,
    'level',coalesce((SELECT max(b.target_level) FROM territory_clan_land_lab.fortification_builds b WHERE b.region_id=r.region_id
      AND b.ownership_revision=r.revision AND b.completed_at IS NOT NULL),0),
    'build_until_ms',(SELECT (extract(epoch FROM b.ready_at)*1000)::bigint FROM territory_clan_land_lab.fortification_builds b
      WHERE b.region_id=r.region_id AND b.ownership_revision=r.revision AND b.completed_at IS NULL))
    ORDER BY r.region_id),'[]'::jsonb) INTO v_forts FROM territory_clan_land_lab.regions r WHERE r.owner_clan_id=v_clan;
  SELECT jsonb_build_object('id',id,'archived',archived,'ends_ms',(extract(epoch FROM ends_at)*1000)::bigint)
    INTO v_season FROM public.clan_seasons WHERE id=p_season;
  SELECT coalesce(jsonb_agg(jsonb_build_object('name',r.name,'tag',r.tag,'points',r.points,
    'captures',r.captures,'defenses',r.defenses,'draws',r.draws) ORDER BY r.points DESC,r.captures DESC,r.defenses DESC,r.clan_id),'[]'::jsonb)
    INTO v_standings FROM (
      SELECT l.clan_id,(array_agg(name ORDER BY scored_at DESC,operation_id))[1] AS name,
        (array_agg(tag ORDER BY scored_at DESC,operation_id))[1] AS tag,sum(points) AS points,
        count(*) FILTER(WHERE outcome='captured') AS captures,count(*) FILTER(WHERE outcome='defended') AS defenses,
        count(*) FILTER(WHERE outcome='draw') AS draws FROM territory_clan_land_lab.season_ledger l
      WHERE season_id=p_season AND v_season IS NOT NULL GROUP BY l.clan_id
      ORDER BY points DESC,captures DESC,defenses DESC,l.clan_id LIMIT 50) r;
  -- Archive from immutable territorial ledger, not current mutable names/rating.
  SELECT coalesce(jsonb_agg(jsonb_build_object('season_id',r.season_id,'rank',r.rk,
    'name',r.name,'tag',r.tag,'points',r.points) ORDER BY r.season_id DESC,r.rk),'[]'::jsonb)
    INTO v_hall FROM (
      SELECT x.*,row_number() OVER(PARTITION BY x.season_id ORDER BY x.points DESC,x.captures DESC,x.defenses DESC,x.clan_id) AS rk
      FROM (
        SELECT l.season_id,l.clan_id,(array_agg(l.name ORDER BY l.scored_at DESC,l.operation_id))[1] AS name,
          (array_agg(l.tag ORDER BY l.scored_at DESC,l.operation_id))[1] AS tag,sum(l.points) AS points,
          count(*) FILTER(WHERE l.outcome='captured') AS captures,count(*) FILTER(WHERE l.outcome='defended') AS defenses
        FROM territory_clan_land_lab.season_ledger l
        JOIN (SELECT id FROM public.clan_seasons WHERE archived ORDER BY id DESC LIMIT 10) s ON s.id=l.season_id
        GROUP BY l.season_id,l.clan_id
      ) x
    ) r WHERE r.rk<=3;
  -- Collective objectives use the same anti-farm receipts as the leaderboard.
  -- No client counters, XP/currency, claiming or reward grants.
  IF v_season IS NOT NULL THEN
    SELECT jsonb_build_object('points',least(coalesce(sum(l.points),0),6),
      'rivals',least(count(DISTINCT CASE WHEN p.clan_low=v_clan THEN p.clan_high ELSE p.clan_low END),2),
      'captures',least(count(*) FILTER(WHERE l.outcome='captured'),1),
      'defenses',least(count(*) FILTER(WHERE l.outcome='defended'),1))
      INTO v_goals FROM territory_clan_land_lab.season_ledger l
      JOIN territory_clan_land_lab.season_scored_pairs p ON p.operation_id=l.operation_id AND p.season_id=l.season_id
      WHERE l.clan_id=v_clan AND l.season_id=p_season;
  END IF;
  -- Historical distinctions, not equipable inventory. A captured fort remains
  -- historical evidence but does not carry any shield/stat to the new owner.
  SELECT jsonb_build_object(
    'first_capture',EXISTS(SELECT 1 FROM territory_clan_land_lab.season_ledger WHERE clan_id=v_clan AND outcome='captured'),
    'first_defense',EXISTS(SELECT 1 FROM territory_clan_land_lab.season_ledger WHERE clan_id=v_clan AND outcome='defended'),
    'fortress',EXISTS(SELECT 1 FROM territory_clan_land_lab.fortification_builds WHERE owner_clan_id=v_clan AND target_level=3 AND completed_at IS NOT NULL),
    'season_veteran',EXISTS(SELECT 1 FROM territory_clan_land_lab.season_ledger WHERE clan_id=v_clan GROUP BY season_id HAVING sum(points)>=6))
    INTO v_titles;
  RETURN jsonb_build_object('goals',v_goals,'titles',v_titles,'alliances',v_alliances,'fortifications',v_forts,'season',v_season,'standings',v_standings,'hall_of_fame',v_hall);
END $exp_snapshot$;
REVOKE ALL ON FUNCTION territory_clan_land_lab.expansion_snapshot(int) FROM PUBLIC,anon,authenticated;
COMMIT;
