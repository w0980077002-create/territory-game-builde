-- Only AFTER full staging acceptance, production Edge validation and owner approval.
-- Explicit operation; NEVER included in automatic migrations.
BEGIN;
DO $enable$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM territory_clan_style_v1.settings WHERE singleton AND routing_ready AND NOT sales_enabled) THEN RAISE EXCEPTION 'clan_style_routing_not_ready'; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='territory_private.stars_orders_v1'::regclass AND tgname='style_guard_stones_charge' AND tgenabled IN('O','A')) THEN RAISE EXCEPTION 'clan_style_missing_charge_guard'; END IF;
END $enable$;
UPDATE territory_clan_style_v1.settings SET sales_enabled=true WHERE singleton;
COMMIT;
