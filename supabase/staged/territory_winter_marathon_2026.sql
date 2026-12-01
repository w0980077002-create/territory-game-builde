-- Apply inactive, verify the published build, then set starts_at to clock_timestamp().
BEGIN;
SET LOCAL lock_timeout = '4s';

CREATE TABLE territory_private.winter_marathon_2026 (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  starts_at timestamptz,
  ends_at timestamptz NOT NULL DEFAULT '2026-12-15 00:00 Europe/Kyiv',
  max_hp bigint NOT NULL DEFAULT 150000000 CHECK (max_hp > 0),
  hp bigint NOT NULL DEFAULT 150000000 CHECK (hp BETWEEN 0 AND max_hp),
  settled_on date,
  finished_at timestamptz,
  last_hitter uuid REFERENCES public.players(id),
  CHECK (starts_at IS NULL OR starts_at < ends_at)
);
INSERT INTO territory_private.winter_marathon_2026 DEFAULT VALUES;

CREATE TABLE territory_private.winter_marathon_players_2026 (
  player_id uuid PRIMARY KEY REFERENCES public.players(id),
  automated boolean NOT NULL,
  damage bigint NOT NULL CHECK (damage > 0),
  hits integer NOT NULL CHECK (hits > 0),
  recent_hits timestamptz[] NOT NULL CHECK (cardinality(recent_hits) BETWEEN 1 AND 5)
);
CREATE TABLE territory_private.winter_marathon_days_2026 (
  day date NOT NULL,
  player_id uuid NOT NULL REFERENCES territory_private.winter_marathon_players_2026(player_id),
  damage bigint NOT NULL CHECK (damage > 0),
  hits integer NOT NULL CHECK (hits > 0),
  last_hit_at timestamptz NOT NULL,
  PRIMARY KEY (day, player_id)
);
CREATE INDEX winter_marathon_days_player_2026 ON territory_private.winter_marathon_days_2026(player_id);
CREATE TABLE territory_private.winter_marathon_results_2026 (
  period text PRIMARY KEY,
  leaders jsonb NOT NULL,
  settled_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE territory_private.winter_marathon_milestones_2026 (
  percent integer PRIMARY KEY CHECK (percent IN (10,20,30,40,50,60,70,80,90,100)),
  reached_at timestamptz NOT NULL
);
CREATE TABLE territory_private.winter_marathon_rewards_2026 (
  player_id uuid REFERENCES public.players(id),
  source text,
  bundle jsonb NOT NULL,
  place integer CHECK (place BETWEEN 1 AND 20),
  claimed_at timestamptz,
  PRIMARY KEY (player_id, source)
);
ALTER TABLE territory_private.winter_marathon_2026 ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_private.winter_marathon_players_2026 ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_private.winter_marathon_days_2026 ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_private.winter_marathon_results_2026 ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_private.winter_marathon_milestones_2026 ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_private.winter_marathon_rewards_2026 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON territory_private.winter_marathon_2026, territory_private.winter_marathon_players_2026,
  territory_private.winter_marathon_days_2026, territory_private.winter_marathon_results_2026,
  territory_private.winter_marathon_milestones_2026, territory_private.winter_marathon_rewards_2026
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION territory_private.winter_marathon_bundle_2026(
  gold integer DEFAULT 0, gems integer DEFAULT 0, elixirs integer DEFAULT 0,
  stones integer DEFAULT 0, resources integer DEFAULT 0, fragments integer DEFAULT 0,
  awakening integer DEFAULT 0, ingredients integer DEFAULT 0
) RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT jsonb_build_object('gold',gold,'gems',gems,'elixirs',elixirs,'stones',stones,
    'resources',resources,'fragments',fragments,'awakening',awakening,'ingredients',ingredients);
$$;

CREATE FUNCTION territory_private.winter_marathon_rank_bundle_2026(p_place bigint, p_multiplier integer)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT territory_private.winter_marathon_bundle_2026(q * 1000 * p_multiplier,
    q * 5 * p_multiplier, q * p_multiplier, q * p_multiplier, q * p_multiplier, f * p_multiplier)
  FROM (SELECT CASE
      WHEN p_place = 1 THEN 100 WHEN p_place = 2 THEN 90 WHEN p_place = 3 THEN 80
      WHEN p_place <= 5 THEN 70 WHEN p_place <= 10 THEN 60 WHEN p_place <= 15 THEN 40
      WHEN p_place <= 20 THEN 30 ELSE 10 END AS q,
    CASE WHEN p_place = 1 THEN 3 WHEN p_place <= 3 THEN 2 WHEN p_place <= 20 THEN 1 ELSE 0 END AS f) v;
$$;

CREATE FUNCTION territory_private.winter_marathon_ranks_2026(p_day date)
RETURNS TABLE(place bigint, player_id uuid, name text, damage bigint, hits bigint)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT row_number() OVER (ORDER BY s.damage DESC,s.last_hit_at,s.player_id),
    s.player_id,left(coalesce(nullif(p.display_name,''),'Герой'),32),s.damage,s.hits
  FROM (
    SELECT d.player_id,d.damage,d.hits::bigint,d.last_hit_at
    FROM territory_private.winter_marathon_days_2026 d WHERE d.day=p_day AND d.hits>=5
    UNION ALL
    SELECT d.player_id,d.damage,d.hits::bigint,d.recent_hits[cardinality(d.recent_hits)]
    FROM territory_private.winter_marathon_players_2026 d WHERE p_day IS NULL AND d.hits>=5
  ) s
  JOIN public.players p ON p.id=s.player_id
  JOIN territory_private.winter_marathon_players_2026 w ON w.player_id=s.player_id
  WHERE NOT w.automated AND NOT coalesce(p.banned,false)
    AND NOT EXISTS (SELECT 1 FROM territory_private.owner_test_bots_v1 b WHERE b.player_id=s.player_id)
  ORDER BY s.damage DESC,s.last_hit_at,s.player_id;
$$;

CREATE FUNCTION territory_private.winter_marathon_close_period_2026(p_day date)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_period text := coalesce(to_char(p_day,'YYYY-MM-DD'),'final');
BEGIN
  WITH ranked AS MATERIALIZED (
    SELECT * FROM territory_private.winter_marathon_ranks_2026(p_day)
  ), closed_period AS (
    INSERT INTO territory_private.winter_marathon_results_2026(period,leaders)
    SELECT v_period, coalesce(jsonb_agg(jsonb_build_object(
      'rank',place,'name',name,'damage',damage,'hits',hits) ORDER BY place)
      FILTER (WHERE place<=20),'[]'::jsonb)
    FROM ranked
    ON CONFLICT DO NOTHING
    RETURNING period
  )
  INSERT INTO territory_private.winter_marathon_rewards_2026(player_id,source,bundle,place)
  SELECT r.player_id,c.period,territory_private.winter_marathon_rank_bundle_2026(
    r.place,CASE WHEN p_day IS NULL THEN 3 ELSE 1 END),
    CASE WHEN r.place<=20 THEN r.place::integer END
  FROM ranked r CROSS JOIN closed_period c
  WHERE p_day IS NOT NULL OR r.place<=20

  UNION ALL

  SELECT r.player_id,'medal',territory_private.winter_marathon_bundle_2026(),NULL
  FROM ranked r CROSS JOIN closed_period
  WHERE p_day IS NULL AND r.place>20

  UNION ALL

  SELECT r.player_id,'attendance:'||a.days::text,
    territory_private.winter_marathon_rank_bundle_2026(NULL,a.days),NULL
  FROM ranked r CROSS JOIN closed_period
  CROSS JOIN LATERAL (
    SELECT count(*)::integer AS days FROM territory_private.winter_marathon_days_2026 h
    WHERE h.player_id=r.player_id AND h.day<=p_day AND h.hits>=5
  ) a
  WHERE p_day IS NOT NULL AND a.days IN (3,5,7,10,14)
  ON CONFLICT DO NOTHING;
END;
$$;

-- Call only under the singleton event lock. Date windows are Kiev calendar dates.
CREATE FUNCTION territory_private.winter_marathon_settle_2026(p_now timestamptz)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  e territory_private.winter_marathon_2026%ROWTYPE;
  v_last_day date;
  v_day date;
BEGIN
  SELECT * INTO STRICT e FROM territory_private.winter_marathon_2026 WHERE id FOR UPDATE;
  IF e.starts_at IS NULL OR p_now<e.starts_at OR e.finished_at IS NOT NULL THEN RETURN; END IF;

  v_day := coalesce(e.settled_on+1,(e.starts_at AT TIME ZONE 'Europe/Kyiv')::date);
  v_last_day := CASE
    WHEN p_now>=e.ends_at THEN ((e.ends_at-interval '1 microsecond') AT TIME ZONE 'Europe/Kyiv')::date
    WHEN e.hp=0 THEN (p_now AT TIME ZONE 'Europe/Kyiv')::date
    ELSE (p_now AT TIME ZONE 'Europe/Kyiv')::date-1
  END;
  WHILE v_day<=v_last_day LOOP
    PERFORM territory_private.winter_marathon_close_period_2026(v_day);
    UPDATE territory_private.winter_marathon_2026 SET settled_on=v_day WHERE id;
    v_day := v_day+1;
  END LOOP;
  IF p_now>=e.ends_at OR e.hp=0 THEN
    PERFORM territory_private.winter_marathon_close_period_2026(NULL);
    UPDATE territory_private.winter_marathon_2026
      SET finished_at=least(p_now,e.ends_at) WHERE id;
  END IF;
END;
$$;

CREATE FUNCTION territory_private.winter_marathon_collective_2026(p_before bigint, p_now timestamptz)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  e territory_private.winter_marathon_2026%ROWTYPE;
  v_percent integer;
  v_bundle jsonb;
BEGIN
  SELECT * INTO STRICT e FROM territory_private.winter_marathon_2026 WHERE id;
  FOR v_percent IN SELECT n FROM generate_series(10,100,10) n
    WHERE (e.max_hp-p_before)::numeric*100<n::numeric*e.max_hp
      AND (e.max_hp-e.hp)::numeric*100>=n::numeric*e.max_hp ORDER BY n
  LOOP
    INSERT INTO territory_private.winter_marathon_milestones_2026 VALUES (v_percent,p_now)
      ON CONFLICT DO NOTHING;
    CONTINUE WHEN NOT FOUND;
    v_bundle := CASE v_percent
      WHEN 10 THEN territory_private.winter_marathon_bundle_2026(gold=>100000)
      WHEN 20 THEN territory_private.winter_marathon_bundle_2026(resources=>50)
      WHEN 30 THEN territory_private.winter_marathon_bundle_2026(elixirs=>100)
      WHEN 40 THEN territory_private.winter_marathon_bundle_2026(stones=>100)
      WHEN 50 THEN territory_private.winter_marathon_bundle_2026(gems=>500)
      WHEN 60 THEN territory_private.winter_marathon_bundle_2026(fragments=>3)
      WHEN 70 THEN territory_private.winter_marathon_bundle_2026(ingredients=>1)
      WHEN 80 THEN territory_private.winter_marathon_rank_bundle_2026(1,1)
      WHEN 90 THEN territory_private.winter_marathon_bundle_2026(awakening=>1)
      WHEN 100 THEN territory_private.winter_marathon_bundle_2026(500000,1000,200,200,100,3,1,1)
    END;
    INSERT INTO territory_private.winter_marathon_rewards_2026(player_id,source,bundle)
    SELECT w.player_id,'collective:'||v_percent::text,v_bundle
    FROM territory_private.winter_marathon_players_2026 w JOIN public.players p ON p.id=w.player_id
    WHERE w.hits>=CASE WHEN v_percent=100 THEN 25 ELSE 5 END
      AND NOT w.automated AND NOT coalesce(p.banned,false)
      AND NOT EXISTS (SELECT 1 FROM territory_private.owner_test_bots_v1 b WHERE b.player_id=w.player_id);
  END LOOP;
END;
$$;

-- One combat entry point for players and the ten existing owner-controlled characters.
CREATE FUNCTION territory_private.winter_marathon_hit_2026(p_id uuid)
RETURNS bigint LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  e territory_private.winter_marathon_2026%ROWTYPE;
  v_now timestamptz;
  v_day date;
  v_level integer;
  v_attack integer;
  v_hits timestamptz[];
  v_bot boolean;
  v_damage bigint;
BEGIN
  SELECT * INTO STRICT e FROM territory_private.winter_marathon_2026 WHERE id FOR UPDATE;
  v_now := clock_timestamp();
  IF e.starts_at IS NULL OR v_now<e.starts_at OR v_now>=e.ends_at OR e.hp=0
    OR e.finished_at IS NOT NULL THEN RAISE EXCEPTION 'winter_marathon_closed'; END IF;
  SELECT level,attack INTO v_level,v_attack FROM public.players
    WHERE id=p_id AND NOT coalesce(banned,false);
  IF NOT FOUND THEN RAISE EXCEPTION 'winter_marathon_player_unavailable'; END IF;

  SELECT coalesce(array_agg(t ORDER BY t),'{}'::timestamptz[]) INTO v_hits
  FROM territory_private.winter_marathon_players_2026 w
  CROSS JOIN LATERAL unnest(w.recent_hits) t
  WHERE w.player_id=p_id AND t>v_now-interval '1 hour';
  IF cardinality(v_hits)>=5 THEN RAISE EXCEPTION 'winter_marathon_hourly_limit'; END IF;
  IF v_hits[cardinality(v_hits)]>v_now-interval '60 seconds' THEN
    RAISE EXCEPTION 'winter_marathon_cooldown';
  END IF;

  PERFORM territory_private.winter_marathon_settle_2026(v_now);
  v_day := (v_now AT TIME ZONE 'Europe/Kyiv')::date;
  SELECT EXISTS (SELECT 1 FROM territory_private.owner_test_bots_v1 WHERE player_id=p_id) INTO v_bot;
  -- Same server-owned stats, caps and variance as the Mortarion raid.
  v_damage := least(e.hp,greatest(100,floor(
    (1500+least(2500,greatest(20,coalesce(v_attack,20)))*11+
     least(100,greatest(1,coalesce(v_level,1)))*150)*(0.90+random()*0.20)
  ))::bigint);
  UPDATE territory_private.winter_marathon_2026
    SET hp=hp-v_damage,last_hitter=CASE WHEN hp=v_damage THEN p_id ELSE last_hitter END WHERE id;
  INSERT INTO territory_private.winter_marathon_players_2026 AS w
    VALUES (p_id,v_bot,v_damage,1,array_append(v_hits,v_now))
    ON CONFLICT (player_id) DO UPDATE SET damage=w.damage+excluded.damage,
      hits=w.hits+1,recent_hits=excluded.recent_hits,automated=w.automated OR excluded.automated;
  INSERT INTO territory_private.winter_marathon_days_2026 AS d
    VALUES (v_day,p_id,v_damage,1,v_now)
    ON CONFLICT (day,player_id) DO UPDATE SET damage=d.damage+excluded.damage,
      hits=d.hits+1,last_hit_at=excluded.last_hit_at;

  PERFORM territory_private.winter_marathon_collective_2026(e.hp,v_now);
  IF e.hp=v_damage THEN
    IF NOT v_bot THEN
      INSERT INTO territory_private.winter_marathon_rewards_2026(player_id,source,bundle)
      VALUES (p_id,'last-hit',territory_private.winter_marathon_rank_bundle_2026(1,1));
    END IF;
    PERFORM territory_private.winter_marathon_settle_2026(v_now);
  END IF;
  RETURN v_damage;
END;
$$;

CREATE FUNCTION public.territory_winter_marathon_state_v1()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_uid uuid := auth.uid();
  e territory_private.winter_marathon_2026%ROWTYPE;
  v_now timestamptz := statement_timestamp();
  v_day date := (v_now AT TIME ZONE 'Europe/Kyiv')::date;
  v_hits timestamptz[];
  v_next timestamptz;
  v_top_day jsonb;
  v_top_all jsonb;
BEGIN
  IF v_uid IS NULL OR NOT EXISTS (SELECT 1 FROM public.players WHERE id=v_uid AND NOT coalesce(banned,false))
    THEN RAISE EXCEPTION 'winter_marathon_player_unavailable'; END IF;
  SELECT * INTO STRICT e FROM territory_private.winter_marathon_2026 WHERE id;
  IF e.starts_at IS NULL OR v_now<e.starts_at THEN RETURN jsonb_build_object('visible',false); END IF;

  SELECT coalesce(array_agg(t ORDER BY t),'{}'::timestamptz[]) INTO v_hits
  FROM territory_private.winter_marathon_players_2026 w
  CROSS JOIN LATERAL unnest(w.recent_hits) t
  WHERE w.player_id=v_uid AND t>v_now-interval '1 hour';
  v_next := greatest(v_hits[cardinality(v_hits)]+interval '60 seconds',
    CASE WHEN cardinality(v_hits)=5 THEN v_hits[1]+interval '1 hour' END);

  IF e.finished_at IS NOT NULL OR v_now>=e.ends_at THEN
    v_day := ((least(coalesce(e.finished_at,e.ends_at),e.ends_at-interval '1 microsecond')) AT TIME ZONE 'Europe/Kyiv')::date;
  END IF;
  SELECT leaders INTO v_top_day FROM territory_private.winter_marathon_results_2026 WHERE period=to_char(v_day,'YYYY-MM-DD');
  SELECT leaders INTO v_top_all FROM territory_private.winter_marathon_results_2026 WHERE period='final';
  RETURN jsonb_build_object('visible',true,'active',e.finished_at IS NULL AND v_now<e.ends_at,
    'hp',e.hp,'maxHp',e.max_hp,'endsAt',e.ends_at,'serverNow',v_now,'nextHitAt',v_next,
    'hitResets',to_jsonb(ARRAY(SELECT t+interval '1 hour' FROM unnest(v_hits) t)),'nextDayAt',least((v_day+1)::timestamp AT TIME ZONE 'Europe/Kyiv',e.ends_at),
    'dayDamage',coalesce((SELECT damage FROM territory_private.winter_marathon_days_2026 WHERE day=v_day AND player_id=v_uid),0),
    'dayHits',coalesce((SELECT hits FROM territory_private.winter_marathon_days_2026 WHERE day=v_day AND player_id=v_uid),0),
    'totalDamage',coalesce((SELECT damage FROM territory_private.winter_marathon_players_2026 WHERE player_id=v_uid),0),
    'totalHits',coalesce((SELECT hits FROM territory_private.winter_marathon_players_2026 WHERE player_id=v_uid),0),
    'activeDays',(SELECT count(*) FROM territory_private.winter_marathon_days_2026 WHERE player_id=v_uid AND hits>=5),
    'milestones',(SELECT coalesce(jsonb_agg(percent ORDER BY percent),'[]'::jsonb) FROM territory_private.winter_marathon_milestones_2026),
    'pending',(SELECT coalesce(jsonb_agg(source ORDER BY source),'[]'::jsonb) FROM territory_private.winter_marathon_rewards_2026 WHERE player_id=v_uid AND claimed_at IS NULL),
    'dailyTop',coalesce(v_top_day,(SELECT jsonb_agg(jsonb_build_object('rank',place,'name',name,'damage',damage,'hits',hits) ORDER BY place)
      FROM (SELECT * FROM territory_private.winter_marathon_ranks_2026(v_day) LIMIT 20) q),'[]'::jsonb),
    'overallTop',coalesce(v_top_all,(SELECT jsonb_agg(jsonb_build_object('rank',place,'name',name,'damage',damage,'hits',hits) ORDER BY place)
      FROM (SELECT * FROM territory_private.winter_marathon_ranks_2026(NULL) LIMIT 20) q),'[]'::jsonb));
END;
$$;

CREATE FUNCTION public.territory_winter_marathon_hit_v1()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_damage bigint;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'winter_marathon_auth_required'; END IF;
  v_damage := territory_private.winter_marathon_hit_2026(auth.uid());
  -- The state RPC needs a fresh statement timestamp after waiting on the event lock.
  RETURN jsonb_build_object('hitDamage',v_damage);
END;
$$;

CREATE FUNCTION territory_private.winter_marathon_tick_2026()
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  e territory_private.winter_marathon_2026%ROWTYPE;
  b record;
  v_now timestamptz;
  v_reason text;
BEGIN
  SELECT * INTO STRICT e FROM territory_private.winter_marathon_2026 WHERE id FOR UPDATE;
  v_now := clock_timestamp();
  IF e.starts_at IS NULL OR v_now<e.starts_at OR e.finished_at IS NOT NULL THEN RETURN; END IF;
  PERFORM territory_private.winter_marathon_settle_2026(v_now);
  IF v_now>=e.ends_at OR e.hp=0 THEN RETURN; END IF;
  FOR b IN SELECT player_id FROM territory_private.owner_test_bots_v1
    WHERE slot BETWEEN 1 AND 10 AND auto_mortarion ORDER BY slot FOR UPDATE SKIP LOCKED
  LOOP
    BEGIN
      PERFORM territory_private.winter_marathon_hit_2026(b.player_id);
    EXCEPTION WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_reason = MESSAGE_TEXT;
      IF v_reason='winter_marathon_closed' THEN EXIT; END IF;
      IF v_reason NOT IN ('winter_marathon_hourly_limit','winter_marathon_cooldown','winter_marathon_player_unavailable')
        THEN RAISE; END IF;
    END;
  END LOOP;
END;
$$;

-- The first five IDs are the complete renewable gathering catalog used by
-- crafting, including the routinely gathered magic crystal.
CREATE FUNCTION territory_private.winter_marathon_items_2026()
RETURNS TABLE(id text, category text, item jsonb)
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT v.id,v.category,jsonb_build_object('id',v.id,'name',v.name,'icon',v.icon,
    'type','material','rarity',v.rarity,'description',v.description)
  FROM (VALUES
    ('gather-ore','resources','Железная руда','⛏️','common','Ресурс профессий.'),
    ('gather-herb','resources','Лекарственная трава','🌿','common','Ресурс профессий.'),
    ('gather-wood','resources','Древесина','🪵','common','Ресурс профессий.'),
    ('gather-crystal','resources','Магический кристалл','💎','rare','Ресурс профессий.'),
    ('gather-hide','resources','Шкура','🐾','common','Ресурс профессий.'),
    ('trial_component_guardian_shard','ingredients','Осколок силы Стража','✦','epic','Редкий ингредиент из Испытаний.'),
    ('trial_component_trial_essence','ingredients','Эссенция Испытаний','✦','epic','Редкий ингредиент из Испытаний.'),
    ('trial_component_ancient_mechanism','ingredients','Древний механизм','✦','epic','Редкий ингредиент из Испытаний.'),
    ('cow_awakening_stone','awakening','Камень пробуждения','💜','legendary','Камень пробуждения спутника.')
  ) v(id,category,name,icon,rarity,description)
  UNION ALL
  SELECT v.id,'elixirs',jsonb_build_object('id',v.id,'name',v.name,'icon',v.icon,
    'type','elixir','rarity',v.rarity,'description',v.description,
    'effect',jsonb_build_object('stat',v.stat,'value',v.amount,'duration','battle'))
  FROM (VALUES
    ('shop_elixir_atk','Эликсир силы','💪','rare','+10 к атаке на один бой','attack',10),
    ('shop_elixir_def','Эликсир защиты','🛡️','rare','+10 к защите на один бой','defense',10),
    ('shop_elixir_crit','Эликсир крита','🎯','epic','+15% к шансу крита на один бой','critChance',15)
  ) v(id,name,icon,rarity,description,stat,amount);
$$;

CREATE FUNCTION territory_private.winter_marathon_add_item_2026(p_inventory jsonb,p_item jsonb,p_qty integer)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_index text;
  v_qty integer;
BEGIN
  IF p_qty=0 THEN RETURN p_inventory; END IF;
  SELECT (ordinality-1)::text,(value->>'qty')::integer INTO v_index,v_qty
  FROM jsonb_array_elements(p_inventory) WITH ORDINALITY
  WHERE value->>'id'=p_item->>'id' AND NOT (value ? 'expiresAt') ORDER BY ordinality LIMIT 1;
  IF NOT FOUND THEN RETURN p_inventory || jsonb_build_array(p_item || jsonb_build_object('qty',p_qty)); END IF;
  RETURN jsonb_set(p_inventory,ARRAY[v_index,'qty'],to_jsonb(coalesce(v_qty,0)+p_qty),true);
END;
$$;

-- Keep earned gifts in the server ledger until claimed. A player lock and the
-- cloud save CAS fence protect both the saved inventory and the receipts.
CREATE FUNCTION public.territory_winter_marathon_claim_v1(p_expected timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_uid uuid := auth.uid();
  p public.players%ROWTYPE;
  r record;
  v_sources text[];
  v_state jsonb;
  v_inventory jsonb;
  v_hero jsonb;
  v_gold integer;
  v_gems integer;
  v_stones integer;
  v_totals jsonb;
  v_place integer;
  v_medal boolean;
  v_qty integer;
  v_ticket integer;
  v_part integer;
  v_blueprint text;
  v_item jsonb;
BEGIN
  IF v_uid IS NULL OR EXISTS (SELECT 1 FROM territory_private.owner_test_bots_v1 WHERE player_id=v_uid)
    THEN RAISE EXCEPTION 'winter_marathon_player_unavailable'; END IF;
  SELECT * INTO p FROM public.players WHERE id=v_uid AND NOT coalesce(banned,false) FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'winter_marathon_player_unavailable'; END IF;

  SELECT array_agg(source ORDER BY source) INTO v_sources
  FROM territory_private.winter_marathon_rewards_2026 WHERE player_id=v_uid AND claimed_at IS NULL;
  IF v_sources IS NULL THEN
    RETURN jsonb_build_object('success',true,'updated_at',p.updated_at,
      'game_state',p.game_state,'wallet_gold',p.gold,'wallet_gems',p.gems,'claimed',0);
  END IF;
  IF p_expected IS NULL OR p.updated_at IS DISTINCT FROM p_expected
    THEN RAISE EXCEPTION 'winter_marathon_reload_required'; END IF;

  v_state := p.game_state;
  v_hero := v_state->'player';
  v_inventory := v_state->'inventory';
  IF jsonb_typeof(v_hero) IS DISTINCT FROM 'object' OR jsonb_typeof(v_inventory) IS DISTINCT FROM 'array'
    THEN RAISE EXCEPTION 'winter_marathon_invalid_save'; END IF;
  SELECT jsonb_object_agg(key,qty) INTO v_totals FROM (
    SELECT key,sum(value::integer)::integer qty
    FROM territory_private.winter_marathon_rewards_2026 g
    CROSS JOIN LATERAL jsonb_each_text(g.bundle)
    WHERE g.player_id=v_uid AND g.source=ANY(v_sources) GROUP BY key
  ) totals;
  v_gold := p.gold+(v_totals->>'gold')::integer;
  v_gems := p.gems+(v_totals->>'gems')::integer;
  -- shop_stone_1 and shop_stone_5 both credit this same fungible wallet.
  v_stones := coalesce((v_state->>'battleStones')::integer,0)+(v_totals->>'stones')::integer;

  FOR r IN SELECT *, row_number() OVER (PARTITION BY category ORDER BY id)::integer AS position
    FROM territory_private.winter_marathon_items_2026()
  LOOP
    v_qty := (v_totals->>r.category)::integer;
    IF r.category='elixirs' THEN
      v_qty := v_qty/3+CASE WHEN r.position<=v_qty%3 THEN 1 ELSE 0 END;
    END IF;
    v_inventory := territory_private.winter_marathon_add_item_2026(v_inventory,r.item,v_qty);
  END LOOP;
  FOR i IN 1..(v_totals->>'fragments')::integer LOOP
    v_blueprint := CASE WHEN random()<0.5 THEN 'guardian_blade' ELSE 'guardian_amulet' END;
    v_ticket := floor(random()*100)::integer;
    v_part := CASE WHEN v_ticket<22 THEN 1 WHEN v_ticket<44 THEN 2 WHEN v_ticket<64 THEN 3
      WHEN v_ticket<84 THEN 4 WHEN v_ticket<95 THEN 5 ELSE 6 END;
    v_item := jsonb_build_object('id','trial_fragment_'||v_blueprint||'_'||v_part::text,
      'name','Фрагмент '||v_part::text||'/6 · '||
        CASE WHEN v_blueprint='guardian_blade' THEN 'Клинок Стража' ELSE 'Амулет Стража' END,
      'icon','📜','type','material','rarity',CASE WHEN v_part=6 THEN 'legendary' WHEN v_part=5 THEN 'epic' ELSE 'rare' END,
      'description','Часть редкого чертежа. Не портится.');
    v_inventory := territory_private.winter_marathon_add_item_2026(v_inventory,v_item,1);
  END LOOP;

  v_hero := jsonb_set(jsonb_set(v_hero,'{gold}',to_jsonb(v_gold)),'{gems}',to_jsonb(v_gems));
  v_state := jsonb_set(jsonb_set(jsonb_set(v_state,'{player}',v_hero),
    '{inventory}',v_inventory),'{battleStones}',to_jsonb(v_stones));
  v_medal := 'final'=ANY(v_sources) OR 'medal'=ANY(v_sources);
  IF v_medal THEN
    SELECT place INTO v_place FROM territory_private.winter_marathon_rewards_2026 WHERE player_id=v_uid AND source='final';
    v_state := jsonb_set(v_state,'{winterMarathonHonor}',jsonb_build_object(
      'eventId','winter_marathon_2026','place',v_place,
      'title',CASE WHEN v_place=1 THEN 'Владыка зимнего марафона' ELSE '' END,
      'frame',CASE WHEN v_place<=3 THEN 'winter_marathon_2026' ELSE '' END,
      'medal','Медаль зимнего марафона'));
  END IF;
  UPDATE public.players SET gold=v_gold,gems=v_gems,game_state=v_state,
    updated_at=greatest(clock_timestamp(),p.updated_at+interval '1 millisecond')
    WHERE id=v_uid RETURNING * INTO p;
  IF p.gold IS DISTINCT FROM v_gold OR p.gems IS DISTINCT FROM v_gems
    OR p.game_state->'inventory' IS DISTINCT FROM v_inventory
    OR (p.game_state->>'battleStones')::integer IS DISTINCT FROM v_stones
    OR p.game_state->'winterMarathonHonor' IS DISTINCT FROM v_state->'winterMarathonHonor'
    OR p.updated_at<=p_expected
    THEN RAISE EXCEPTION 'winter_marathon_save_rejected'; END IF;

  UPDATE territory_private.winter_marathon_rewards_2026
    SET claimed_at=clock_timestamp() WHERE player_id=v_uid AND source=ANY(v_sources);
  RETURN jsonb_build_object('success',true,'updated_at',p.updated_at,'game_state',p.game_state,
    'wallet_gold',p.gold,'wallet_gems',p.gems,'claimed',cardinality(v_sources));
END;
$$;

REVOKE ALL ON FUNCTION
  territory_private.winter_marathon_bundle_2026(integer,integer,integer,integer,integer,integer,integer,integer),
  territory_private.winter_marathon_rank_bundle_2026(bigint,integer),
  territory_private.winter_marathon_ranks_2026(date),
  territory_private.winter_marathon_close_period_2026(date),
  territory_private.winter_marathon_settle_2026(timestamptz),
  territory_private.winter_marathon_collective_2026(bigint,timestamptz),
  territory_private.winter_marathon_hit_2026(uuid),
  territory_private.winter_marathon_tick_2026(),
  territory_private.winter_marathon_items_2026(),
  territory_private.winter_marathon_add_item_2026(jsonb,jsonb,integer)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.territory_winter_marathon_state_v1(),
  public.territory_winter_marathon_hit_v1(), public.territory_winter_marathon_claim_v1(timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.territory_winter_marathon_state_v1(),
  public.territory_winter_marathon_hit_v1(), public.territory_winter_marathon_claim_v1(timestamptz)
  TO authenticated;

SELECT cron.schedule('territory-winter-marathon-2026','* * * * *',
  'SELECT territory_private.winter_marathon_tick_2026();');
COMMIT;
