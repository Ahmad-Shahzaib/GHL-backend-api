import { Types } from 'mongoose';
import { config } from '../../config';
import { APIError } from '../../middleware/errorHandler';
import { AiUsage, Clinic, Location, User } from '../../models';
import { tenantContext } from '../../tenancy';
import { logger } from '../../utils/logger';
import { notifyLater } from '../notifications/notify';
import { paymentService } from '../paymentService';
import { addOnPriceFor } from './planService';
import { extraLocations, LimitKey, limitProblem, monthlyPriceCents, planFor } from './plans';

/** Billing helpers (M5.1): usage against plan limits, location add-on sync, dunning grace period. */

export interface Usage { locations: number; users: number; aiQuestions: number }

export async function usageFor(clinicId: string, now = new Date()): Promise<Usage> {
  const cid = new Types.ObjectId(clinicId);
  const [locations, users, ai] = await tenantContext.bypass(() => Promise.all([
    Location.countDocuments({ clinicId: cid, deletedAt: null }),
    User.countDocuments({ clinicId: cid, isActive: true, role: { $nin: ['superadmin', 'agency_admin'] } }),
    AiUsage.findOne({ clinicId: cid, month: now.toISOString().slice(0, 7) }).select('questions').lean(),
  ]));
  return { locations, users, aiQuestions: ai?.questions || 0 };
}

/** Throw 402 with an upgrade message when adding one more `key` would exceed the plan. */
export async function assertWithinLimit(clinicId: string, key: LimitKey): Promise<void> {
  const clinic = await tenantContext.bypass(() => Clinic.findById(clinicId).select('plan').lean());
  const usage = await usageFor(clinicId);
  const problem = limitProblem(planFor(clinic?.plan), key, usage[key]);
  if (problem) throw new APIError(problem, 402, 'PLAN_LIMIT', { limit: key });
}

/** Express middleware form, for routes that create a location or a user. */
export const enforceLimit = (key: LimitKey) => async (req: { user?: { clinicId?: string; role?: string }; method: string }, _res: unknown, next: (e?: unknown) => void) => {
  try {
    if (req.method !== 'POST' || !req.user?.clinicId || req.user.role === 'superadmin') return next();
    await assertWithinLimit(req.user.clinicId, key);
    next();
  } catch (error) { next(error); }
};

/** After a location is added or removed, bill the right number of extra locations. Never throws. */
export async function syncLocationBilling(clinicId: string): Promise<void> {
  try {
    const clinic = await tenantContext.bypass(() => Clinic.findById(clinicId).select('plan stripeSubscriptionId').lean());
    if (!clinic?.stripeSubscriptionId || !paymentService.isConfigured()) return;
    const { locations } = await usageFor(clinicId);
    await paymentService.syncExtraLocations(clinic.stripeSubscriptionId, await addOnPriceFor(clinic.plan), extraLocations(planFor(clinic.plan), locations));
  } catch (error) {
    logger.warn('Location billing sync failed', { clinicId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Pure: when does a past-due clinic lose access? null = not in dunning. */
export function graceEndsAt(paymentFailedAt: Date | null | undefined, graceDays = config.BILLING_GRACE_DAYS): Date | null {
  return paymentFailedAt ? new Date(new Date(paymentFailedAt).getTime() + graceDays * 86400000) : null;
}

/** Pure: may this clinic use the product right now? */
export function accessState(clinic: { subscriptionStatus: string; trialEndsAt?: Date | null; paymentFailedAt?: Date | null }, now = new Date()):
  { allowed: true; warning: string | null } | { allowed: false; code: 'SUBSCRIPTION_PAUSED' | 'SUBSCRIPTION_CANCELED'; message: string; status: number } {
  const s = clinic.subscriptionStatus;
  if (s === 'trialing' && clinic.trialEndsAt && now > new Date(clinic.trialEndsAt)) return { allowed: false, code: 'SUBSCRIPTION_PAUSED', status: 402, message: 'Your free trial has ended. Choose a plan to restore access.' };
  if (s === 'past_due') {
    const ends = graceEndsAt(clinic.paymentFailedAt);
    if (ends && now <= ends) return { allowed: true, warning: `We could not take your last payment. Update your card by ${ends.toISOString().slice(0, 10)} to avoid interruption.` };
    return { allowed: false, code: 'SUBSCRIPTION_PAUSED', status: 402, message: 'Account paused: your last payment failed. Update your card to continue.' };
  }
  if (s === 'paused' || s === 'unpaid') return { allowed: false, code: 'SUBSCRIPTION_PAUSED', status: 402, message: 'Account paused due to a payment issue. Update your card to continue.' };
  if (s === 'canceled') return { allowed: false, code: 'SUBSCRIPTION_CANCELED', status: 403, message: 'Your subscription has been canceled. Reactivate a plan to use the dashboard.' };
  return { allowed: true, warning: null };
}

/** A renewal failed: start (or continue) the grace period and tell the owners. */
export async function markPaymentFailed(clinicId: string, now = new Date()): Promise<void> {
  const clinic = await tenantContext.bypass(() => Clinic.findById(clinicId));
  if (!clinic) return;
  const first = !clinic.paymentFailedAt;
  clinic.subscriptionStatus = 'past_due';
  if (first) clinic.paymentFailedAt = now;
  await tenantContext.bypass(() => clinic.save());
  if (first) {
    const ends = graceEndsAt(clinic.paymentFailedAt)!;
    notifyLater({ clinicId, kind: 'billing.payment_failed', severity: 'critical', email: true, permission: 'settings', title: 'Payment failed: update your card', body: `We could not take your subscription payment. Your access continues until ${ends.toISOString().slice(0, 10)}; update your card before then to avoid interruption.`, link: '/billing', actionLabel: 'Update card' });
  }
}

export async function markPaymentRecovered(clinicId: string): Promise<void> {
  await tenantContext.bypass(() => Clinic.updateOne({ _id: clinicId }, { $set: { paymentFailedAt: null, subscriptionStatus: 'active' } }));
}

export function priceSummary(planKey: string, locations: number) {
  const plan = planFor(planKey);
  return { plan: plan.key, name: plan.name, baseCents: plan.monthlyCents, includedLocations: plan.includedLocations, extraLocations: extraLocations(plan, locations), extraLocationCents: plan.extraLocationCents, totalCents: monthlyPriceCents(plan, locations) };
}
