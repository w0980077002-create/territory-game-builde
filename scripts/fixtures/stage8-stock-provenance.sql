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

-- A trusted synthetic issuer attests only the potion portion of day seven.
-- Neither the calendar streak nor currency balances come from a client save.
CREATE TABLE stock_lab.daily_awards (
  owner uuid REFERENCES stock_lab.stock(owner),
  earned_on date NOT NULL CHECK (isfinite(earned_on)),
  ticket uuid UNIQUE NOT NULL,
  lot jsonb NOT NULL,
  applied_revision bigint CHECK (applied_revision > 0),
  PRIMARY KEY(owner,earned_on),
  CHECK (lot = jsonb_build_object(
    'id','daily_'||ticket::text,'type','potion','qty',5,'rarity','rare',
    'name','Большое зелье здоровья','icon','⚗️','description','Восстанавливает 150 HP мгновенно',
    'effect',jsonb_build_object('stat','hp','value',150,'duration','instant')))
);
ALTER TABLE stock_lab.daily_awards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON stock_lab.daily_awards FROM PUBLIC,anon,authenticated,service_role;

-- Private companion to the original receipts. Keep both exact projections
-- (including repeated ids) on this disposable lab only. The public-facing
-- receipt contains just a digest, never another copy of the inventory.
CREATE TABLE stock_lab.movements (
  owner uuid REFERENCES stock_lab.stock(owner),
  revision bigint,
  operation uuid NOT NULL,
  request jsonb NOT NULL,
  old_bag jsonb NOT NULL, old_belt jsonb NOT NULL,
  new_bag jsonb NOT NULL, new_belt jsonb NOT NULL,
  PRIMARY KEY(owner,revision), UNIQUE(owner,operation)
);
ALTER TABLE stock_lab.movements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON stock_lab.movements FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION stock_lab.move_digest(m stock_lab.movements)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT encode(sha256(convert_to(to_jsonb(m)::text,'UTF8')),'hex')
$$;

-- Replace only the registry update in the two trusted coordinators. Capture
-- OLD under the player/stock locks, then write proof before the caller writes
-- the player mirror and receipt. Any later failure rolls back all three.
CREATE FUNCTION stock_lab.move(uid uuid, op uuid, expected bigint, req jsonb, belt_after jsonb, inventory_after jsonb)
RETURNS TABLE(revision bigint, proof text) LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  s stock_lab.stock%ROWTYPE;
  m stock_lab.movements%ROWTYPE;
BEGIN
  SELECT * INTO STRICT s FROM stock_lab.stock WHERE owner=uid FOR UPDATE;
  IF s.revision IS DISTINCT FROM expected OR current_setting('territory.provenance_lab',true) IS DISTINCT FROM 'synthetic'
    THEN RAISE EXCEPTION 'movement_revision'; END IF;
  INSERT INTO stock_lab.movements VALUES(uid,expected+1,op,req,s.bag,s.belt,
    stock_lab.project(inventory_after,false),stock_lab.project(belt_after,true)) RETURNING * INTO m;
  UPDATE stock_lab.stock SET revision=m.revision,bag=m.new_bag,belt=m.new_belt WHERE owner=uid;
  RETURN QUERY SELECT m.revision,stock_lab.move_digest(m);
