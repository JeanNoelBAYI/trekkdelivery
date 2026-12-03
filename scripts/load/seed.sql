-- Load-test tenant "load": 50 stores (24/7, 5 items each), 2,000 customers with an address, 5,000 approved
-- couriers online across Lagos, 50 store owners. Ids are derived from names (pg_temp.v4) so the k6 script can
-- compute them. Safe to run twice. Never run in production (cash on delivery only; no Paystack keys).

-- Deterministic version-4 UUIDs from a name (k6-peak.js derives the same ones).
CREATE FUNCTION pg_temp.v4(x text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$
  SELECT (substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-4' || substr(h, 14, 3) || '-8' || substr(h, 18, 3) || '-' || substr(h, 21, 12))::uuid
  FROM (SELECT md5('v2:' || x) AS h) m
$f$;

BEGIN;
DO $$
DECLARE t uuid := '00000000-0000-4000-8000-00000000100b';
DECLARE city uuid := pg_temp.v4('load-city');
BEGIN
  IF EXISTS (SELECT 1 FROM tenants WHERE id = t) THEN RAISE NOTICE 'load tenant exists; nothing to do'; RETURN; END IF;
  INSERT INTO tenants (id, slug, name, status) VALUES (t, 'load', 'Load Test', 'active');
  PERFORM set_config('app.tenant_id', t::text, true);
  INSERT INTO cities (id, tenant_id, name, center) VALUES (city, t, 'Lagos', ST_SetSRID(ST_MakePoint(3.3792, 6.5244), 4326)::geography);
  INSERT INTO delivery_zones (id, tenant_id, city_id, name, area) VALUES (pg_temp.v4('load-zone'), t, city, 'Greater Lagos',
    ST_Multi(ST_GeomFromText('POLYGON((3.20 6.40, 3.60 6.40, 3.60 6.70, 3.20 6.70, 3.20 6.40))', 4326))::geography);
  INSERT INTO pricing_rules (tenant_id, base_fee_kobo, per_km_kobo, min_fee_kobo, max_fee_kobo, service_fee_bps, service_fee_min_kobo, service_fee_max_kobo, small_order_threshold_kobo, small_order_fee_kobo)
    VALUES (t, 50000, 10000, 50000, 300000, 500, 10000, 100000, 300000, 20000);
  -- Stores on a 10 x 5 grid (about 33 x 22 km), radius 8 km.
  INSERT INTO merchants (id, tenant_id, brand_name, category, status, cac_number)
    SELECT pg_temp.v4('load-merchant-' || i), t, 'Load Store ' || i, 'food', 'approved', 'RC' || (100000 + i) FROM generate_series(1, 50) i;
  INSERT INTO merchant_branches (id, tenant_id, merchant_id, city_id, name, location, address, delivery_radius_m, min_order_kobo, prep_time_min)
    SELECT pg_temp.v4('load-branch-' || i), t, pg_temp.v4('load-merchant-' || i), city, 'Branch ' || i,
      ST_SetSRID(ST_MakePoint(3.25 + (i % 10) * 0.03, 6.45 + (i / 10) * 0.04), 4326)::geography, 'Load street ' || i, 8000, 0, 10
    FROM generate_series(1, 50) i;
  INSERT INTO opening_hours (tenant_id, branch_id, weekday, opens, closes)
    SELECT t, pg_temp.v4('load-branch-' || i), d, '00:00', '23:59' FROM generate_series(1, 50) i, generate_series(0, 6) d;
  INSERT INTO products (id, tenant_id, merchant_id, name)
    SELECT pg_temp.v4('load-product-' || i || '-' || j), t, pg_temp.v4('load-merchant-' || i), 'Dish ' || j FROM generate_series(1, 50) i, generate_series(1, 5) j;
  INSERT INTO product_variants (id, tenant_id, product_id, name, price_kobo)
    SELECT pg_temp.v4('load-variant-' || i || '-' || j), t, pg_temp.v4('load-product-' || i || '-' || j), 'Regular', 150000 + j * 50000
    FROM generate_series(1, 50) i, generate_series(1, 5) j;
  -- Customers, each living next to a store (customer i near store ((i - 1) % 50) + 1).
  INSERT INTO users (id, tenant_id, phone_e164, display_name)
    SELECT pg_temp.v4('load-customer-' || i), t, '+23481' || lpad(i::text, 8, '0'), 'Customer ' || i FROM generate_series(1, 2000) i;
  INSERT INTO addresses (id, tenant_id, user_id, label, location, formatted, is_default)
    SELECT pg_temp.v4('load-addr-' || i), t, pg_temp.v4('load-customer-' || i), 'Home',
      ST_SetSRID(ST_MakePoint(3.25 + (((i - 1) % 50 + 1) % 10) * 0.03 + 0.004, 6.45 + (((i - 1) % 50 + 1) / 10) * 0.04 + 0.003), 4326)::geography,
      i || ' Load avenue', true
    FROM generate_series(1, 2000) i;
  -- Couriers: approved, identity verified, online, positioned near the stores.
  INSERT INTO users (id, tenant_id, phone_e164, display_name)
    SELECT pg_temp.v4('load-courier-user-' || i), t, '+23490' || lpad(i::text, 8, '0'), 'Rider ' || i FROM generate_series(1, 5000) i;
  INSERT INTO couriers (id, tenant_id, user_id, city_id, status, full_name, vehicle_type, nin_last4, nin_hash, kyc_status, kyc_provider,
      bank_code, bank_account_sealed, bank_account_last4, bank_account_name, online, online_since, last_location, last_location_at, approved_at)
    SELECT pg_temp.v4('load-courier-' || i), t, pg_temp.v4('load-courier-user-' || i), city, 'approved', 'Rider ' || i, 'motorbike',
      lpad((i % 10000)::text, 4, '0'), md5('load-nin-' || i), 'verified', 'sandbox', '058', '\x00'::bytea, '0001', 'Rider ' || i, true, now(),
      ST_SetSRID(ST_MakePoint(3.25 + (i % 10) * 0.03 + (i % 7) * 0.002, 6.45 + ((i / 10) % 5) * 0.04 + (i % 5) * 0.002), 4326)::geography, now(), now()
    FROM generate_series(1, 5000) i;
  -- Store owners (accept orders during the test).
  INSERT INTO users (id, tenant_id, phone_e164, display_name)
    SELECT pg_temp.v4('load-owner-' || i), t, '+23470' || lpad(i::text, 8, '0'), 'Owner ' || i FROM generate_series(1, 50) i;
  INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_id)
    SELECT t, pg_temp.v4('load-owner-' || i), r.id, pg_temp.v4('load-merchant-' || i)
    FROM generate_series(1, 50) i, roles r WHERE r.key = 'merchant_owner' AND r.tenant_id IS NULL;
END $$;
COMMIT;
SELECT (SELECT count(*) FROM couriers WHERE tenant_id = '00000000-0000-4000-8000-00000000100b') AS couriers,
       (SELECT count(*) FROM users WHERE tenant_id = '00000000-0000-4000-8000-00000000100b') AS users;
