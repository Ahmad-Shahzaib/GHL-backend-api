import { z } from 'zod';
import { Errors } from '../../middleware/errorHandler';
import { Clinic, PlanModel } from '../../models';
import type { IPlan } from '../../models/platform/Plan';
import { tenantContext } from '../../tenancy';
import { logger } from '../../utils/logger';
import { paymentService } from '../paymentService';
import { DEFAULT_PLANS, Plan, PLANS, selfServePlans, setPlans, publicPlan } from './plans';

/** Plans managed by super admins (Admin → Plans). Database is the source of truth; plans.ts keeps an in-memory copy. */

const toPlan = (d: Pick<IPlan, 'key' | 'name' | 'description' | 'monthlyCents' | 'includedLocations' | 'extraLocationCents' | 'trialDays' | 'limits' | 'features' | 'selfServe' | 'active' | 'sortOrder' | 'stripe'>): Plan => ({
  key: d.key, name: d.name, description: d.description || '', monthlyCents: d.monthlyCents, includedLocations: d.includedLocations,
  extraLocationCents: d.extraLocationCents, trialDays: d.trialDays, limits: { locations: d.limits?.locations ?? null, users: d.limits?.users ?? null, aiQuestions: d.limits?.aiQuestions ?? 0 },
  features: [...(d.features || [])], selfServe: d.selfServe, active: d.active, sortOrder: d.sortOrder, stripePriceId: d.stripe?.priceId || null,
});

/** Write the starting plans the first time (no plans stored). Never touches plans an admin already has. */
export async function seedDefaultPlans(): Promise<void> {
  const n = await tenantContext.bypass(() => PlanModel.countDocuments({}));
  if (n > 0) return;
  await tenantContext.bypass(() => PlanModel.insertMany(DEFAULT_PLANS.map(p => ({ ...p, stripe: {} }))));
  logger.info(`Seeded ${DEFAULT_PLANS.length} default plans`);
}

/** Refresh the in-memory catalog from the database. Falls back to what is already loaded when the read fails. */
export async function loadPlans(): Promise<void> {
  try {
    const rows = await tenantContext.bypass(() => PlanModel.find({}).lean());
    if (rows.length) setPlans(rows.map(r => toPlan(r as unknown as IPlan)));
  } catch (error) {
    logger.warn('Could not load plans', { error: error instanceof Error ? error.message : String(error) });
  }
}

const key = z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_-]{1,29}$/, 'Plan key: 2-30 letters, numbers, - or _, starting with a letter');
const limit = z.union([z.null(), z.coerce.number().int().min(0).max(1_000_000)]);
const planInput = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).default(''),
  monthlyCents: z.coerce.number().int().min(0).max(100_000_000),
  includedLocations: z.coerce.number().int().min(1).max(1000).default(1),
  extraLocationCents: z.coerce.number().int().min(0).max(100_000_000).default(0),
  trialDays: z.coerce.number().int().min(0).max(365).default(7),
  limits: z.object({ locations: limit.default(null), users: limit.default(null), aiQuestions: z.coerce.number().int().min(0).max(10_000_000).default(0) }).default({ locations: null, users: null, aiQuestions: 0 }),
  features: z.array(z.string().trim().min(1).max(120)).max(30).default([]),
  selfServe: z.boolean().default(true),
  active: z.boolean().default(true),
  sortOrder: z.coerce.number().int().min(0).max(100000).default(100),
});

export async function listPlansAdmin() {
  const [rows, counts] = await Promise.all([
    tenantContext.bypass(() => PlanModel.find({}).sort({ sortOrder: 1, monthlyCents: 1 }).lean()),
    tenantContext.bypass(() => Clinic.aggregate([{ $match: { deletedAt: null } }, { $group: { _id: '$plan', n: { $sum: 1 } } }])),
  ]);
  const by = new Map(counts.map((c: { _id: string; n: number }) => [c._id, c.n]));
  return rows.map(r => ({
    ...toPlan(r as unknown as IPlan), clinics: by.get(r.key) || 0,
    stripe: { synced: Boolean(r.stripe?.priceId) && r.stripe?.priceCents === r.monthlyCents || r.monthlyCents === 0, priceId: r.stripe?.priceId || null, syncError: r.stripe?.syncError || null },
  }));
}

/** Create the Stripe price(s) for a plan and remember them. Throws when Stripe is not configured or refuses. */
export async function ensureStripePrices(planKey: string): Promise<{ plan: Plan; priceId: string | null; extraPriceId: string | null }> {
  const doc = await tenantContext.bypass(() => PlanModel.findOne({ key: planKey }));
  if (!doc) throw Errors.NotFound('Plan not found');
  if (doc.monthlyCents <= 0) throw Errors.BadRequest('This plan is free: there is nothing to charge.');
  if (!paymentService.isConfigured()) throw Errors.ServiceUnavailable('Stripe is not configured on the server (STRIPE_SECRET_KEY).');
  try {
    const stripe = await paymentService.ensurePlanPrices({ key: doc.key, name: doc.name, description: doc.description, monthlyCents: doc.monthlyCents, extraLocationCents: doc.extraLocationCents, stripe: doc.stripe });
    doc.stripe = { ...stripe, syncError: null };
    await tenantContext.bypass(() => doc.save());
    await loadPlans();
    return { plan: toPlan(doc), priceId: stripe.priceId, extraPriceId: stripe.extraPriceId };
  } catch (error) {
    doc.set('stripe.syncError', error instanceof Error ? error.message : String(error));
    await tenantContext.bypass(() => doc.save());
    throw error;
  }
}

