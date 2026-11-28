# 03 — Database Relationship Model

PostgreSQL 16 + PostGIS. Conventions:
- PK `id uuid` (UUIDv7, time-ordered). Every tenant-scoped table has `tenant_id uuid not null` + RLS policy.
- `created_at`, `updated_at timestamptz`. Soft delete (`deleted_at`) only where history matters (products, merchants). Money is `bigint` minor units + `currency char(3)`.
- Enums as Postgres enums for states. Mutable entities have a `version int` (optimistic concurrency + real-time ordering).
- Monetary and state history is append-only.

## 1. Core ERD

```mermaid
erDiagram
  TENANTS ||--o{ USERS : has
  TENANTS ||--o{ COUNTRIES_ENABLED : operates
  CITIES ||--o{ DELIVERY_ZONES : contains
  USERS ||--o| CUSTOMER_PROFILES : "is"
  USERS ||--o| COURIER_PROFILES : "is"
  USERS ||--o{ MERCHANT_MEMBERS : "works at"
  USERS ||--o{ ROLE_ASSIGNMENTS : has
  ROLES ||--o{ ROLE_PERMISSIONS : grants
  MERCHANTS ||--o{ MERCHANT_BRANCHES : has
  MERCHANTS ||--o{ MERCHANT_MEMBERS : employs
  MERCHANTS ||--o{ MERCHANT_DOCUMENTS : submits
  MERCHANT_BRANCHES ||--o{ INVENTORY : stocks
  MERCHANTS ||--o{ PRODUCT_CATEGORIES : defines
  PRODUCT_CATEGORIES ||--o{ PRODUCTS : groups
  PRODUCTS ||--o{ PRODUCT_VARIANTS : has
  PRODUCTS ||--o{ PRODUCT_OPTION_GROUPS : offers
  OPTION_GROUPS ||--o{ OPTIONS : contains
  PRODUCT_VARIANTS ||--o{ INVENTORY : tracked
  CUSTOMER_PROFILES ||--o{ ADDRESSES : saves
  CUSTOMER_PROFILES ||--o{ CARTS : owns
  CARTS ||--o{ CART_ITEMS : contains
  CARTS ||--o| PRICE_QUOTES : quoted
  CUSTOMER_PROFILES ||--o{ ORDERS : places
  MERCHANT_BRANCHES ||--o{ ORDERS : fulfils
  ORDERS ||--o{ ORDER_ITEMS : contains
  ORDERS ||--o{ ORDER_STATUS_HISTORY : logs
  ORDERS ||--o{ PAYMENTS : paid_by
  PAYMENTS ||--o{ REFUNDS : refunded_by
  ORDERS ||--o{ DELIVERY_ORDERS : "part of"
  DELIVERIES ||--o{ DELIVERY_ORDERS : carries
  DELIVERIES ||--o{ DISPATCH_OFFERS : offered
  DELIVERIES ||--o{ COURIER_ASSIGNMENTS : assigned
  DELIVERIES ||--o{ DELIVERY_STATUS_HISTORY : logs
  COURIER_PROFILES ||--o{ COURIER_ASSIGNMENTS : takes
  COURIER_PROFILES ||--o{ COURIER_VEHICLES : owns
  COURIER_PROFILES ||--o{ COURIER_LOCATIONS : reports
  LEDGER_TRANSACTIONS ||--|{ LEDGER_ENTRIES : "balanced set"
  LEDGER_ACCOUNTS ||--o{ LEDGER_ENTRIES : posted_to
  ORDERS ||--o{ REVIEWS : reviewed
  ORDERS ||--o{ SUPPORT_TICKETS : about
  PROMOTIONS ||--o{ PROMO_REDEMPTIONS : redeemed
  ORDERS ||--o| PROMO_REDEMPTIONS : uses
```

## 2. Table catalogue

### Tenancy and platform
| Table | Key columns | Notes |
|---|---|---|
| tenants | slug unique, name, status, plan_id, default_locale, branding jsonb | Not RLS-scoped (platform level) |
| tenant_domains | tenant_id, host unique, kind (customer/admin/merchant/api) | |
| tenant_secrets | tenant_id, provider, key_ref (KMS ciphertext), last_verified_at | Never readable via API |
| plans, subscriptions, saas_invoices | price, per_order_fee, period | SaaS billing |
| feature_flags | key, scope (platform/tenant/country/city), scope_id, enabled, rules jsonb | unique(key, scope, scope_id) |
| settings | scope, scope_id, key, value jsonb | Config cascade |

