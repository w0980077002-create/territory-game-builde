-- #125/#466. Read-only reconciliation on disposable PG17 only. A synthetic
-- reviewer supplies the opening lots independently of the writable save.
BEGIN;
DO $$
BEGIN
  IF current_database()<>'territory_stage8_ci'
    OR current_setting('territory.provenance_lab',true) IS DISTINCT FROM 'synthetic'
    OR current_setting('server_version_num')::int/10000<>17
  THEN RAISE EXCEPTION 'provenance_lab_only'; END IF;
END $$;

CREATE TABLE stock_lab.openings (
  evidence uuid PRIMARY KEY,
  owner uuid NOT NULL REFERENCES public.players(id),
  reviewer text NOT NULL CHECK (btrim(reviewer)<>''),
  valid_until timestamptz NOT NULL,
  revoked_at timestamptz,
  belt jsonb NOT NULL CHECK(jsonb_typeof(belt)='array' AND jsonb_array_length(belt)=7),
  bag jsonb NOT NULL CHECK(jsonb_typeof(bag)='array')
);
ALTER TABLE stock_lab.openings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON stock_lab.openings FROM PUBLIC,anon,authenticated,service_role;

-- Equal sums are insufficient. Retain every bag row (including repeated ids),
-- the exact effect and belt position. Only obsolete expiry and bag order
-- are ignored, using the same projection as the stock guard.
CREATE FUNCTION stock_lab.reconcile(uid uuid, candidate jsonb)
RETURNS text LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE
  current_stock stock_lab.stock%ROWTYPE;
  opening stock_lab.openings%ROWTYPE;
  op stock_lab.receipts%ROWTYPE;
  expected_belt jsonb;
  expected_bag jsonb;
  step bigint:=0;
  slot_index integer;
  item jsonb;
  left_qty integer;
  award_lot jsonb;
  saved jsonb;
