-- Temporary 1-Star pack for checking a real payment: 1 Dark Stone, once per account. Approved by the owner on 25.12.
-- Applies on top of territory_stars_v1.sql. Existing packs, prices, orders, balances and functions are not changed.
-- Every other pack still costs at least 100 Stars.
BEGIN;
ALTER TABLE territory_private.stars_catalog_v1 DROP CONSTRAINT stars_catalog_v1_amount_check,
  ADD CONSTRAINT stars_catalog_v1_amount_check CHECK (amount BETWEEN 100 AND 10000
    OR (sku = 'test_stone' AND amount = 1 AND dark_stones = 1 AND per_player_limit IS NOT DISTINCT FROM 1));
ALTER TABLE territory_private.stars_orders_v1 DROP CONSTRAINT stars_orders_v1_amount_check,
  ADD CONSTRAINT stars_orders_v1_amount_check CHECK (amount BETWEEN 100 AND 10000
    OR (sku = 'test_stone' AND amount = 1 AND dark_stones = 1));
INSERT INTO territory_private.stars_catalog_v1(sku,title,description,amount,dark_stones,per_player_limit,sort)
  VALUES ('test_stone','1 Dark Stone','1 Dark Stone for the Dark Cave. Once per account.',1,1,1,0);
COMMIT;

-- Open after the matching Edge function and client are live:
--   UPDATE territory_private.stars_catalog_v1 SET active = true WHERE sku = 'test_stone';
-- Close after the owner's test payment; paid orders are kept:
--   UPDATE territory_private.stars_catalog_v1 SET active = false WHERE sku = 'test_stone';
