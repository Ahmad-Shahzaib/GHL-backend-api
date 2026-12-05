/**
 * Plan catalog (M5.1). One place for names, prices, included locations and limits.
 *
 * Internal keys stay as stored on clinics today ('basic' is shown as Starter) so no data migration is needed.
 * Stripe is the source of truth for what is charged: create one recurring Price per plan plus one per-unit
 * "extra location" Price, and put their ids in STRIPE_PRICE_BASIC / _GROWTH / _PRO / _AGENCY / _EXTRA_LOCATION.
 * The amounts below are used for display and MRR; keep them equal to the Stripe prices.
 */
export type PlanKey = 'trial' | 'basic' | 'growth' | 'pro' | 'agency';
export interface PlanLimits { locations: number | null; users: number | null; aiQuestions: number }
export interface Plan {
  key: PlanKey;
  name: string;
  monthlyCents: number;
  includedLocations: number;
  extraLocationCents: number;
  limits: PlanLimits;
  features: string[];
  selfServe: boolean;
}

export const PLANS: Record<PlanKey, Plan> = {
  trial: { key: 'trial', name: 'Free trial', monthlyCents: 0, includedLocations: 2, extraLocationCents: 0, limits: { locations: 2, users: 10, aiQuestions: 25 }, features: ['Everything in Growth for 7 days'], selfServe: false },
  basic: { key: 'basic', name: 'Starter', monthlyCents: 19900, includedLocations: 1, extraLocationCents: 9900, limits: { locations: 3, users: 5, aiQuestions: 50 }, features: ['Scheduling, patients, invoices', 'KPIs and reports', 'Lead forms and pipeline', 'Square / Clover sync'], selfServe: true },
  growth: { key: 'growth', name: 'Growth', monthlyCents: 39900, includedLocations: 2, extraLocationCents: 7900, limits: { locations: 10, users: 15, aiQuestions: 300 }, features: ['Everything in Starter', 'Meta Ads, Lead Ads and Conversions API', 'Automated alert rules', 'Ask AI and weekly insights'], selfServe: true },
  pro: { key: 'pro', name: 'Pro', monthlyCents: 79900, includedLocations: 5, extraLocationCents: 5900, limits: { locations: null, users: null, aiQuestions: 1000 }, features: ['Everything in Growth', 'Unlimited staff and locations', 'Priority support'], selfServe: true },
  agency: { key: 'agency', name: 'Agency', monthlyCents: 149900, includedLocations: 10, extraLocationCents: 4900, limits: { locations: null, users: null, aiQuestions: 2000 }, features: ['Multiple clinics', 'White-label branding and custom domain'], selfServe: false },
};

export const SELF_SERVE_PLANS = (Object.values(PLANS) as Plan[]).filter(p => p.selfServe).map(p => p.key);

export function planFor(key: string | null | undefined): Plan {
  return PLANS[(key || 'trial') as PlanKey] || PLANS.trial;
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
