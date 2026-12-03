# Company admin guide (staff consoles)

Sign in at `https://app.<platform>/staff/sign-in` with your organisation name, email and password, then the 6-digit code from your **authenticator app** (Google Authenticator, Microsoft Authenticator or similar). Staff accounts always need one: you set it up at your first sign-in.

Forgot your password? **Forgot your password?** on the sign-in page emails you a link (valid 1 hour). Lost your phone? Ask another administrator to **Reset authenticator** for you in **Staff**.

## Console pages
| Page | What it is for | Who |
|---|---|---|
| **Live** | Orders in progress with the reason they are late, jobs waiting for a rider, riders online. Open an order to **reassign** it to another rider, **cancel** it or **refund** it (every action asks for a reason and is recorded) | Operations |
| **Riders** | Approve, reject or suspend riders; record **cash hand-ins** | Operations, finance |
| **Stores** | Approve or suspend stores; set a store's commission | Operations, finance |
| **Finance** | **Payout batches** for stores and riders: one person creates the batch, **another person approves and sends it** (two-person rule). Trial balance and reconciliation | Finance |
| **Staff** | Invite people by email with a role; resend invitations; reset a lost authenticator; **remove access** when someone leaves | Super admin |
| **Setup** | Branding, cities and delivery zones, pricing, payments (Paystack keys, cash on delivery), dispatch and rider pay, text messages and identity checks (your own Termii / Dojah accounts if you have them; **Send a test text**) | Super admin |

## Roles
- **Operations**: live board, orders, riders, stores.
- **Support**: customer requests.
- **Finance**: payouts, statements, ledger.
- **Marketing**: promotions.
- **Super admin**: everything, including staff and setup. Only a super admin can invite or reset another super admin.

## Good practice
- Two finance people are needed to pay out: plan holidays accordingly.
- Remove access the day someone leaves: **Staff → Remove access** signs them out everywhere and blocks sign-in (it can be restored).
- Every intervention (reassign, cancel, refund, payout) is in the audit log with your name and reason.
