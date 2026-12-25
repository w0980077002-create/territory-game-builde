-- Emergency pause: only new sales/pre-checkout. Do NOT remove routing or receipt grants.
BEGIN;
UPDATE territory_clan_style_v1.settings SET sales_enabled=false WHERE singleton;
COMMIT;
