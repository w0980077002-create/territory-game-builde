-- STAGED ONLY. Before rollout check existing saves for duplicate material IDs.
-- Stop for reconciliation if any exist. Never delete or combine saved entries.
-- Rollback only from the patched hash below: reapply the unchanged
-- territory_stage8_registered_material_hotfix_20261117.sql definition.
DO $patch$
DECLARE
  target constant regprocedure := 'territory_private.stage8_preserve_state_v3(jsonb,integer,uuid)'::regprocedure;
  patched constant text := 'a8ba3182e0dd2b6c18e414c7e5f843a0';
  original_hash text;
  definition text;
  -- Unique anchor in the reviewed 20261117 body, after owner and exact JSON checks.
  append_material constant text := $anchor$        v_bag:=v_bag||jsonb_build_array(v_entry.item);
        CONTINUE;$anchor$;
  check_unique constant text := $guard$        IF v_id=ANY(v_seen) THEN RAISE EXCEPTION 'stage8_duplicate_item'; END IF;
        v_seen:=array_append(v_seen,v_id);
$guard$;
BEGIN
  SELECT md5(prosrc), pg_get_functiondef(oid) INTO STRICT original_hash, definition
  FROM pg_catalog.pg_proc WHERE oid=target;
  IF original_hash=patched THEN RETURN; END IF;
  IF original_hash<>'96f798aca293251a857bd14853d958ee' THEN
    RAISE EXCEPTION 'stage8_unreviewed_material_guard';
  END IF;
  EXECUTE replace(definition,append_material,check_unique||append_material);
  IF (SELECT md5(prosrc) FROM pg_catalog.pg_proc WHERE oid=target) IS DISTINCT FROM patched THEN
    RAISE EXCEPTION 'stage8_material_patch_mismatch';
  END IF;
END
$patch$;
