# 04 — Module & Feature Inventory

Legend: **v1** = required for commercial launch · **v1.1** = shortly after launch · **v2** = later / behind a flag. Phase = the roadmap phase where it is built (see `06-roadmap.md`).

## Customer app (Expo iOS/Android + customer web)
| Area | Feature | Rel. | Phase |
|---|---|---|---|
| Auth | Phone + OTP signup/login, email + password, Google/Apple, password reset, session list/revoke | v1 | 3–4 |
| Profile | Profile, multiple saved addresses with **pin drop + landmark + instructions** | v1 | 4 |
| Discovery | Location detect / manual address, category tabs (Food, Grocery, Pharmacy, Shops), merchant list serving the point, search (merchants + products), filters (price, rating, ETA, distance, open now, free delivery), featured, banners, recently ordered, favourites | v1 | 4 |
| Discovery | Personalised recommendations (rule-based v1: history + popularity per zone) | v1 | 4 |
| Discovery | ML recommendations | v2 | — |
| Merchant page | Profile, hours, rating and reviews, categories, products with images/variants/modifiers/dietary tags, availability, ETA | v1 | 4 |
| Grocery | Weight-based items, substitution preference per item, live substitution approval | v1 | 4 |
| Pharmacy | OTC items, pharmacist confirmation state | v1 | 4 |
| Pharmacy | Prescription upload flow | v2 (flag) | — |
| Cart | Persistent server cart, quantities, customisations, promo codes, fee/tax/tip breakdown, min basket / small-order fee | v1 | 4 |
| Checkout | Address, instructions, ASAP or scheduled slot, payment method, summary, 18+ declaration where needed | v1 | 4 |
| Payments | Card (Paystack hosted, saved via token), bank transfer, USSD, wallet, cash on delivery | v1 | 4/8 |
| Payments | Apple Pay / Google Pay (where Paystack supports them), BNPL | v1.1 / v2 | 8 |
| Tracking | Live map, timeline, courier card (name, photo, vehicle, rating), ETA, masked call + chat, delivery OTP display, freshness indicator | v1 | 4/8 |
| History | Orders, reorder, receipts (PDF/email), refund status | v1 | 4 |
| Engagement | Push, SMS, email, in-app chat with support, ratings (merchant + courier + items), complaints/refund requests with photo | v1 | 4 |
| Engagement | Referral programme | v1 | 7 |
| Engagement | Loyalty points | v1.1 | 7 |
| Privacy | Consent management, data export, account deletion | v1 | 4 |

## Courier app (Expo, Android-first)
| Area | Feature | Rel. | Phase |
|---|---|---|---|
| Onboarding | Signup, NIN/BVN/licence check via KYC provider, selfie liveness, vehicle info + papers, document upload, bank account (name resolution), contract acceptance, approval status | v1 | 5 |
| Availability | Online/offline, zone selection, vehicle selection, background location with clear permission prompts | v1 | 5 |
| Offers | Full-screen offer with sound/vibration, pickup/drop-off/earnings/distance, countdown, accept/decline with reason | v1 | 5 |
| Delivery | Step flow (to pickup → arrived → verify order code → picked up → to customer → arrived → proof), deep-link navigation to Google Maps/Waze, multi-stop batches, masked calling, chat, fail/cancel with reason and photo | v1 | 5 |
| Proof | OTP, photo, signature, ID check for age-restricted | v1 | 5 |
| COD | Cash to collect shown, cash float balance, remittance flow, blocking at limit | v1 | 5 |
| Earnings | Per-delivery breakdown, tips, bonuses, daily/weekly totals, wallet, payout history, withdrawal request | v1 | 5 |
| Performance | Acceptance, completion, cancellation, avg time, rating, history | v1 | 5 |
| Safety | SOS (alerts ops + emergency contact), incident report, share trip status | v1 | 5 |
| Incentives | Quests/boosts display (configured by ops) | v1.1 | 7 |
| Offline | Queue status updates and GPS points, sync on reconnect | v1 | 5 |

## Merchant portal + tablet PWA
| Area | Feature | Rel. | Phase |
|---|---|---|---|
| Onboarding | Business registration, CAC/TIN, branches, documents, bank account, approval status | v1 | 6 |
| Orders | Real-time incoming orders with loud repeating alert, accept with prep time / reject with reason, preparing → ready, item unavailable → substitute/refund, courier info and ETA, handover code, history | v1 | 6 |
| Orders | Printer support (ESC/POS via browser or local bridge) | v1.1 | 6 |
| Catalogue | Categories, products, images (optimised), variants, modifier groups, availability schedules, bulk stock/availability, CSV import/export, barcode/SKU | v1 | 6 |
| Store | Hours, special hours, temporary pause, delivery radius, min order, prep time, COD on/off, multiple branches, staff accounts with roles | v1 | 6 |
| Dashboard | Orders, revenue, pending, avg prep time, cancellation rate, rating, top items | v1 | 6 |
| Finance | Gross, commission, net, refunds/adjustments, settlements, downloadable statements (PDF/CSV) | v1 | 6 |
| Marketing | Merchant-funded promotions | v1.1 | 7 |

## Tenant admin / operations / support / finance
| Area | Feature | Rel. | Phase |
|---|---|---|---|
| Overview | KPI board: total/active/unassigned/preparing/in-transit/completed/cancelled, active couriers/merchants, GMV, revenue, avg delivery time, completion rate, by city and period | v1 | 7 |
| Live ops | Map of active deliveries, couriers (fresh/stale), merchants, drop-offs, zone overlays, unassigned/delayed/failed queues, manual assign/reassign, intervention, emergency cancel, SOS handling | v1 | 7 |
| Orders | Search/filter, full detail + timeline + payments + audit, refunds (role limits), cancellations, disputes | v1 | 7 |
| Couriers | Applications and KYC review, approve/reject/suspend/reactivate, performance, complaints, incentives, payouts | v1 | 7 |
| Merchants | Approve, manage, suspend, commission, branches, performance, settlements | v1 | 7 |
| Finance | Revenue, commissions, courier payments, refunds, promo spend, balances, settlements, payout batches with approval, reconciliation, exports | v1 | 7 |
| Marketing | Promo codes, discounts, campaigns, referral settings, segments, push/email/SMS campaigns, banners, featured merchants | v1 | 7 |
| Support | Tickets from all actors, queues, SLAs, internal notes, refunds from tickets, dispute resolution, macros | v1 | 7 |

## Tenant super admin
Roles and granular permissions with limits · staff invites + 2FA enforcement · countries/cities · zone polygon editor · currency/tax · commission rules · delivery pricing + surge · service fees · min order · dispatch weights/radius/timeouts · payment, SMS, email and maps provider config (write-only secrets + test) · notification templates per locale · feature flags · branding/theme/legal pages · audit log viewer · v1, phase 7.

## Platform console (SaaS owner)
Tenant CRUD + lifecycle · plans and subscriptions · usage metering (delivered orders) and invoicing · global feature flags · system health (queues, sockets, DB, PSP error rates) · security monitoring (auth anomalies) · cross-tenant audit · break-glass access · mobile build orchestration · v1 (billing automation v1.1), phase 7.

## Backend cross-cutting
Auth, RBAC + resource policies, RLS tenancy, config cascade, pricing engine, commission engine, promotions engine, order and delivery state machines, dispatch engine, GPS tracking, real-time gateway, outbox/events, notifications, messaging + masking, reviews, support, ledger, settlements/payouts, reconciliation, reporting, audit, file uploads + AV scan, i18n, rate limiting, observability. All v1.