BEGIN
  SELECT * INTO current_stock FROM stock_lab.stock WHERE owner=uid;
  IF NOT FOUND THEN RETURN 'unregistered'; END IF;
  SELECT * INTO opening FROM stock_lab.openings WHERE owner=uid AND evidence=current_stock.evidence
    AND revoked_at IS NULL AND valid_until>statement_timestamp();
  IF NOT FOUND THEN RETURN 'missing_evidence'; END IF;

  expected_belt:=stock_lab.project(opening.belt,true);
  expected_bag:=stock_lab.project(opening.bag,false);
  IF jsonb_array_length(expected_bag)<>jsonb_array_length(opening.bag)
    OR EXISTS (SELECT FROM jsonb_array_elements(expected_bag||expected_belt) t(lot)
      WHERE lot<>'null'::jsonb AND (lot->>'type' IN ('potion','elixir','arena')
        AND jsonb_typeof(lot->'id')='string' AND btrim(lot->>'id')<>''
        AND jsonb_typeof(lot->'qty')='number' AND lot->>'qty' ~ '^[1-9][0-9]*$') IS NOT TRUE)
    OR EXISTS (SELECT FROM jsonb_array_elements(expected_belt) t(lot)
      WHERE lot<>'null'::jsonb AND (lot->>'qty') !~ '^[1-5]$')
  THEN RETURN 'invalid_opening'; END IF;

  -- Transfer and VIP receipts do not yet identify the exact source rows
  -- of every move. Never infer provenance from their resulting quantities.
  IF EXISTS (SELECT FROM attempt_lab.settled s JOIN attempt_lab.fights f ON f.id=s.fight
    WHERE f.player=uid AND s.receipt->'changed'='true'::jsonb)
  THEN RETURN 'unsupported_movement'; END IF;

  -- Detect duplicate revisions before ordering. Otherwise the random
  -- operation UUID would determine which conflicting proof failed first.
  IF EXISTS (SELECT FROM stock_lab.receipts WHERE owner=uid
    GROUP BY result->'revision' HAVING count(*)>1)
  THEN RETURN 'broken_chain'; END IF;
  FOR op IN SELECT * FROM stock_lab.receipts WHERE owner=uid ORDER BY result->'revision',operation LOOP
    IF op.result->'revision' IS DISTINCT FROM to_jsonb(step+1)
      OR op.result->'operation' IS DISTINCT FROM to_jsonb(op.operation)
    THEN RETURN 'broken_chain'; END IF;

    IF jsonb_typeof(op.request)='array' THEN
      SELECT u.slot INTO slot_index FROM attempt_lab.uses u JOIN attempt_lab.fights f ON f.id=u.fight
        WHERE u.player=uid AND f.player=uid AND u.operation=op.operation AND u.revision=step
          AND op.request=jsonb_build_array(step,u.slot,u.item);
      IF NOT FOUND THEN RETURN 'unproven_debit'; END IF;
      item:=expected_belt->slot_index;
      IF (item->>'type' IN ('potion','elixir') AND item->'id'=op.request->2
         AND NOT (item ? 'arenaEffect')) IS NOT TRUE THEN RETURN 'unproven_debit'; END IF;
      left_qty:=(item->>'qty')::int-1;
      IF op.result<>jsonb_build_object('operation',op.operation,'revision',step+1,
          'remaining',left_qty,'item',item->>'id') THEN RETURN 'unproven_debit'; END IF;
      expected_belt:=jsonb_set(expected_belt,ARRAY[slot_index::text],CASE WHEN left_qty=0 THEN 'null'::jsonb
        ELSE jsonb_set(item,'{qty}',to_jsonb(left_qty)) END);
    ELSIF op.request->>'action'='award' THEN
      SELECT a.lot INTO award_lot FROM attempt_lab.awards a
        JOIN attempt_lab.fights f ON f.id=a.fight AND f.player=a.player
        JOIN attempt_lab.settled s ON s.fight=f.id AND s.award_id=a.id
        WHERE a.player=uid AND a.id=op.operation AND f.finished AND NOT f.abandoned
          AND f.closing_revision=step AND s.outcome='paid_win' AND s.vip_tier=a.vip_tier
          AND op.request=jsonb_build_object('action','award','fight',f.id,'from',step,'lot',a.lot)
          AND op.result=jsonb_build_object('operation',a.id,'revision',step+1);
      IF NOT FOUND THEN RETURN 'unproven_award'; END IF;
      expected_bag:=stock_lab.project(expected_bag||jsonb_build_array(award_lot),false);
    ELSE
      RETURN 'unsupported_movement';
    END IF;
    step:=step+1;
  END LOOP;
  -- Reverse links also matter if both the mirror and the registry have
  -- regressed to an older revision while an independent proof survives.
  IF step<>current_stock.revision OR EXISTS (
    SELECT FROM attempt_lab.uses u WHERE u.player=uid AND NOT EXISTS (
      SELECT FROM stock_lab.receipts r WHERE r.owner=uid AND r.operation=u.operation
        AND jsonb_typeof(r.request)='array'))
    OR EXISTS (SELECT FROM attempt_lab.settled s JOIN attempt_lab.fights f ON f.id=s.fight
      WHERE f.player=uid AND s.award_id IS NOT NULL AND NOT EXISTS (
        SELECT FROM stock_lab.receipts r WHERE r.owner=uid AND r.operation=s.award_id
          AND r.request->>'action'='award'))
  THEN RETURN 'broken_chain'; END IF;
  IF expected_belt<>current_stock.belt OR expected_bag<>current_stock.bag
  THEN RETURN 'registry_conflict'; END IF;
  SELECT game_state INTO saved FROM public.players WHERE id=uid;
  IF jsonb_typeof(saved->'belt') IS DISTINCT FROM 'array'
    OR jsonb_typeof(saved->'inventory') IS DISTINCT FROM 'array'
  THEN RETURN 'mirror_conflict'; END IF;
  IF stock_lab.project(saved->'belt',true)<>expected_belt
    OR stock_lab.project(saved->'inventory',false)<>expected_bag
  THEN RETURN 'mirror_conflict'; END IF;
  IF jsonb_typeof(candidate->'belt') IS DISTINCT FROM 'array'
    OR jsonb_typeof(candidate->'inventory') IS DISTINCT FROM 'array'
  THEN RETURN 'invalid_snapshot'; END IF;
  IF stock_lab.project(candidate->'belt',true)<>expected_belt
    OR stock_lab.project(candidate->'inventory',false)<>expected_bag
  THEN RETURN 'snapshot_conflict'; END IF;
  RETURN 'matched';
END $$;
REVOKE ALL ON FUNCTION stock_lab.reconcile(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
