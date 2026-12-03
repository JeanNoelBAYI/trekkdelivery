# Releasing a company's apps (white-label builds)

Each company gets two apps under its **own** name and store accounts: the customer app and the rider app (decision Q2). One codebase builds all of them; the differences live in `tenants/<company>.json`.

## One-time setup per company
1. **Expo account** for the company (or the platform's Expo organisation, with the company's store credentials). Create two EAS projects (customer, rider) and copy their ids into `tenants/<company>.json`.
2. **App identifiers** (`bundleId`): agree them with the company, e.g. `com.jinoexpress.app` and `com.jinoexpress.rider`. They can never change once published.
3. **Artwork**: a 1024×1024 PNG icon on a solid background (`tenants/<company>/icon.png`), brand colour in the manifest.
4. **Store accounts** in the company's legal name: Apple Developer (organisation; needs a D-U-N-S number) and Google Play Console. Connect them to EAS (`eas credentials`) so builds are signed and submitted automatically.
5. **Push notifications**: upload the company's FCM v1 service account (Android) in EAS; the APNs key is created by EAS on the first iOS build.
6. Repository secret `EXPO_TOKEN` (an access token of that Expo account).

`node scripts/mobile/tenant-env.mjs <company> customer` shows the settings a build will use; store builds refuse a manifest that still has `TODO` fields.

## Building
GitHub → Actions → **Mobile build** → Run workflow: company, app (customer or courier), profile:
- **preview**: installable test builds (Android APK link, iOS ad-hoc for registered devices). Use these for the staging rehearsal.
- **production**: store builds; tick **submit** to send them to Google Play internal testing and TestFlight.

Small fixes in JavaScript can ship **over the air** (`eas update --channel production`) without a store review, to phones on the same app version. Anything touching native code or permissions needs a new store build.

## Store submission checklist
**Blocker to resolve before the first submission:** store reviewers must be able to sign in, but sign-in is by SMS code to a Nigerian number. A dedicated review account is needed (a fixed test number accepted only for the reviewer, with no real money access), to be built and agreed with the company. Until then, expect a rejection for "unable to sign in".

Both stores:
- [ ] App name, short and full description, screenshots (phone; tablet optional), category (Food & Drink / Business for the rider app)
- [ ] Privacy policy URL (the company's, describing what the app collects: phone, addresses, location, order history; riders: location while working, NIN check outcome, bank account)
- [ ] Support email or URL
- [ ] Sign-in details for the reviewer (see the blocker above)

Google Play:
- [ ] Data safety form: location (customer: approximate and precise, optional; rider: precise, required for the app's function), personal info (name, phone), financial info (rider bank account), app activity (orders). Encrypted in transit; users can request deletion (the app has **Delete my account**)
- [ ] Content rating questionnaire, target audience (18+ for riders), ads: none
- [ ] Rider app: background location is **not** requested (foreground only), so no background-location declaration is needed

Apple App Store:
- [ ] Privacy "nutrition labels" matching the above
- [ ] Location permission texts are set in the app (they say why)
- [ ] Export compliance: answered in the build (standard encryption only)
- [ ] Account deletion inside the app: present in the customer app (privacy screen); **missing in the rider app** (needs a "Delete my account" action before submission)
- [ ] Payment: food and goods delivered physically use Paystack (allowed outside in-app purchase)

## After release
- Watch crash and error reports for the first days; keep the previous version's OTA channel available to roll back an update (`eas update --branch <previous>`).
- Keep the API backward compatible with every app version still installed.