END $$;
REVOKE ALL ON FUNCTION stock_lab.move_digest(stock_lab.movements),
  stock_lab.move(uuid,uuid,bigint,jsonb,jsonb,jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Equal sums are insufficient. Retain every bag row (including repeated ids),
-- the exact effect and belt position. Only obsolete expiry and bag order
-- are ignored, using the same projection as the stock guard.
CREATE FUNCTION stock_lab.reconcile_detail(uid uuid, candidate jsonb,
  OUT verdict text, OUT verified_revision bigint, OUT failed_operation uuid)
LANGUAGE plpgsql STABLE SET search_path='' AS $$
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
  movement stock_lab.movements%ROWTYPE;
BEGIN
  SELECT * INTO current_stock FROM stock_lab.stock WHERE owner=uid;
  IF NOT FOUND THEN verdict:='unregistered'; RETURN; END IF;
  SELECT * INTO opening FROM stock_lab.openings WHERE owner=uid AND evidence=current_stock.evidence;
  IF NOT FOUND THEN verdict:='missing_evidence'; RETURN; END IF;

  IF opening.revoked_at IS NOT NULL THEN verdict:='revoked_evidence'; RETURN; END IF;
  IF opening.valid_until<=statement_timestamp() THEN verdict:='expired_evidence'; RETURN; END IF;
  expected_belt:=stock_lab.project(opening.belt,true);
  expected_bag:=stock_lab.project(opening.bag,false);
  IF jsonb_array_length(expected_bag)<>jsonb_array_length(opening.bag)
    OR EXISTS (SELECT FROM jsonb_array_elements(expected_bag||expected_belt) t(lot)
      WHERE lot<>'null'::jsonb AND (lot->>'type' IN ('potion','elixir','arena')
        AND jsonb_typeof(lot->'id')='string' AND btrim(lot->>'id')<>''
        AND jsonb_typeof(lot->'qty')='number' AND lot->>'qty' ~ '^[1-9][0-9]*$') IS NOT TRUE)
    OR EXISTS (SELECT FROM jsonb_array_elements(expected_belt) t(lot)
      WHERE lot<>'null'::jsonb AND (lot->>'qty') !~ '^[1-5]$')
  THEN verdict:='invalid_opening'; RETURN; END IF;

  verified_revision:=0;
  -- Detect duplicate revisions before ordering. Otherwise the random
  -- operation UUID would determine which conflicting proof failed first.
  IF EXISTS (SELECT FROM stock_lab.receipts WHERE owner=uid
    GROUP BY result->'revision' HAVING count(*)>1)
  THEN verdict:='broken_chain'; RETURN; END IF;
  -- Include VIP receipts only for actual moves. They use the settlement id
  -- (also the grant id on paid wins), distinguished by action and revision.
  IF EXISTS (SELECT FROM attempt_lab.settled s JOIN attempt_lab.fights f ON f.id=s.fight
    WHERE f.player=uid AND s.receipt->'changed'='true'::jsonb
      AND (s.receipt->>'revision' ~ '^[1-9][0-9]{0,18}$') IS NOT TRUE)
  THEN verdict:='unproven_movement'; RETURN; END IF;
  FOR op IN
    WITH events AS (
      SELECT * FROM stock_lab.receipts WHERE owner=uid
      UNION ALL
      SELECT f.player,s.settlement_id,jsonb_build_object('action','vip','fight',f.id),
        jsonb_build_object('revision',(s.receipt->>'revision')::numeric,
          'operation',s.settlement_id,'proof',s.receipt->>'proof')
        FROM attempt_lab.settled s JOIN attempt_lab.fights f ON f.id=s.fight
        WHERE f.player=uid AND s.receipt->'changed'='true'::jsonb
    )
    SELECT * FROM events ORDER BY result->'revision',operation
  LOOP
    failed_operation:=op.operation;
    IF op.result->'revision' IS DISTINCT FROM to_jsonb(step+1)
      OR op.result->'operation' IS DISTINCT FROM to_jsonb(op.operation)
    THEN verdict:='broken_chain'; RETURN; END IF;

    IF jsonb_typeof(op.request)='array' THEN
      SELECT u.slot INTO slot_index FROM attempt_lab.uses u JOIN attempt_lab.fights f ON f.id=u.fight
        WHERE u.player=uid AND f.player=uid AND u.operation=op.operation AND u.revision=step
          AND op.request=jsonb_build_array(step,u.slot,u.item);
      IF NOT FOUND THEN verdict:='unproven_debit'; RETURN; END IF;
      item:=expected_belt->slot_index;
      IF (item->>'type' IN ('potion','elixir') AND item->'id'=op.request->2
         AND NOT (item ? 'arenaEffect')) IS NOT TRUE THEN verdict:='unproven_debit'; RETURN; END IF;
      left_qty:=(item->>'qty')::int-1;
      IF op.result<>jsonb_build_object('operation',op.operation,'revision',step+1,
          'remaining',left_qty,'item',item->>'id') THEN verdict:='unproven_debit'; RETURN; END IF;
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
      IF NOT FOUND THEN verdict:='unproven_award'; RETURN; END IF;
      expected_bag:=stock_lab.project(expected_bag||jsonb_build_array(award_lot),false);
    ELSIF op.request->>'action'='daily' THEN
      SELECT a.lot INTO award_lot FROM stock_lab.daily_awards a
        WHERE a.owner=uid AND a.ticket=op.operation AND a.applied_revision=step+1
          AND a.earned_on<=(statement_timestamp() AT TIME ZONE 'UTC')::date
          AND op.request=jsonb_build_object('action','daily','day',a.earned_on,'lot',a.lot)
          AND op.result=jsonb_build_object('operation',a.ticket,'revision',step+1);
      IF NOT FOUND THEN verdict:='unproven_daily'; RETURN; END IF;
      expected_bag:=stock_lab.project(expected_bag||jsonb_build_array(award_lot),false);
    ELSIF op.request->>'action' IN ('equip','return','vip') THEN
      SELECT * INTO movement FROM stock_lab.movements m WHERE m.owner=uid AND m.revision=step+1
        AND m.operation=op.operation AND m.request=op.request;
      IF NOT FOUND OR movement.old_belt<>expected_belt OR movement.old_bag<>expected_bag
        OR stock_lab.move_digest(movement) IS DISTINCT FROM op.result->>'proof'
      THEN verdict:='unproven_movement'; RETURN; END IF;
      IF op.request->>'action'='vip' THEN
        IF NOT EXISTS (
          SELECT FROM attempt_lab.settled s JOIN attempt_lab.fights f ON f.id=s.fight
          WHERE f.player=uid AND f.finished AND NOT f.abandoned AND s.vip_tier>=3
            AND s.settlement_id=op.operation AND s.fight::text=op.request->>'fight'
            AND f.closing_revision+CASE WHEN s.award_id IS NULL THEN 0 ELSE 1 END=step
            AND s.receipt=jsonb_build_object('settlement',s.settlement_id,'fight',s.fight,
              'revision',(step+1)::text,'changed',true,'proof',op.result->>'proof'))
        THEN verdict:='unproven_movement'; RETURN; END IF;
      -- The digest was checked above. Require that same text in the exact receipt.
      ELSIF op.request->'revision' IS DISTINCT FROM to_jsonb(step)
        OR op.result IS DISTINCT FROM jsonb_build_object('operation',op.operation,'revision',step+1,
          'action',op.request->'action','index',op.request->'index','proof',op.result->>'proof')
      THEN verdict:='unproven_movement'; RETURN; END IF;
      expected_belt:=movement.new_belt;
      expected_bag:=movement.new_bag;
    ELSE
      verdict:='unsupported_movement'; RETURN;
    END IF;
    step:=step+1;
    verified_revision:=step;
    failed_operation:=NULL;
  END LOOP;
  -- Reverse links also matter if both the mirror and the registry have
  -- regressed to an older revision while an independent proof survives.
  IF EXISTS (SELECT FROM stock_lab.movements m WHERE m.owner=uid AND
    (m.revision>step OR (m.request->>'action'='vip' AND NOT EXISTS (
      SELECT FROM attempt_lab.settled s WHERE s.settlement_id=m.operation AND s.receipt->'changed'='true'::jsonb))
    OR (m.request->>'action'<>'vip' AND NOT EXISTS (
      SELECT FROM stock_lab.receipts r WHERE r.owner=uid AND r.operation=m.operation AND r.request=m.request))))
  THEN verdict:='broken_chain'; RETURN; END IF;
  IF EXISTS (SELECT FROM stock_lab.daily_awards a WHERE a.owner=uid AND a.applied_revision IS NOT NULL
    AND NOT EXISTS (SELECT FROM stock_lab.receipts r WHERE r.owner=uid AND r.operation=a.ticket
      AND r.request->>'action'='daily'))
  THEN verdict:='broken_chain'; RETURN; END IF;
  IF step<>current_stock.revision OR EXISTS (
    SELECT FROM attempt_lab.uses u WHERE u.player=uid AND NOT EXISTS (
      SELECT FROM stock_lab.receipts r WHERE r.owner=uid AND r.operation=u.operation
        AND jsonb_typeof(r.request)='array'))
    OR EXISTS (SELECT FROM attempt_lab.settled s JOIN attempt_lab.fights f ON f.id=s.fight
      WHERE f.player=uid AND s.award_id IS NOT NULL AND NOT EXISTS (
        SELECT FROM stock_lab.receipts r WHERE r.owner=uid AND r.operation=s.award_id
          AND r.request->>'action'='award'))
  THEN verdict:='broken_chain'; RETURN; END IF;
  IF expected_belt<>current_stock.belt OR expected_bag<>current_stock.bag
  THEN verdict:='registry_conflict'; RETURN; END IF;
  SELECT game_state INTO saved FROM public.players WHERE id=uid;
  IF jsonb_typeof(saved->'belt') IS DISTINCT FROM 'array'
    OR jsonb_typeof(saved->'inventory') IS DISTINCT FROM 'array'
  THEN verdict:='mirror_conflict'; RETURN; END IF;
  IF stock_lab.project(saved->'belt',true)<>expected_belt
    OR stock_lab.project(saved->'inventory',false)<>expected_bag
  THEN verdict:='mirror_conflict'; RETURN; END IF;
  IF jsonb_typeof(candidate->'belt') IS DISTINCT FROM 'array'
    OR jsonb_typeof(candidate->'inventory') IS DISTINCT FROM 'array'
  THEN verdict:='invalid_snapshot'; RETURN; END IF;
  IF stock_lab.project(candidate->'belt',true)<>expected_belt
    OR stock_lab.project(candidate->'inventory',false)<>expected_bag
  THEN verdict:='snapshot_conflict'; RETURN; END IF;
  verdict:='matched'; RETURN;
END $$;
-- Preserve the original status-only API. No evidence payload is exposed.
CREATE FUNCTION stock_lab.reconcile(uid uuid,candidate jsonb)
RETURNS text LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT verdict FROM stock_lab.reconcile_detail(uid,candidate)
$$;
REVOKE ALL ON FUNCTION stock_lab.reconcile_detail(uuid,jsonb),stock_lab.reconcile(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
-- No external RPC. The coordinator supplies an authenticated owner and a
-- pre-existing grant ID. Each issuance remains a separate, auditable lot.
CREATE FUNCTION stock_lab.apply_daily(uid uuid, ticket_id uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  p public.players%ROWTYPE;
  a stock_lab.daily_awards%ROWTYPE;
  s stock_lab.stock%ROWTYPE;
  prior stock_lab.receipts%ROWTYPE;
  req jsonb;
  result_body jsonb;
BEGIN
  IF current_database()<>'territory_stage8_ci'
    OR current_setting('territory.provenance_lab',true) IS DISTINCT FROM 'synthetic'
  THEN RAISE EXCEPTION 'provenance_lab_only'; END IF;
  SELECT * INTO p FROM public.players WHERE id=uid AND banned IS NOT TRUE FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'daily_unavailable'; END IF;
  SELECT * INTO a FROM stock_lab.daily_awards WHERE owner=uid AND ticket=ticket_id FOR UPDATE;
  IF NOT FOUND OR a.earned_on>(statement_timestamp() AT TIME ZONE 'UTC')::date
  THEN RAISE EXCEPTION 'daily_unavailable'; END IF;
  req:=jsonb_build_object('action','daily','day',a.earned_on,'lot',a.lot);
  SELECT * INTO prior FROM stock_lab.receipts WHERE owner=uid AND operation=ticket_id;
  IF FOUND OR a.applied_revision IS NOT NULL THEN
    IF a.applied_revision IS NULL OR prior.request IS DISTINCT FROM req
      OR prior.result IS DISTINCT FROM jsonb_build_object('operation',ticket_id,'revision',a.applied_revision)
    THEN RAISE EXCEPTION 'daily_receipt_conflict'; END IF;
    RETURN prior.result;
  END IF;
  -- Do not advance the closing revision between a fight and its payout/refill.
  IF EXISTS (
    SELECT FROM (SELECT * FROM attempt_lab.fights WHERE player=uid ORDER BY sequence_no DESC LIMIT 1) f
      LEFT JOIN attempt_lab.settled t ON t.fight=f.id
      WHERE NOT f.abandoned AND (NOT f.finished OR t.receipt IS NULL)
  ) THEN RAISE EXCEPTION 'daily_fight_pending'; END IF;
  SELECT * INTO STRICT s FROM stock_lab.stock WHERE owner=uid FOR UPDATE;
  IF stock_lab.reconcile(uid,p.game_state) IS DISTINCT FROM 'matched'
    OR EXISTS (SELECT FROM jsonb_array_elements(p.game_state->'inventory') x WHERE x->>'id'=a.lot->>'id')
  THEN RAISE EXCEPTION 'daily_stock_conflict'; END IF;
  UPDATE stock_lab.stock SET revision=s.revision+1,
    bag=stock_lab.project(s.bag||jsonb_build_array(a.lot),false) WHERE owner=uid;
  UPDATE public.players SET game_state=jsonb_set(game_state,'{inventory}',
    (game_state->'inventory')||jsonb_build_array(a.lot)),
    updated_at=greatest(clock_timestamp(),updated_at+interval '1 millisecond') WHERE id=uid;
  IF NOT FOUND THEN RAISE EXCEPTION 'daily_write_failed'; END IF;
  UPDATE stock_lab.daily_awards SET applied_revision=s.revision+1 WHERE ticket=ticket_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'daily_write_failed'; END IF;
  result_body:=jsonb_build_object('operation',ticket_id,'revision',s.revision+1);
  INSERT INTO stock_lab.receipts(owner,operation,request,result) VALUES(uid,ticket_id,req,result_body);
  IF NOT FOUND THEN RAISE EXCEPTION 'daily_write_failed'; END IF;
  RETURN result_body;
END $$;
REVOKE ALL ON FUNCTION stock_lab.apply_daily(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
