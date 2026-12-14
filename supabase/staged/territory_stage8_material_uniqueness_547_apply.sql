-- #568 / #547 PRODUCTION APPLY (requires the owner's explicit approval).
-- One atomic statement: lock saves briefly, verify the reviewed guard hash,
-- refuse on ANY repeated stage8_ ID in a saved inventory, then patch.
-- Any violation raises and PostgreSQL rolls the whole statement back.
-- Nothing is deleted, merged or rewritten in player data. Safe to re-run.
-- Run as one script (psql -v ON_ERROR_STOP=1 -f, or the SQL editor).
SET lock_timeout = '5s';
SET statement_timeout = '20s';
DO $apply$
DECLARE
  target constant regprocedure := 'territory_private.stage8_preserve_state_v3(jsonb,integer,uuid)'::regprocedure;
  reviewed constant text := '96f798aca293251a857bd14853d958ee'; -- hotfix 17.11
  patched constant text := 'a8ba3182e0dd2b6c18e414c7e5f843a0';  -- #568
  current_hash text;
  dup_players integer;
  dup_entries integer;
  definition text;
  append_material constant text := $anchor$        v_bag:=v_bag||jsonb_build_array(v_entry.item);
        CONTINUE;$anchor$;
  check_unique constant text := $guard$        IF v_id=ANY(v_seen) THEN RAISE EXCEPTION 'stage8_duplicate_item'; END IF;
        v_seen:=array_append(v_seen,v_id);
$guard$;
BEGIN
  -- Block concurrent saves only for the check and the patch (lock_timeout 5s).
  LOCK TABLE public.players IN SHARE ROW EXCLUSIVE MODE;
  SELECT md5(prosrc), pg_get_functiondef(oid) INTO STRICT current_hash, definition
    FROM pg_catalog.pg_proc WHERE oid=target;
  IF current_hash=patched THEN
    RAISE NOTICE '#568 already applied (%), nothing changed', patched;
    RETURN;
  END IF;
  IF current_hash IS DISTINCT FROM reviewed THEN
    RAISE EXCEPTION 'stage8_unreviewed_material_guard: %', current_hash;
  END IF;
  SELECT count(DISTINCT player_id), coalesce(sum(n-1),0) INTO dup_players, dup_entries FROM (
    SELECT p.id player_id, e.item->>'id' item_id, count(*) n
    FROM public.players p
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(p.game_state->'inventory')='array' THEN p.game_state->'inventory' ELSE '[]'::jsonb END
    ) e(item)
    WHERE e.item->>'id' LIKE 'stage8\_%'
    GROUP BY 1,2 HAVING count(*)>1) d;
  IF dup_players>0 THEN
    RAISE EXCEPTION 'stage8_duplicate_ids_present: players=% extra_entries=% (reconcile with the owner first)',
      dup_players, dup_entries;
  END IF;
  EXECUTE replace(definition, append_material, check_unique||append_material);
  IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid=target) IS DISTINCT FROM patched THEN
    RAISE EXCEPTION 'stage8_material_patch_mismatch';
  END IF;
  RAISE NOTICE '#568 applied: guard % -> %, players with repeated IDs: 0', reviewed, patched;
END
$apply$;
RESET statement_timeout;
RESET lock_timeout;
