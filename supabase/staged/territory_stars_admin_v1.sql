-- DRAFT. Owner admin summary of Telegram Stars sales. Read-only, aggregates only:
-- no Telegram IDs, charge IDs or player names leave this function.
-- Apply after territory_stars_v1.sql.
BEGIN;
CREATE FUNCTION public.territory_admin_stars_summary_v1(p_days integer DEFAULT 30) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  days integer := least(greatest(coalesce(p_days, 30), 1), 365);
  since timestamptz := date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - make_interval(days => days - 1);
  active integer;
BEGIN
  SELECT count(*) INTO active FROM public.players
    WHERE last_seen_at >= since AND NOT coalesce(banned, false);
  RETURN (
    WITH sold AS (
      SELECT o.* FROM territory_private.stars_orders_v1 o WHERE o.paid_at >= since AND o.state IN ('paid','refunded')
    ), backs AS (
      SELECT o.* FROM territory_private.stars_orders_v1 o WHERE o.refunded_at >= since AND o.state = 'refunded'
    )
    SELECT jsonb_build_object(
      'days', days,
      'since', since,
      'ordersCreated', (SELECT count(*) FROM territory_private.stars_orders_v1 WHERE created >= since),
      'purchases', (SELECT count(*) FROM sold),
      'buyers', (SELECT count(DISTINCT player_id) FROM sold),
      'starsGross', (SELECT coalesce(sum(amount), 0) FROM sold),
      'refunds', (SELECT count(*) FROM backs),
      'starsRefunded', (SELECT coalesce(sum(amount), 0) FROM backs),
      'review', (SELECT count(*) FROM territory_private.stars_orders_v1 WHERE state = 'review')
        + (SELECT count(*) FROM territory_private.stars_unmatched_v1),
      'activePlayers', active,
      'byDay', coalesce((SELECT jsonb_agg(jsonb_build_object('day', d, 'purchases', n, 'stars', s) ORDER BY d DESC)
        FROM (SELECT (paid_at AT TIME ZONE 'UTC')::date d, count(*) n, sum(amount) s FROM sold GROUP BY 1) x), '[]'::jsonb),
      'byPack', coalesce((SELECT jsonb_agg(jsonb_build_object('sku', sku, 'purchases', n, 'stars', s) ORDER BY s DESC, sku)
        FROM (SELECT sku, count(*) n, sum(amount) s FROM sold GROUP BY 1) x), '[]'::jsonb)
    ));
END $$;
REVOKE ALL ON FUNCTION public.territory_admin_stars_summary_v1(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.territory_admin_stars_summary_v1(integer) TO service_role;
COMMIT;