### Geography
| Table | Key columns | Notes |
|---|---|---|
| countries | iso2 PK, currency, phone_prefix, tax defaults | Global reference |
| tenant_countries | tenant_id, iso2, enabled, psp, sms_provider | |
| cities | tenant_id, country, name, timezone, center geography(Point) | |
| delivery_zones | tenant_id, city_id, name, area geography(MultiPolygon), active, vehicle_rules jsonb | GIST index on area |
| addresses | tenant_id, user_id, label, location geography(Point), formatted, landmark, instructions, place_id | GIST index. Pin required |

### Identity and access
| Table | Key columns | Notes |
|---|---|---|
| users | tenant_id, phone_e164, email, password_hash null, status, locale | unique(tenant_id, phone), unique(tenant_id, lower(email)). A person can be a customer in two tenants (separate rows) |
| customer_profiles | user_id PK, default_address_id, referral_code unique, marketing_consent | |
| sessions | user_id, device_id, refresh_hash, family_id, expires_at, revoked_at | |
| otp_challenges | phone, purpose, code_hash, attempts, expires_at | Rate-limited |
| devices | user_id, platform, push_token, app_version | |
| roles | tenant_id null(=system), name, scope_type (tenant/merchant) | |
| permissions | key PK (e.g. `order.refund`) | Seeded |
| role_permissions | role_id, permission_key, constraints jsonb (e.g. max_refund) | |
| role_assignments | user_id, role_id, scope_id (merchant_id/city_id) | |
| admin users | = users with staff roles + `staff_profiles` (2FA secret, ip allow-list) | |

### Merchants and catalogue
| Table | Key columns | Notes |
|---|---|---|
| merchants | tenant_id, legal_name, brand_name, category (food/grocery/pharmacy/retail), status (draft/pending/approved/suspended), cac_number, tin, commission_rule_id | |
| merchant_members | merchant_id, user_id, branch_id null, role | |
| merchant_documents | merchant_id, type, s3_key, status, reviewed_by | |
| merchant_branches | merchant_id, name, location geography, address, zone_id, delivery_radius_m, min_order, prep_time_min, is_open, paused_until, accepts_cod | |
| opening_hours | branch_id, weekday, opens, closes; special_hours(date) | |
| merchant_bank_accounts | merchant_id, bank_code, account_number_enc, account_name, psp_recipient_code, verified | |
| product_categories | merchant_id, name, sort, schedule jsonb | |
| products | merchant_id, category_id, name, description, images[], dietary_tags[], age_restricted, rx_required, size_class, sold_by (unit/weight), deleted_at | |
| product_variants | product_id, name, price, sku, barcode | Every product has ≥ 1 variant |
| option_groups / options | name, min, max, required / name, price_delta | product_option_groups join |
| inventory | branch_id, variant_id, qty null (= untracked), available bool, available_schedule | unique(branch_id, variant_id) |

### Cart, pricing, promotions
| Table | Key columns | Notes |
|---|---|---|
| carts | customer_id, branch_id, status (active/checkout/converted/abandoned) | One active cart per customer per branch |
| cart_items | cart_id, variant_id, qty, options jsonb, substitution_pref, note | |
| pricing_rules | scope, base_fee, per_km, per_min, min_fee, max_fee, surge jsonb, small_order_threshold/fee, service_fee_pct/min/max | |
| tax_rules | country, applies_to (fees/items), rate_bps, inclusive | |
| commission_rules | scope, rate_bps, fixed, applies_to | |
| price_quotes | cart_id, breakdown jsonb, route_distance_m, route_duration_s, expires_at, hash | Immutable. Order references it |
| promotions | code null, type (pct/fixed/free_delivery), funding (platform/merchant/split), budget, per_user_limit, targeting jsonb, starts/ends | |
| promo_redemptions | promotion_id, user_id, order_id unique, amount | unique(promotion_id, order_id) |
| referrals, loyalty_accounts, loyalty_entries | | Points are a ledger too |

