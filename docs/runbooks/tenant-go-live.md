# Taking a company live (pilot: Jino Express)

Goal of Phase 10: **Jino Express live in Lagos as a soft launch**: a few delivery zones, invited stores only, real customers and real money.

## 1. Accounts the company owns (decision Q2: each company is the merchant of record)
Start these early; some take days or weeks.
- [ ] **Paystack** business account in the company's name, compliance approved, **live** keys; transfers enabled with OTP **off** (automatic payouts).
- [ ] **Apple Developer** (organisation, needs a D-U-N-S number: 1–2 weeks) and **Google Play Console** in the company's name: the apps are published under their names.
- [ ] Optional: their own **Termii** sender ID (otherwise the platform's) and **Dojah** app.
- [ ] A domain or subdomain for their web pages if they want one (otherwise `<company>.<platform host>`).
- [ ] Signed agreement: platform terms, data processing agreement (NDPA: the company is the data controller for its customers, the platform the processor), fees.

## 2. Set up the company (no code)
1. Platform console → Create tenant (name, address `jino-express`, brand colour, admin email). The admin receives the invitation.
2. The admin signs in, sets up the authenticator, then in **Setup**:
   - Branding (name, colour), city (Lagos), **delivery zones**: start with 1–3 zones where invited stores and riders are.
   - Pricing, cash on delivery limit, dispatch and rider pay.
   - Paystack: **test** keys first.
3. **Staff**: invite operations, support and finance people (each sets up an authenticator).
4. **Stores**: invite the launch stores to apply from the store portal; approve them in **Stores** once their menu, hours and bank account are in (the store checks the account name with the bank).
5. **Riders**: riders install the courier app and apply; the identity check (Dojah) runs on application; approve in **Riders**. Brief them on cash handling and the hand-over codes.

## 3. Rehearsal on staging (test money)
- [ ] Ten orders end to end: card (Paystack test card) and cash; one store change (item replaced), one cancellation with refund, one failed delivery.
- [ ] A rider cash hand-in and a payout batch approved by a second finance person.
- [ ] Push notifications received on real Android and iPhone builds; SMS codes received on MTN, Airtel, Glo and 9mobile numbers (including a number on DND).
- [ ] Support request answered; customer data export and account deletion tried once.

## 4. Go live (production)
1. Paystack **live** keys entered in Setup (accepted only once the platform has taken the company live: do step 2 first, then this).
2. Paystack **Live** webhook URL in the company's Paystack dashboard: `https://api.<host>/v1/webhooks/paystack/jino-express`.
3. Platform console → **Go live**.
4. Store apps released (see `docs/guides/app-release.md`), first to invited testers, then public.
5. Soft launch: invite customers by link and SMS in the launch zones only; watch the Live board and alarms closely for the first week (daily check-in with the company: delayed orders, cancellations, rider supply, support requests).

## 5. Widening
Add zones and stores gradually. Before each step, check: on-time rate, cancellations, rider supply at lunch and dinner peaks, support backlog, payout success.
