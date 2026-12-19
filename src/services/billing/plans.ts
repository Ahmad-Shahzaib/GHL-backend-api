/**
 * Plan catalog. Plans are created and edited by super admins (Admin → Plans) and stored in the database; this module
 * holds the in-memory copy that the synchronous helpers below read (limits, prices, trial days).
 *
 * The values here are only the starting plans, written to the database the first time the server runs with no plans
 * (see planService.seedDefaultPlans) and used when no database is connected (unit tests). Stripe Products/Prices are
 * created automatically from each plan, so nothing has to be set up by hand in Stripe.
 */
export type PlanKey = string;
export interface PlanLimits { locations: number | null; users: number | null; aiQuestions: number }
export interface Plan {
  key: PlanKey;
  name: string;
  description: string;
  monthlyCents: number;
  includedLocations: number;
  extraLocationCents: number;
  /** Free-trial length when a clinic signs up on, or subscribes to, this plan. 0 = no trial. */
  trialDays: number;
  limits: PlanLimits;
  features: string[];
  /** Offered on the sign-up and billing pages. */
  selfServe: boolean;
  /** Inactive plans are hidden everywhere but keep working for clinics already on them. */
  active: boolean;
  sortOrder: number;
  /** Stripe price id of the current amount, used to recognise the plan on webhooks. Not sent to browsers. */
  stripePriceId?: string | null;
}

export const DEFAULT_PLANS: Plan[] = [
  { key: 'trial', name: 'Free trial', description: 'Applies to new clinics until they pick a plan.', monthlyCents: 0, includedLocations: 2, extraLocationCents: 0, trialDays: 7, limits: { locations: 2, users: 10, aiQuestions: 25 }, features: ['Everything in Growth during the trial'], selfServe: false, active: true, sortOrder: 0 },
  { key: 'basic', name: 'Starter', description: 'For a single clinic getting started.', monthlyCents: 19900, includedLocations: 1, extraLocationCents: 9900, trialDays: 7, limits: { locations: 3, users: 5, aiQuestions: 50 }, features: ['Scheduling, patients, invoices', 'KPIs and reports', 'Lead forms and pipeline', 'Square / Clover sync'], selfServe: true, active: true, sortOrder: 10 },
  { key: 'growth', name: 'Growth', description: 'Marketing tools for growing clinics.', monthlyCents: 39900, includedLocations: 2, extraLocationCents: 7900, trialDays: 7, limits: { locations: 10, users: 15, aiQuestions: 300 }, features: ['Everything in Starter', 'Meta Ads, Lead Ads and Conversions API', 'Automated alert rules', 'Ask AI and weekly insights'], selfServe: true, active: true, sortOrder: 20 },
  { key: 'pro', name: 'Pro', description: 'Multi-location clinics.', monthlyCents: 79900, includedLocations: 5, extraLocationCents: 5900, trialDays: 7, limits: { locations: null, users: null, aiQuestions: 1000 }, features: ['Everything in Growth', 'Unlimited staff and locations', 'Priority support'], selfServe: true, active: true, sortOrder: 30 },
  { key: 'agency', name: 'Agency', description: 'For agencies managing several clinics.', monthlyCents: 149900, includedLocations: 10, extraLocationCents: 4900, trialDays: 7, limits: { locations: null, users: null, aiQuestions: 2000 }, features: ['Multiple clinics', 'White-label branding and custom domain'], selfServe: false, active: true, sortOrder: 40 },
];

/** Live catalog, keyed by plan key. Mutated in place by setPlans so importers always see the current plans. */
export const PLANS: Record<PlanKey, Plan> = {};

export function setPlans(list: Plan[]): void {
  for (const k of Object.keys(PLANS)) delete PLANS[k];
  for (const p of [...list].sort((a, b) => a.sortOrder - b.sortOrder || a.monthlyCents - b.monthlyCents)) PLANS[p.key] = p;
  // The trial plan always exists: clinics on it must keep working even if it was never stored.
  if (!PLANS.trial) PLANS.trial = { ...DEFAULT_PLANS[0] };
}
setPlans(DEFAULT_PLANS.map(p => ({ ...p, limits: { ...p.limits }, features: [...p.features] })));

/** Plans offered for self-service sign-up and plan changes, cheapest first. */
export function selfServePlans(): Plan[] {
  return Object.values(PLANS).filter(p => p.selfServe && p.active && p.key !== 'trial');
}

export function planFor(key: string | null | undefined): Plan {
  return PLANS[(key || 'trial')] || PLANS.trial;
}

/** What a browser may see about a plan (no Stripe ids). */
export function publicPlan(p: Plan): Omit<Plan, 'stripePriceId'> {
  const { stripePriceId: _omit, ...rest } = p;
  return rest;
}

/** Locations billed on top of the plan. */
export function extraLocations(plan: Plan, locations: number): number {
  return Math.max(0, Math.floor(locations) - plan.includedLocations);
}

/** What a clinic pays per month for its plan and location count (cents). */
export function monthlyPriceCents(plan: Plan, locations: number): number {
  return plan.monthlyCents + extraLocations(plan, locations) * plan.extraLocationCents;
}

export type LimitKey = keyof PlanLimits;
/** null = unlimited. Returns a message when adding one more would go over. */
export function limitProblem(plan: Plan, key: LimitKey, current: number): string | null {
  const limit = plan.limits[key];
  if (limit === null || current < limit) return null;
  const what = key === 'locations' ? 'locations' : key === 'users' ? 'team members' : 'AI questions this month';
  return `Your ${plan.name} plan includes up to ${limit} ${what}. Upgrade your plan to add more.`;
}