### Orders and payments
| Table | Key columns | Notes |
|---|---|---|
| orders | tenant_id, number (human, per tenant), customer_id, branch_id, quote_id, status, version, scheduled_for, address snapshot jsonb, totals (subtotal, delivery_fee, service_fee, tax, tip, discount, total), payment_method, customer_code (pickup), delivery_otp_hash, idempotency_key | unique(tenant_id, idempotency_key). Indexes (tenant_id, status, created_at), (branch_id, status) |
| order_items | order_id, variant_id, name/price snapshot, qty, options snapshot, final_qty/weight, substitution_of | Snapshots: prices never re-read from catalogue |
| order_status_history | order_id, from, to, actor_type, actor_id, reason_code, note, at | Append-only |
| payments | order_id, provider, method, amount, status, provider_ref unique, authorization_code null, idempotency_key unique | |
| payment_methods | user_id, provider, authorization_code_enc, brand, last4, exp, reusable | No PAN/CVV ever |
| refunds | payment_id, amount, reason, status, provider_ref unique, requested_by, approved_by | Partial allowed, sum ≤ captured (check in transaction) |
| webhook_events | provider, provider_event_id, signature_ok, payload jsonb, processed_at | unique(provider, provider_event_id) → duplicate protection |
| idempotency_keys | key, user_id, route, request_hash, response jsonb, expires_at | |

### Couriers and dispatch
| Table | Key columns | Notes |
|---|---|---|
| courier_profiles | user_id PK, status (applicant/kyc_pending/approved/suspended), city_id, zones[], rating, acceptance_7d, completion_7d, cod_limit | |
| courier_vehicles | courier_id, type (bicycle/motorbike/car/van), plate, capacity_class, active | |
| courier_documents / kyc_checks | type (nin/bvn/licence/selfie/vehicle_papers), provider, result, s3_key | |
| courier_sessions | courier_id, online_at, offline_at, zone_id | Online-time stats |
| deliveries | tenant_id, courier_id null, status, version, pickup point, stops jsonb, batch bool, eta, cod_amount | |
| delivery_orders | delivery_id, order_id unique-when-active, sequence | |
| dispatch_offers | delivery_id, courier_id, score, score_breakdown jsonb, status (pending/accepted/declined/expired), expires_at | Index (delivery_id, status) |
| courier_assignments | delivery_id, courier_id, assigned_by (system/ops), active | **Unique partial index (delivery_id) WHERE active** |
| delivery_status_history | as order history + location at transition | |
| delivery_proofs | delivery_id, type (otp/photo/signature/id_check), s3_key, verified | |
| courier_locations | courier_id, at, point, speed, heading, accuracy, battery | Partitioned monthly, 90-day retention, BRIN on at |

### Money
| Table | Key columns | Notes |
|---|---|---|
| ledger_accounts | tenant_id, owner_type (platform/merchant/courier/customer/psp), owner_id, kind (payable/receivable/revenue/cash_held/wallet/clearing), currency | |
| ledger_transactions | tenant_id, type, ref_type, ref_id, idempotency_key unique, posted_at | |
| ledger_entries | transaction_id, account_id, direction (dr/cr), amount > 0 | Deferred constraint trigger: Σdr = Σcr per transaction |
| merchant_settlements | merchant_id, period, gross, commission, refunds, adjustments, net, status, statement_s3_key | |
| courier_earnings | courier_id, delivery_id, base, distance, bonus, tip, cancellation_fee | Derived view over the ledger + detail rows |
| courier_payouts | courier_id, amount, status, provider_ref unique, requested/automatic | |
| cash_remittances | courier_id, amount, method, verified_by | COD float |

### Engagement, support, audit
| Table | Notes |
|---|---|
| notifications, notification_templates, notification_preferences, campaigns, segments | Templates per tenant + locale + channel |
| conversations, messages, masked_numbers | Order-scoped chat and call masking |
| reviews | order_id, target_type (merchant/courier/product), target_id, rating 1–5, comment, moderated. unique(order_id, target_type, target_id) |
| support_tickets, ticket_messages, disputes | requester type, category, priority, SLA due, assignee, linked order/refund, internal notes flag |
| audit_logs | append-only, hash-chained |
| outbox_events | aggregate, aggregate_id, version, type, payload, published_at. Index on unpublished |

## 3. Data retention (NDPA-aligned defaults, configurable per tenant)
| Data | Retention |
|---|---|
| Raw GPS points | 90 days, then aggregated route polyline per delivery |
| KYC documents | Duration of courier relationship + 5 years (AML/legal), then deletion |
| Orders, payments, ledger | 7 years (tax/accounting), PII pseudonymised on account deletion |
| Chat messages | 1 year |
| OTP challenges, sessions | 30 days after expiry |
| Audit logs | 7 years |
| Marketing data | Until consent is withdrawn |

## 4. Migration rules
Prisma migrations in CI against a disposable Postgres. No destructive change without an expand → migrate → contract sequence. RLS policies and PostGIS objects live in raw-SQL migrations. Seed scripts are dev/demo only (a "Demo Lagos" tenant), never run in production.
