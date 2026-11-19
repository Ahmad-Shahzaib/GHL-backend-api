# Stripe Integration Plan — Softsuite Technologies & Adgenix Clinic Engine

This plan covers the complete subscription and invoicing architecture for **Softsuite Technologies** and **Adgenix Clinic Engine**, configured for Stripe Test Mode with a direct path to production.

---

## 1. Selected Architecture & Pricing Specifications

### Subscription Tiers (Monthly SaaS)
- **Basic Tier**: **$20.00 / month** (`2000` cents USD)
  - Single-provider clinic scheduling, patient management, and analytics.
- **Pro Tier**: **$50.00 / month** (`5000` cents USD)
  - Multi-provider capacity optimization, prime-hour yield, and revenue alerts.
- **Agency Tier**: **$100.00 / month** (`10000` cents USD)
  - Multi-clinic management, custom branding, and executive KPI intelligence.

### Tax Configuration
- **Tax Calculation Behavior**: **Exclusive** (`tax_behavior: 'exclusive'`) — tax is calculated and added on top of the list price at checkout.
- **Jurisdiction**: **USA** (Softsuite Technologies registered in USA jurisdictions).
- **Stripe Tax Code**: `txcd_10103000` (Software as a Service - SaaS business use).

### Core Architectural Features
- **Stripe-hosted Checkout**: Flat-rate recurring SaaS billing.
- **7-Day Free Trial**: Payment method collected upfront (`trial_period_days: 7`, `payment_method_collection: 'always'`).
- **Stripe Customer Portal**: Self-service tier upgrades/downgrades, card updates, tax invoices, and cancellation.
- **Revenue Recovery**: Smart Retries and automated customer emails configured in Stripe Dashboard.
- **Stripe Invoicing API**: Milestone and retainer invoicing with the Hosted Invoice Page for 3DS/SCA compliance.
- **Stripe Tax**: Automatic tax calculation with mandatory address and tax-ID collection.
- **Idempotent Webhooks**: Signed payloads with atomic event claiming in MongoDB (`StripeProcessedEvent`).
- **Merchant of Record**: Softsuite Technologies (Stripe Connect is not used).

---

## 2. Implemented Server Behavior

- **Subscription Checkout**: Automatically requests required billing addresses, updates customer record (`address: 'auto'`, `name: 'auto'`), collects Tax ID, and enables Stripe Tax.
- **Invoice Creation**: Validates minor-unit integers (`unitAmountCents`), assigns an `Idempotency-Key` header, finalizes the invoice, and delivers it via Stripe.
- **Tenant Isolation**: Invoices are stored in `ServiceInvoice` collection strictly scoped by `clinicId`.
- **Atomic Webhook Deduplication**: Each incoming webhook event ID is inserted with a unique index. Duplicate deliveries receive immediate `200 OK` without duplicate side effects. If processing fails, the lock is released for Stripe retry.
- **Subscription vs. Standalone Invoices**: Recurring subscription invoices manage SaaS account status (`active` / `paused`); standalone service invoices never accidentally pause or reactivate a clinic subscription.
- **User-Actionable Tax Errors**: If Stripe Tax fails due to missing address info (`requires_location_inputs`), a clean, actionable message is recorded in the invoice record.

---

## 3. Automated Setup Script

We have provided an automated provisioning script in `GHL-backend-api/scripts/setup-stripe-products.js`:

```bash
cd GHL-backend-api
node scripts/setup-stripe-products.js sk_test_YOUR_STRIPE_TEST_KEY
```

This script will:
1. Search or create the **Basic ($20/mo)**, **Pro ($50/mo)**, and **Agency ($100/mo)** products with `txcd_10103000`.
2. Create monthly recurring prices with `tax_behavior: 'exclusive'`.
3. Automatically write the generated `price_...` IDs into `GHL-backend-api/.env`.

---

## 4. Manual Stripe Dashboard & CLI Setup

### Option A: Via Stripe CLI
```bash
# 1. Login to Stripe CLI
stripe login

# 2. Create Products
stripe products create --name "Adgenix Clinic Engine - Basic" --tax-code "txcd_10103000"
stripe products create --name "Adgenix Clinic Engine - Pro" --tax-code "txcd_10103000"
stripe products create --name "Adgenix Clinic Engine - Agency" --tax-code "txcd_10103000"

# 3. Create Recurring Prices (Exclusive Tax, Monthly USD)
stripe prices create --product <PROD_BASIC_ID> --unit-amount 2000 --currency usd --tax-behavior exclusive --recurring interval=month
stripe prices create --product <PROD_PRO_ID> --unit-amount 5000 --currency usd --tax-behavior exclusive --recurring interval=month
stripe prices create --product <PROD_AGENCY_ID> --unit-amount 10000 --currency usd --tax-behavior exclusive --recurring interval=month

# 4. Forward Webhooks to Local Server
stripe listen --forward-to localhost:3001/api/webhooks/stripe
```

### Option B: Via Stripe Dashboard
1. Go to **Product catalog** -> **+ Add product**:
   - **Basic**: Name: `Adgenix Clinic Engine - Basic`, Price: `$20.00` USD/month recurring, Tax code: `Software as a service (SaaS) - business use`, Tax behavior: `Exclusive`.
   - **Pro**: Name: `Adgenix Clinic Engine - Pro`, Price: `$50.00` USD/month recurring, Tax behavior: `Exclusive`.
   - **Agency**: Name: `Adgenix Clinic Engine - Agency`, Price: `$100.00` USD/month recurring, Tax behavior: `Exclusive`.
2. Go to **Tax** -> **Settings**:
   - Set Default tax code to `txcd_10103000` (Software as a Service).
   - Set Default tax behavior to `Exclusive`.
   - In **Registrations**, add Softsuite's US state tax registrations.
3. Go to **Settings** -> **Customer portal**:
   - Enable Customer Portal.
   - Allow customers to switch plans (select Basic, Pro, Agency).
   - Allow customers to update payment methods and view billing history.
4. Go to **Developers** -> **Webhooks**:
   - Add endpoint `https://<YOUR_DOMAIN>/api/webhooks/stripe`
   - Select events:
     - `checkout.session.completed`
     - `customer.subscription.updated`
     - `customer.subscription.deleted`
     - `invoice.finalized`
     - `invoice.sent`
     - `invoice.paid`
     - `invoice.payment_failed`
     - `invoice.finalization_failed`
     - `invoice.voided`
     - `invoice.marked_uncollectible`
     - `credit_note.created`

---

## 5. Verification & Release Gates

- [x] Backend automated test suite passing (26/26 tests passed).
- [x] Multi-tenant isolation verified across tenant records.
- [x] Idempotent webhook processing verified (duplicate event rejection).
- [x] Subscription lifecycle tests passing (active, trialing, paused, canceled).
- [x] Next.js frontend builds cleanly with all 23 routes prerendered.
- [ ] Connect Softsuite Stripe test secret key (`sk_test_...`) and run `node scripts/setup-stripe-products.js`.
- [ ] Complete a live test Checkout with a test card (e.g. `4242 4242 4242 4242`) and confirm 7-day trial conversion.
