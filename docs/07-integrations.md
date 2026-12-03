# 07 — External Integrations & Required Credentials

Credentials are configured **per tenant** (in the tenant super-admin, stored encrypted) unless marked *Platform*. Nothing goes in frontend code except publishable keys explicitly designed to be public (and even those are restricted by referrer/bundle ID).

| # | Service | Purpose | Owner | What you need to obtain | Needed by phase |
|---|---|---|---|---|---|
| 1 | **Paystack** | Card, bank transfer, USSD, Apple Pay; saved cards (authorization codes); refunds; Transfers for merchant/courier payouts; bank account name resolution | Tenant | Business account (CAC-registered company), **test** secret + public keys now, live keys after compliance review, webhook URL configured, Transfers enabled (needs approval; consider OTP-disabled transfers for automation) | 3 (test), 8 (live) |
| 2 | Flutterwave | Secondary PSP / failover, wider pan-African coverage for future countries | Tenant | Test + live keys, webhook secret hash | 8 |
| 3 | **Google Maps Platform** | Places Autocomplete, Geocoding / reverse geocoding, Routes API (directions, route matrix for ETA), Maps SDK for Android/iOS, Maps JS for web | Platform (billing) or tenant | GCP project with billing, separate restricted keys: server key (IP-restricted), Android key (package + SHA-1), iOS key (bundle ID), web key (referrer). Budget alerts | 3 (server), 4 (apps) |
| 4 | **Termii** | OTP (DND route, which is required for Nigerian numbers on DND), transactional SMS, WhatsApp messages, number masking / virtual numbers if contracted | Tenant | API key, **registered sender ID** (takes days; start early), DND route activation | 2a (dev sink), 8 (live) |
| 5 | Africa's Talking | Alternative SMS + voice for **call masking** | Tenant | API key, voice number | 8 |
| 6 | **Expo / EAS** | Builds, OTA updates, push notification service | Platform | Expo organisation, EAS subscription | 2a |
| 7 | Firebase Cloud Messaging | Android push (through Expo) | Tenant app | Firebase project per tenant app, FCM v1 service account | 4 |
| 8 | Apple Developer + APNs | iOS distribution and push | Tenant | Apple Developer account **in the tenant's legal name** (Q2), APNs key | 4/10 |
| 9 | Google Play Console | Android distribution | Tenant | Developer account (tenant), app signing | 10 |
| 10 | **Dojah** (or Smile ID / Prembly) | Courier KYC: NIN, BVN, driver's licence, selfie liveness. Merchant CAC lookup | Tenant | Sandbox app ID + key, then live with per-check pricing | 5 |
| 11 | Email: Resend / Postmark / AWS SES | Transactional email (receipts, statements, invites) | Platform domain or tenant domain | Verified sending domain (SPF, DKIM, DMARC) | 2a (Mailpit locally), 8 |
| 12 | AWS | Hosting: ECS, RDS, ElastiCache, S3, CloudFront, KMS, Secrets Manager, WAF | Platform | AWS account (Organizations: separate staging/prod accounts), domain in Route 53 or Cloudflare | 10 (staging earlier, phase 4–5) |
| 13 | GitHub | Repo + Actions CI/CD | Platform | Private repo, environments with protected secrets | 2a |
| 14 | Sentry | Error tracking (API, web, mobile) | Platform | Organisation + DSNs | 2a |
| 15 | Grafana Cloud (or Datadog) | Logs, metrics, traces via OpenTelemetry | Platform | Stack + OTLP endpoint/token | 9–10 |
| 16 | ClamAV | Upload virus scanning (self-hosted container) | Platform | None | 3 |
| 17 | PDF rendering | Settlement statements, receipts (self-hosted, e.g. Playwright/Chromium or pdfmake) | Platform | None | 6 |
| 18 | Courier insurance partner (optional) | Per-trip accident cover | Tenant | Commercial agreement (Q9) | 5 |

## Status (2026-12-03, Phase 8)
| Service | Built | Verified with real credentials | To switch on |
|---|---|---|---|
| Paystack | Payments, refunds, transfers, key check, bank list, account name | Yes (test mode) | Live: `PAYSTACK_LIVE_ALLOWED=true` in production + tenant taken live; turn off transfer OTP for automatic payouts |
| Termii | SMS on the DND channel, platform or tenant account | No | `SMS_PROVIDER=termii` + `TERMII_API_KEY`, `TERMII_SENDER_ID` (registered), `TERMII_BASE_URL`; or a tenant enters its own in Setup |
| Dojah | NIN check with name match | No | `KYC_PROVIDER=dojah` + `DOJAH_APP_ID`, `DOJAH_SECRET_KEY` (`DOJAH_SANDBOX=true` for sandbox keys) |
| Google Maps | Routes (distance), Places autocomplete and details, reverse geocoding | No | `MAPS_PROVIDER=google` + `GOOGLE_MAPS_SERVER_KEY` (enable Routes API, Places API (New), Geocoding API; restrict by server IP) |
| Expo push | Push to Android/iOS via Expo, outbox publisher | No (server tested; Expo Go cannot receive pushes) | `PUSH_PROVIDER=expo`; EAS project per app (its id in the app config) and a development build |
| Email | SMTP: invites, password reset | Yes, locally (Mailpit) | `SMTP_URL` of Resend/Postmark/SES with a verified sending domain; `EMAIL_FROM`; `WEB_BASE_URL` (https) |
| Flutterwave, Africa's Talking | Not built (decision T47) | | |

## Start now (long lead time)
1. Paystack **test** account (instant) and the company compliance documents for live keys.
2. **Termii sender ID registration** (several days; needs company documents).
3. Google Cloud project + billing.
4. Expo account.
5. Apple Developer enrolment for the pilot tenant (D-U-N-S number can take 1–2 weeks).
6. Dojah sandbox.

## Compliance checklist (Nigeria)
- **NDPA 2023 / NDPC**: privacy notice, lawful basis per processing purpose, DPIA (GPS tracking and KYC are high-risk processing), Data Protection Officer if thresholds apply, annual audit filing, breach notification within 72 h, cross-border transfer safeguards (hosting region).
- **FCCPC**: transparent pricing (full fee breakdown before payment), refund policy displayed.
- **CBN**: avoid holding customer funds as an unlicensed payment provider (Q1). Wallet balances are limited to refunds/credits redeemable on-platform, to be reviewed with counsel.
- **Tax**: VAT 7.5% on platform fees and commissions, invoices to merchants, withholding tax considerations for merchant payouts.
- **Pharmacy**: PCN rules; OTC only at launch (Q3).
- **Courier**: independent contractor agreement, Lagos State traffic rules and motorcycle restriction zones encoded as zone vehicle rules, LASDRI/permit requirements to confirm with counsel.
