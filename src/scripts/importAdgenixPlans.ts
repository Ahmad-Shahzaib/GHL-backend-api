/**
 * Create or update the three Adgenix packages shown on the marketing site (System, Growth, Partner).
 * Source: https://adgenix-frontend-azure.vercel.app/packages
 *
 *   npx ts-node --transpile-only src/scripts/importAdgenixPlans.ts
 *   RETIRE_OTHERS=yes npx ts-node --transpile-only src/scripts/importAdgenixPlans.ts   also switch off the old Starter/Pro/Agency plans
 *
 * Safe to run again: an existing plan with the same key is updated, others are untouched. Clinics already on a retired plan keep working.
 * If Stripe is configured, matching Stripe prices are created for the monthly amounts.
 * The site gives prices and inclusions only. Limits and trial days below are starting values: change them in Admin, Plans & Trials.
 * One-time setup fees are noted in each description. The billing system does not charge them yet.
 */
import mongoose from 'mongoose';
import { config } from '../config';
import { PlanModel } from '../models/platform';
import { createPlan, loadPlans, updatePlan } from '../services/billing/planService';

const PLANS = [
  {
    key: 'system', name: 'System', monthlyCents: 49700, sortOrder: 10, trialDays: 7,
    description: 'Clinics with steady leads losing them to slow follow-up. $997 one-time setup.',
    limits: { locations: 3, users: 10, aiQuestions: 100 },
    features: ['Booking and lead automation (Clinic OS)', 'Genix Dashboard: core metrics', 'Landing pages: tracking only', 'Strategy: onboarding call only', 'Live in 14 days or your setup fee back'],
  },
  {
    key: 'growth', name: 'Growth', monthlyCents: 199700, sortOrder: 20, trialDays: 7,
    description: 'Clinics that need more new patients and a system to book them. $1,997 one-time setup. Most popular.',
    limits: { locations: 10, users: 25, aiQuestions: 500 },
    features: ['Booking and lead automation (Clinic OS)', 'Genix Dashboard: full', 'Lead generation with Meta ads', 'Landing pages: design and tracking', 'Strategy consultation: 1 call a month', 'Live in 14 days or your setup fee back'],
  },
  {
    key: 'partner', name: 'Partner', monthlyCents: 349700, sortOrder: 30, trialDays: 7,
    description: 'Multi-provider clinics ready to scale fast. $2,997 one-time setup.',
    limits: { locations: null, users: null, aiQuestions: 2000 },
    features: ['Full booking system, including a call center and online closers', 'Genix Dashboard: full', 'Lead generation with Meta ads: up to 3 campaigns', 'Landing pages: 3 pages', 'Strategy: 2 calls a month, plus training', 'Live in 14 days or your setup fee back'],
  },
];

async function run(): Promise<void> {
  await mongoose.connect(config.MONGODB_URI);
  for (const p of PLANS) {
    const body = { ...p, includedLocations: 1, extraLocationCents: 0, selfServe: true, active: true };
    const exists = await PlanModel.exists({ key: p.key });
    const r = exists ? await updatePlan(p.key, body) : await createPlan(body);
    console.log(`${exists ? 'Updated' : 'Created'} ${p.name}: $${(p.monthlyCents / 100).toLocaleString()}/month${r.stripeError ? `  (Stripe not synced: ${r.stripeError})` : ''}`);
  }
  if (String(process.env.RETIRE_OTHERS || '').toLowerCase() === 'yes') {
    for (const key of ['basic', 'pro', 'agency']) {
      const r = await PlanModel.updateOne({ key }, { $set: { active: false, selfServe: false } });
      if (r.matchedCount) console.log(`Switched off old plan "${key}" (clinics on it keep working).`);
    }
    await loadPlans();
  }
  await mongoose.disconnect();
}
run().catch(async e => { console.error(e instanceof Error ? e.message : e); await mongoose.disconnect(); process.exitCode = 1; });
