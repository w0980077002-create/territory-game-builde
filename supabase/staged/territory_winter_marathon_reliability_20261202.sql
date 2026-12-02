-- Live hotfix: accept gear guard reordering, and make player hit retries idempotent.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE territory_private.winter_marathon_hit_receipts_2026 (
  player_id uuid NOT NULL REFERENCES public.players(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  damage bigint NOT NULL CHECK (damage > 0),
  PRIMARY KEY (player_id, request_id)
);
ALTER TABLE territory_private.winter_marathon_hit_receipts_2026 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE territory_private.winter_marathon_hit_receipts_2026
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.territory_winter_marathon_hit_v2(p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_damage bigint;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'winter_marathon_auth_required'; END IF;
  IF p_request_id IS NULL THEN RAISE EXCEPTION 'winter_marathon_invalid_request'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.players WHERE id=v_uid AND NOT coalesce(banned,false))
    THEN RAISE EXCEPTION 'winter_marathon_player_unavailable'; END IF;

  -- Serialize replays with the attack, including the last accepted strike after settlement.
  PERFORM 1 FROM territory_private.winter_marathon_2026 WHERE id FOR UPDATE;
  SELECT damage INTO v_damage FROM territory_private.winter_marathon_hit_receipts_2026
    WHERE player_id=v_uid AND request_id=p_request_id;
  IF FOUND THEN RETURN jsonb_build_object('hitDamage',v_damage); END IF;

  v_damage := territory_private.winter_marathon_hit_2026(v_uid);
  INSERT INTO territory_private.winter_marathon_hit_receipts_2026(player_id,request_id,damage)
    VALUES (v_uid,p_request_id,v_damage);
  RETURN jsonb_build_object('hitDamage',v_damage);
END;
$$;
REVOKE ALL ON FUNCTION public.territory_winter_marathon_hit_v2(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.territory_winter_marathon_hit_v2(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.territory_winter_marathon_claim_v1(p_expected timestamptz)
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
  -- The gear guard may move registered equipment to the end of the bag.
  -- Compare exact items and multiplicity independently of their array positions.
  UPDATE public.players SET gold=v_gold,gems=v_gems,game_state=v_state,
    updated_at=greatest(clock_timestamp(),p.updated_at+interval '1 millisecond')
    WHERE id=v_uid RETURNING * INTO p;
  IF p.gold IS DISTINCT FROM v_gold OR p.gems IS DISTINCT FROM v_gems
    OR jsonb_typeof(p.game_state->'inventory') IS DISTINCT FROM 'array'
    OR EXISTS (
      (SELECT value FROM jsonb_array_elements(v_inventory)
       EXCEPT ALL SELECT value FROM jsonb_array_elements(p.game_state->'inventory'))
      UNION ALL
      (SELECT value FROM jsonb_array_elements(p.game_state->'inventory')
       EXCEPT ALL SELECT value FROM jsonb_array_elements(v_inventory))
    )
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

COMMIT;
