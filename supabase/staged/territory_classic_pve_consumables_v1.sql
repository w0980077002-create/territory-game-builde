-- #125/#466, isolated rehearsal only. No enrollment from client-writable saves.
-- A trusted reconciliation must attest belt and inventory together under the
-- player lock. No grants, refills or inventory transfers during this pilot.
BEGIN;
DO $pilot$
BEGIN
  IF current_database() NOT IN ('territory_classic_ci','territory_stage8_ci')
    OR current_setting('territory.classic_pilot',true) IS DISTINCT FROM 'isolated'
    THEN RAISE EXCEPTION 'combat_classic_isolated_only'; END IF;
END $pilot$;
CREATE TABLE territory_private.classic_stock_v1 (
  player_id uuid PRIMARY KEY REFERENCES public.players(id),
  belt jsonb NOT NULL CHECK (jsonb_typeof(belt)='array' AND jsonb_array_length(belt)=7),
  inventory jsonb NOT NULL CHECK (jsonb_typeof(inventory)='array'),
  evidence text NOT NULL CHECK (btrim(evidence)<>'')
);
CREATE TABLE territory_private.classic_belts_v1 (
  session_id uuid PRIMARY KEY REFERENCES territory_private.combat_sessions_v1(session_id),
  initial_belt jsonb NOT NULL,
  open_slots integer NOT NULL,
  spent jsonb NOT NULL DEFAULT '{}'
);
ALTER TABLE territory_private.classic_stock_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE territory_private.classic_belts_v1 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON territory_private.classic_stock_v1,territory_private.classic_belts_v1
  FROM PUBLIC,anon,authenticated,service_role;

-- AFTER sees the final row including changes made by other save triggers.
CREATE FUNCTION territory_private.check_classic_stock_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE stock territory_private.classic_stock_v1%ROWTYPE;
BEGIN
  SELECT * INTO stock FROM territory_private.classic_stock_v1 WHERE player_id=NEW.id;
  IF FOUND AND (NEW.game_state->'belt' IS DISTINCT FROM stock.belt
     OR NEW.game_state->'inventory' IS DISTINCT FROM stock.inventory) THEN
    RAISE EXCEPTION 'combat_classic_stock_conflict';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER classic_stock_guard_v1 AFTER UPDATE ON public.players
  FOR EACH ROW EXECUTE FUNCTION territory_private.check_classic_stock_v1();

CREATE FUNCTION territory_private.snapshot_classic_belt_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE stock territory_private.classic_stock_v1%ROWTYPE;
  owner public.players%ROWTYPE;
BEGIN
  IF NEW.encounter_id !~ '^territory_v1_(stage|trial)_[a-zA-Z0-9_-]+$' THEN RETURN NEW; END IF;
  SELECT * INTO owner FROM public.players WHERE id=NEW.player_id FOR UPDATE;
  SELECT * INTO stock FROM territory_private.classic_stock_v1 WHERE player_id=NEW.player_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF owner.game_state->'belt' IS DISTINCT FROM stock.belt
     OR owner.game_state->'inventory' IS DISTINCT FROM stock.inventory THEN
    RAISE EXCEPTION 'combat_classic_stock_conflict';
  END IF;
  INSERT INTO territory_private.classic_belts_v1(session_id,initial_belt,open_slots)
    SELECT NEW.session_id,stock.belt,count(*) FROM unnest(ARRAY[0,100,500,1000,2000,3500,5000]) goal
    WHERE owner.arena_wins>=goal;
  RETURN NEW;
END $$;
CREATE TRIGGER snapshot_classic_belt_v1 AFTER INSERT ON territory_private.combat_sessions_v1
  FOR EACH ROW EXECUTE FUNCTION territory_private.snapshot_classic_belt_v1();

