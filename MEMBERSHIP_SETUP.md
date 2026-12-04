# UNBOUND membership backend (₹599 / month)

Cloudflare Pages Functions + D1 database + Razorpay Subscriptions.
No login: members are identified by their mobile number.

## How access works

A member is **active** while any of their subscriptions has `access_until` in the future.
`access_until` is set only from Razorpay's own signed `subscription.charged` webhook (or a
checkout that Razorpay confirms), and can only move forward.

| What happens | Result |
|---|---|
| First charge succeeds | Active until the end of that paid month |
| Renewal succeeds | Access extends another month |
| Renewal fails (`pending`) | Keeps the month already paid for, then inactive |
| All retries fail (`halted`) | Inactive after the paid month |
| Member cancels | Keeps access until the paid month ends |
| First payment never succeeds | Never active (listed as `never_paid`) |

## Endpoints

| Endpoint | Who calls it | Purpose |
|---|---|---|
| `POST /api/subscribe` | website | `{name, email, phone}` → creates the Razorpay subscription |
| `POST /api/verify` | website, after checkout | checks the checkout signature, asks Razorpay if the charge went through |
| `GET /api/status?subscription_id=sub_…` | website | success screen polls until the webhook lands |
| `POST /api/webhook` | Razorpay | the source of truth for renewals, failures, cancellations |
| `GET /api/admin/members?status=active\|inactive\|all&format=csv` | you | member list, filterable, CSV export |
| `GET /api/admin/lookup?phone=98765…` | you / check-in desk | is this person active? plus recent payments |

Admin calls need the header `Authorization: Bearer <ADMIN_TOKEN>`.

## One-time setup

### 1. Razorpay (start in **Test Mode**)
1. Dashboard → Subscriptions → Plans → **Create plan**: Billing every **1 month**, amount **₹599**. Copy the plan id (`plan_…`).
2. Account & Settings → API Keys → generate **Test** keys.
3. Account & Settings → Webhooks → **Add**:
   - URL: `https://<your-site>/api/webhook`
   - Set a secret (you choose it)
   - Tick: `subscription.authenticated`, `activated`, `charged`, `pending`, `halted`, `paused`, `resumed`, `cancelled`, `completed`, and `payment.failed`

### 2. Cloudflare
1. Workers & Pages → **D1** → create a database named `unbound-members`. Run `schema.sql` in its Console tab.
2. Pages project → Settings → **Bindings** → add a D1 binding. Variable name must be exactly `DB`.
3. Pages project → Settings → **Variables and Secrets** → add these as **Secrets**:

| Name | Value |
|---|---|
| `RAZORPAY_KEY_ID` | test key id (`rzp_test_…`) |
| `RAZORPAY_KEY_SECRET` | test key secret |
| `RAZORPAY_PLAN_ID` | the `plan_…` id |
| `RAZORPAY_WEBHOOK_SECRET` | the webhook secret you chose |
| `ADMIN_TOKEN` | a long random string (16+ characters) |

   Optional: `SUBSCRIPTION_TOTAL_COUNT` (default 120 months).
4. Redeploy. Never put these values in the repo.

### 3. Go live
Repeat step 1 and the key/webhook secrets in Razorpay **Live Mode** (needs account activation),
then replace the secrets in Cloudflare with the live values.

## Running the tests

```bash
node --test "test/**/*.test.js"
```

Needs Node 22+ (built-in test runner and in-memory SQLite; no packages to install). This repo git-ignores `package.json`, so there is no `npm test` script; run the command above.
The suite runs the real handlers and the real `schema.sql`, covering signature forgery,
duplicate and out-of-order webhooks, failed and retried payments, cancellation, database
outages and admin access.

## On the website
`index.html` has a **Membership** section (nav link `#membership`) with a "Become a Member" button.
It opens a form (name, mobile, email) → `POST /api/subscribe` → Razorpay Checkout → `POST /api/verify`,
then polls `/api/status` for a few seconds while the webhook confirms. Edit the perk list and wording
directly in the `#membership` section of `index.html`.

## Not built yet
- A member-facing cancel button. For now, cancel from the Razorpay dashboard; the webhook updates the member.
- A grace period after a failed renewal. Today, access ends when the paid month ends.
