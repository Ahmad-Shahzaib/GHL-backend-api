#!/usr/bin/env node

/**
 * setup-stripe-products.js
 *
 * Automates the creation of Basic ($20/mo), Pro ($50/mo), and Agency ($100/mo)
 * products and recurring prices in Stripe test mode for Softsuite Technologies / Adgenix Clinic Engine.
 *
 * Tax Behavior: Exclusive (tax added on top of list price)
 * Tax Code: txcd_10103000 (Software as a Service - SaaS business use)
 * Jurisdiction: USA
 *
 * Usage:
 *   STRIPE_SECRET_KEY=sk_test_... node scripts/setup-stripe-products.js
 * or pass key directly:
 *   node scripts/setup-stripe-products.js sk_test_...
 */

const fs = require('fs');
const path = require('path');
const Stripe = require('stripe');

const envPath = path.resolve(__dirname, '../.env');
let envFileContent = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';

// Retrieve API key from CLI argument, env variable, or existing .env
const apiKeyArg = process.argv[2];
let apiKey = apiKeyArg || process.env.STRIPE_SECRET_KEY;

if (!apiKey || apiKey.includes('xxxxxxxx')) {
  // Try reading from .env
  const match = envFileContent.match(/^STRIPE_SECRET_KEY=(sk_(?:test|live)_[a-zA-Z0-9]+)/m);
  if (match) {
    apiKey = match[1];
  }
}

if (!apiKey || apiKey.includes('xxxxxxxx')) {
  console.error('\x1b[31m[ERROR]\x1b[0m Missing Stripe secret key.');
  console.log('\nPlease run with your Stripe test secret key:');
  console.log('  node scripts/setup-stripe-products.js sk_test_...\n');
  process.exit(1);
}

const stripe = new Stripe(apiKey, { apiVersion: '2026-03-25.dahlia' });

const PLANS = [
  {
    key: 'BASIC',
    name: 'Adgenix Clinic Engine - Basic',
    description: 'Single-provider clinic scheduling, patient management, and analytics.',
    unitAmountCents: 2000, // $20.00
    envVar: 'STRIPE_PRICE_BASIC',
  },
  {
    key: 'PRO',
    name: 'Adgenix Clinic Engine - Pro',
    description: 'Multi-provider capacity optimization, prime-hour yield, and revenue alerts.',
    unitAmountCents: 5000, // $50.00
    envVar: 'STRIPE_PRICE_PRO',
  },
  {
    key: 'AGENCY',
    name: 'Adgenix Clinic Engine - Agency',
    description: 'Full multi-clinic management, custom branding, and executive KPI intelligence.',
    unitAmountCents: 10000, // $100.00
    envVar: 'STRIPE_PRICE_AGENCY',
  },
];

async function setup() {
  console.log('\x1b[34m[INFO]\x1b[0m Initializing Stripe products for Softsuite Technologies / Adgenix Clinic Engine...');
  console.log(`Using API key: ${apiKey.slice(0, 12)}...`);

  const createdPriceIds = {};

  for (const plan of PLANS) {
    console.log(`\nProcessing plan: \x1b[33m${plan.name}\x1b[0m ($${(plan.unitAmountCents / 100).toFixed(2)}/mo)...`);

    // 1. Create or find product
    let product;
    const existingProducts = await stripe.products.search({
      query: `name:'${plan.name}' AND active:'true'`,
    }).catch(() => ({ data: [] }));

    if (existingProducts.data && existingProducts.data.length > 0) {
      product = existingProducts.data[0];
      console.log(`  ✓ Found existing product: ${product.id}`);
    } else {
      product = await stripe.products.create({
        name: plan.name,
        description: plan.description,
        tax_code: 'txcd_10103000', // SaaS
        metadata: {
          app: 'adgenix_clinic_engine',
          tier: plan.key.toLowerCase(),
          organization: 'Softsuite Technologies',
          jurisdiction: 'USA',
        },
      });
      console.log(`  ✓ Created new product: ${product.id}`);
    }

    // 2. Create recurring price with exclusive tax
    let price;
    const existingPrices = await stripe.prices.list({
      product: product.id,
      active: true,
      currency: 'usd',
      limit: 10,
    });

    const matchPrice = existingPrices.data.find(
      (p) =>
        p.unit_amount === plan.unitAmountCents &&
        p.recurring &&
        p.recurring.interval === 'month' &&
        p.tax_behavior === 'exclusive'
    );

    if (matchPrice) {
      price = matchPrice;
      console.log(`  ✓ Found existing matching price: ${price.id}`);
    } else {
      price = await stripe.prices.create({
        product: product.id,
        unit_amount: plan.unitAmountCents,
        currency: 'usd',
        tax_behavior: 'exclusive',
        recurring: {
          interval: 'month',
        },
        metadata: {
          tier: plan.key.toLowerCase(),
          tax_behavior: 'exclusive',
        },
      });
      console.log(`  ✓ Created recurring price: ${price.id} ($${(plan.unitAmountCents / 100).toFixed(2)}/mo, exclusive tax)`);
    }

    createdPriceIds[plan.envVar] = price.id;
  }

  console.log('\n\x1b[32m[SUCCESS]\x1b[0m Stripe Products & Prices successfully verified:\n');
  for (const [key, id] of Object.entries(createdPriceIds)) {
    console.log(`  ${key}=${id}`);
  }

  // Update .env file automatically
  if (fs.existsSync(envPath)) {
    let updatedEnv = envFileContent;
    for (const [key, id] of Object.entries(createdPriceIds)) {
      const regex = new RegExp(`^${key}=.*$`, 'm');
      if (regex.test(updatedEnv)) {
        updatedEnv = updatedEnv.replace(regex, `${key}=${id}`);
      } else {
        updatedEnv += `\n${key}=${id}`;
      }
    }
    fs.writeFileSync(envPath, updatedEnv, 'utf8');
    console.log(`\n\x1b[32m[SUCCESS]\x1b[0m Automatically updated ${envPath} with the generated price IDs.`);
  }

  console.log('\n======================================================');
  console.log('Next Steps for Softsuite Stripe Test Mode:');
  console.log('1. In Stripe Dashboard -> Tax -> Settings, set Default Tax Code to "txcd_10103000"');
  console.log('2. In Stripe Dashboard -> Tax -> Registrations, register USA / your states');
  console.log('3. In Stripe Dashboard -> Developers -> Webhooks, register your endpoint:');
  console.log('   http://<your-host>:3001/api/webhooks/stripe (or via stripe listen --forward-to localhost:3001/api/webhooks/stripe)');
  console.log('4. Copy the webhook signing secret to STRIPE_WEBHOOK_SECRET=whsec_...');
  console.log('======================================================\n');
}

setup().catch((err) => {
  console.error('\x1b[31m[ERROR]\x1b[0m Failed to setup Stripe products:', err?.message || err);
  process.exit(1);
});