CREATE FUNCTION public.territory_classic_consume_v1(
  p_player uuid,p_request jsonb,p_context jsonb,p_result jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  uid uuid := p_player;
  p_session uuid := (p_request->>'sessionId')::uuid;
  p_operation uuid := (p_request->>'operationId')::uuid;
  p_slot integer := (p_request#>>'{consumable,slot}')::integer;
  p_item text := p_request#>>'{consumable,item}';
  prior territory_private.combat_operations_v1%ROWTYPE;
  battle territory_private.combat_sessions_v1%ROWTYPE;
  snapshot territory_private.classic_belts_v1%ROWTYPE;
  stock territory_private.classic_stock_v1%ROWTYPE;
  owner public.players%ROWTYPE;
  item jsonb;
  original jsonb;
  stats jsonb;
  stat text;
  dose numeric;
  result numeric;
  remaining integer;
  used integer;
  final_receipt jsonb;
BEGIN
  SELECT * INTO owner FROM public.players WHERE id=uid AND banned IS NOT TRUE FOR UPDATE;
  IF NOT FOUND OR p_operation IS NULL THEN RAISE EXCEPTION 'combat_classic_unavailable'; END IF;
  SELECT * INTO prior FROM territory_private.combat_operations_v1
    WHERE player_id=uid AND operation_id=p_operation;
  IF FOUND THEN
    IF prior.request IS DISTINCT FROM p_request THEN RAISE EXCEPTION 'combat_operation_reused'; END IF;
    RETURN prior.receipt;
  END IF;
  IF NOT EXISTS (SELECT FROM territory_private.combat_config_v1 WHERE id AND enabled AND settlement_ready)
    THEN RAISE EXCEPTION 'combat_classic_unavailable'; END IF;
  SELECT * INTO battle FROM territory_private.combat_sessions_v1
    WHERE session_id=p_session AND player_id=uid AND state->>'status'='fighting'
      AND state#>>'{input,mode}' IN ('pve','boss') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'combat_classic_unavailable'; END IF;
  IF battle.revision IS DISTINCT FROM (p_request->>'revision')::integer THEN RAISE EXCEPTION 'combat_revision_conflict'; END IF;
  SELECT * INTO snapshot FROM territory_private.classic_belts_v1 WHERE session_id=p_session FOR UPDATE;
  IF NOT FOUND OR p_slot IS NULL OR p_slot<0 OR p_slot>=snapshot.open_slots
    THEN RAISE EXCEPTION 'combat_classic_slot_unavailable'; END IF;
  SELECT * INTO stock FROM territory_private.classic_stock_v1 WHERE player_id=uid FOR UPDATE;
  IF NOT FOUND OR owner.game_state->'belt' IS DISTINCT FROM stock.belt
    OR owner.game_state->'inventory' IS DISTINCT FROM stock.inventory THEN
    RAISE EXCEPTION 'combat_classic_stock_conflict';
  END IF;
  item:=stock.belt->p_slot;
  original:=snapshot.initial_belt->p_slot;
  used:=coalesce((snapshot.spent->>p_slot::text)::integer,0);
  IF coalesce(item->>'name','')='' OR coalesce(item->>'rarity','')=''
    OR coalesce(item->>'id','')='' OR item->>'id' IS DISTINCT FROM p_item
    OR coalesce(item->>'type','') NOT IN ('potion','elixir') OR item ? 'arenaEffect'
    OR item-'qty' IS DISTINCT FROM original-'qty'
    OR coalesce(item->>'qty','') !~ '^[1-5]$' OR coalesce(original->>'qty','') !~ '^[1-5]$'
    OR (item->>'qty')::integer+used<>(original->>'qty')::integer THEN
    RAISE EXCEPTION 'combat_classic_invalid_charge';
  END IF;
  -- Reconciliation normally leaves a single slot per kind. Count legacy splits too.
  IF (SELECT coalesce(sum((snapshot.spent->>(ordinal-1)::text)::int),0)
      FROM jsonb_array_elements(snapshot.initial_belt) WITH ORDINALITY AS slots(entry,ordinal)
      WHERE entry->>'type'=item->>'type' AND entry->>'name'=item->>'name'
        AND entry->>'rarity'=item->>'rarity' AND entry->'effect'=item->'effect')>=5
    THEN RAISE EXCEPTION 'combat_classic_charge_limit'; END IF;
  -- Edge advances through elapsed server time first. A terminal hit resolves
  -- normally through C1 and cannot be undone by a late heal.
  IF p_request->>'action' IS DISTINCT FROM 'advance' OR p_request ? 'skillId'
    OR p_result->>'cursorMs' IS DISTINCT FROM p_context->>'serverMs'
    THEN RAISE EXCEPTION 'combat_invalid_command'; END IF;
  IF p_result#>>'{state,status}' IS DISTINCT FROM 'fighting' THEN
    RETURN public.territory_combat_commit_v1(uid,p_request,p_context,p_result);
  END IF;
  stats:=p_result#>'{state,actors,hero,stats}';
  stat:=item#>>'{effect,stat}';
  dose:=(item#>>'{effect,value}')::numeric;
  IF coalesce(stat,'') NOT IN ('hp','attack','defense','critChance')
    OR jsonb_typeof(item#>'{effect,value}') IS DISTINCT FROM 'number'
    OR dose<=0 OR dose>1000000 OR jsonb_typeof(stats->stat) IS DISTINCT FROM 'number'
    OR coalesce((stats->>'hp')::numeric,0)<=0 OR coalesce((stats->>'maxHp')::numeric,0)<=0
    THEN RAISE EXCEPTION 'combat_classic_invalid_effect'; END IF;
  -- applyPotion and C1 use absolute points for HP, attack and defense.
  -- HP is capped at maxHp. Only critical chance uses a different unit.
  result:=(stats->>stat)::numeric+dose;
  IF stat='hp' THEN
    IF (stats->>'hp')::numeric >= (stats->>'maxHp')::numeric THEN RAISE EXCEPTION 'combat_classic_full_hp'; END IF;
    result:=least(result,(stats->>'maxHp')::numeric);
  ELSIF stat='critChance' THEN
    -- Classic doses are percentage points, C1 stores a probability.
    result:=least(1,(stats->>stat)::numeric+dose/100);
  END IF;
  remaining:=(item->>'qty')::int-1;
  stock.belt:=jsonb_set(stock.belt,ARRAY[p_slot::text],
    CASE WHEN remaining=0 THEN 'null'::jsonb ELSE jsonb_set(item,'{qty}',to_jsonb(remaining)) END);
  UPDATE territory_private.classic_stock_v1 SET belt=stock.belt WHERE player_id=uid;
  UPDATE territory_private.classic_belts_v1 SET spent=jsonb_set(spent,ARRAY[p_slot::text],to_jsonb(used+1))
    WHERE session_id=p_session;
  p_result:=jsonb_set(p_result,ARRAY['state','actors','hero','stats',stat],to_jsonb(result));
  UPDATE public.players SET game_state=jsonb_set(game_state,'{belt}',stock.belt),
    updated_at=greatest(clock_timestamp(),updated_at+interval '1 millisecond')
    WHERE id=uid RETURNING * INTO STRICT owner;
  final_receipt:=public.territory_combat_commit_v1(uid,p_request,p_context,p_result)
    || jsonb_build_object('belt',stock.belt,'updated_at',owner.updated_at);
  UPDATE territory_private.combat_operations_v1 SET receipt=final_receipt
    WHERE player_id=uid AND operation_id=p_operation;
  RETURN final_receipt;
END $$;
REVOKE ALL ON FUNCTION territory_private.check_classic_stock_v1(),
  territory_private.snapshot_classic_belt_v1(),public.territory_classic_consume_v1(uuid,jsonb,jsonb,jsonb)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.territory_classic_consume_v1(uuid,jsonb,jsonb,jsonb) TO service_role;
COMMIT;