/** Best effort after an admin saves a plan: keep Stripe in step, report (do not fail the save) when it cannot. */
async function trySync(planKey: string): Promise<string | null> {
  const doc = await tenantContext.bypass(() => PlanModel.findOne({ key: planKey }).lean());
  if (!doc || doc.monthlyCents <= 0 || !paymentService.isConfigured()) return null;
  try { await ensureStripePrices(planKey); return null; } catch (error) { return error instanceof Error ? error.message : String(error); }
}

export async function createPlan(input: unknown) {
  const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const k = key.safeParse(body.key);
  if (!k.success) throw Errors.BadRequest(k.error.issues[0].message);
  if (['trial', 'superadmin'].includes(k.data)) throw Errors.BadRequest('That key is reserved');
  const parsed = planInput.safeParse(body);
  if (!parsed.success) throw Errors.BadRequest(parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
  if (await tenantContext.bypass(() => PlanModel.exists({ key: k.data }))) throw Errors.Conflict('A plan with this key already exists');
  await tenantContext.bypass(() => PlanModel.create({ key: k.data, ...parsed.data, stripe: {} }));
  await loadPlans();
  const stripeError = await trySync(k.data);
  return { plan: (await listPlansAdmin()).find(p => p.key === k.data)!, stripeError };
}

export async function updatePlan(planKey: string, input: unknown) {
  const doc = await tenantContext.bypass(() => PlanModel.findOne({ key: planKey }));
  if (!doc) throw Errors.NotFound('Plan not found');
  const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  // Partial update: validate the merged result so every field keeps its rules.
  const merged = { ...toPlan(doc), ...body, limits: { ...toPlan(doc).limits, ...((body.limits as object) || {}) } };
  const parsed = planInput.safeParse(merged);
  if (!parsed.success) throw Errors.BadRequest(parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
  if (planKey === 'trial') Object.assign(parsed.data, { monthlyCents: 0, extraLocationCents: 0, selfServe: false, active: true });
  doc.set(parsed.data);
  await tenantContext.bypass(() => doc.save());
  await loadPlans();
  const stripeError = await trySync(planKey);
  return { plan: (await listPlansAdmin()).find(p => p.key === planKey)!, stripeError };
}

export async function deletePlan(planKey: string): Promise<{ deleted: boolean }> {
  if (planKey === 'trial') throw Errors.BadRequest('The free-trial plan cannot be deleted');
  const doc = await tenantContext.bypass(() => PlanModel.findOne({ key: planKey }));
  if (!doc) throw Errors.NotFound('Plan not found');
  const inUse = await tenantContext.bypass(() => Clinic.countDocuments({ plan: planKey, deletedAt: null }));
  if (inUse > 0) throw Errors.Conflict(`${inUse} clinic(s) are on this plan. Turn it off instead (Active = off) so they keep working and no one new can pick it.`);
  await tenantContext.bypass(() => doc.deleteOne());
  if (doc.stripe?.productId && paymentService.isConfigured()) { /* Stripe products with prices cannot be deleted; left archived-by-inactivity. */ }
  await loadPlans();
  return { deleted: true };
}

/** What the sign-up page lists. */
export function publicPlans() { return selfServePlans().map(publicPlan); }

/** A plan someone may choose right now (sign-up / upgrade). Throws a 400 naming the problem. */
export function assertChoosablePlan(planKey: string): Plan {
  const p = PLANS[planKey];
  if (!p || p.key === 'trial' || !p.active || !p.selfServe) throw Errors.BadRequest('That plan is not available. Choose one of the listed plans.');
  return p;
}

/** Everything checkout needs for a plan: Stripe prices (created if missing) and trial days. */
export async function checkoutPricing(planKey: string) {
  const plan = assertChoosablePlan(planKey);
  const { priceId, extraPriceId } = plan.stripePriceId ? await ensureIfStale(planKey) : await ensureStripePrices(planKey);
  if (!priceId) throw Errors.BadRequest('This plan has no price to charge.');
  return { plan, priceId, extraPriceId, trialDays: plan.trialDays };
}

/** Prices already exist: still verify they match the amounts (an admin may have edited the plan without Stripe configured). */
async function ensureIfStale(planKey: string) {
  const doc = await tenantContext.bypass(() => PlanModel.findOne({ key: planKey }).lean());
  const fresh = doc && doc.stripe?.priceCents === doc.monthlyCents && (doc.extraLocationCents === 0 || doc.stripe?.extraPriceCents === doc.extraLocationCents);
  if (fresh) return { plan: toPlan(doc as unknown as IPlan), priceId: doc.stripe.priceId || null, extraPriceId: doc.stripe.extraPriceId || null };
  return ensureStripePrices(planKey);
}

/** The Stripe add-on price for a plan's extra locations (null when it has no such fee or Stripe is off). Never throws. */
export async function addOnPriceFor(planKey: string): Promise<string | null> {
  try {
    const plan = PLANS[planKey];
    if (!plan || plan.extraLocationCents <= 0 || plan.monthlyCents <= 0 || !paymentService.isConfigured()) return null;
    return (await ensureIfStale(planKey)).extraPriceId;
  } catch (error) {
    logger.warn('Add-on price lookup failed', { planKey, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
