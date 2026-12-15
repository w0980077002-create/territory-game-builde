-- TERRITORY #466. One read-only snapshot, one row per visible player.
-- Keep snapshots private: player_id is needed to detect cross-player transfers.
WITH sources AS (
  SELECT p.id AS player_id, parts.container, parts.items
  FROM public.players p
  CROSS JOIN LATERAL (VALUES
    ('inventory', p.game_state->'inventory'), ('belt', p.game_state->'belt')
  ) parts(container, items)
), entries AS (
  SELECT s.player_id, s.container, item
  FROM sources s
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(s.items) = 'array' THEN s.items ELSE '[]'::jsonb END
  ) AS items(item)
  WHERE NOT (s.container = 'belt' AND item = 'null'::jsonb)
), inspected AS (
  SELECT player_id, container, item,
    item->>'type' AS item_type,
    CASE WHEN jsonb_typeof(item->'qty') = 'number' THEN (item->>'qty')::numeric END AS qty
  FROM entries
), classified AS (
  SELECT *,
    CASE
      WHEN item_type IN ('potion', 'elixir', 'arena') THEN
        COALESCE(jsonb_typeof(item->'name') = 'string'
          AND length(btrim(item->>'name')) > 0
          AND jsonb_typeof(item->'rarity') = 'string'
          AND item->>'rarity' IN ('common', 'rare', 'epic', 'legendary')
          AND COALESCE(jsonb_typeof(item->'arenaEffect'), 'null') IN ('null', 'string')
          AND COALESCE(jsonb_typeof(item->'effect'), 'null') IN ('null', 'object')
          AND qty BETWEEN 1 AND 9007199254740991 AND qty = trunc(qty), false)
      ELSE container = 'inventory' AND COALESCE(item_type IN ('material', 'equipment'), false)
    END AS valid
  FROM inspected
), errors AS (
  SELECT player_id, count(*) AS invalid_sections, 0::bigint AS invalid_entries
  FROM sources WHERE jsonb_typeof(items) IS DISTINCT FROM 'array' GROUP BY player_id
  UNION ALL
  SELECT player_id, 0, count(*) FROM classified WHERE NOT valid GROUP BY player_id
), health AS (
  SELECT player_id, sum(invalid_sections) AS invalid_sections, sum(invalid_entries) AS invalid_entries
  FROM errors GROUP BY player_id
), quantities AS (
  SELECT player_id, jsonb_build_object(
    'type', item_type, 'name', item->'name', 'rarity', item->'rarity',
    'arenaEffect', COALESCE(item->'arenaEffect', 'null'::jsonb),
    'effect', COALESCE(item->'effect', 'null'::jsonb)
  ) AS kind, sum(trunc(qty)) AS quantity
  FROM classified WHERE valid AND item_type IN ('potion', 'elixir', 'arena')
  GROUP BY player_id, kind
), balances AS (
  SELECT player_id,
    jsonb_agg(jsonb_build_object('kind', kind, 'quantity', quantity::text) ORDER BY kind) AS stocks
  FROM quantities GROUP BY player_id
)
SELECT p.id AS player_id, COALESCE(h.invalid_sections, 0) AS invalid_sections,
  COALESCE(h.invalid_entries, 0) AS invalid_entries, COALESCE(b.stocks, '[]'::jsonb) AS stocks
FROM public.players p
LEFT JOIN health h ON h.player_id = p.id
LEFT JOIN balances b ON b.player_id = p.id
ORDER BY p.id;
