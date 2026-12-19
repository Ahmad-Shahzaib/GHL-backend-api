import { Types } from 'mongoose';
import { Errors } from '../../middleware/errorHandler';
import { Appointment, AuditEvent, Clinic, Patient, Subscription, User } from '../../models';
import { tenantContext } from '../../tenancy';
import { listMeta, ListOptions } from '../../utils/listQuery';
import { planFor, PLANS } from '../billing/plans';
import { authService } from '../authService';

/** Super-admin management: edit a clinic's plan/trial/status, edit users, read activity, platform reports. All changes are audited. */

const DAY = 86400000;
export const SUBSCRIPTION_STATUSES = ['trialing', 'active', 'paused', 'canceled', 'unpaid', 'past_due'] as const;
export const EDITABLE_ROLES = ['owner', 'agency_admin', 'manager', 'front_desk', 'provider', 'viewer', 'staff'] as const;
type Actor = { id: string; email: string };

async function audit(clinicId: Types.ObjectId | null | undefined, actor: Actor, action: string, entityType: string, entityId: unknown, metadata: Record<string, unknown>, ip?: string) {
  if (!clinicId) return;
  await tenantContext.bypass(() => AuditEvent.create({
    clinicId, actorUserId: Types.ObjectId.isValid(actor.id) ? new Types.ObjectId(actor.id) : null, action, entityType,
    entityId: entityId && Types.ObjectId.isValid(String(entityId)) ? new Types.ObjectId(String(entityId)) : null,
    metadata: { actorEmail: actor.email, actorRole: 'superadmin', ip: ip || '', ...metadata },
  }));
}

export interface SubscriptionEdit { plan?: unknown; status?: unknown; trialEndsAt?: unknown; extendTrialDays?: unknown; note?: unknown }

/** Enable, change or comp a clinic's plan; extend or set its trial; pause or cancel it. */
export async function updateClinicSubscription(actor: Actor, clinicId: string, input: SubscriptionEdit, ip?: string) {
  if (!Types.ObjectId.isValid(clinicId)) throw Errors.NotFound('Clinic not found');
  const clinic = await tenantContext.bypass(() => Clinic.findById(clinicId));
  if (!clinic) throw Errors.NotFound('Clinic not found');
  const before = { plan: clinic.plan, status: clinic.subscriptionStatus, trialEndsAt: clinic.trialEndsAt };
  const now = new Date();

  if (input.plan !== undefined) {
    const key = String(input.plan);
    if (!PLANS[key]) throw Errors.BadRequest(`Unknown plan "${key}". Create it under Plans & Trials first.`);
    clinic.plan = key;
  }
  if (input.status !== undefined) {
    const status = String(input.status);
    if (!(SUBSCRIPTION_STATUSES as readonly string[]).includes(status)) throw Errors.BadRequest(`Invalid status. Use one of: ${SUBSCRIPTION_STATUSES.join(', ')}`);
    clinic.subscriptionStatus = status as typeof clinic.subscriptionStatus;
    // Leaving a failed-payment state clears the grace clock, so the clinic is not paused again at once.
    if (status === 'active' || status === 'trialing') clinic.paymentFailedAt = null;
  }
  if (input.trialEndsAt !== undefined && input.trialEndsAt !== null && input.trialEndsAt !== '') {
    const d = new Date(String(input.trialEndsAt));
    if (Number.isNaN(d.getTime())) throw Errors.BadRequest('Trial end must be a valid date');
    clinic.trialEndsAt = d;
  }
  if (input.extendTrialDays !== undefined && input.extendTrialDays !== null && input.extendTrialDays !== '') {
    const days = Number(input.extendTrialDays);
    if (!Number.isInteger(days) || days < 1 || days > 365) throw Errors.BadRequest('Extend the trial by 1 to 365 days');
    const from = clinic.trialEndsAt && new Date(clinic.trialEndsAt) > now ? new Date(clinic.trialEndsAt) : now;
    clinic.trialEndsAt = new Date(from.getTime() + days * DAY);
    // Extending a trial on a paused or ended account puts it back on trial.
    if (input.status === undefined && ['paused', 'unpaid', 'canceled', 'past_due'].includes(clinic.subscriptionStatus)) { clinic.subscriptionStatus = 'trialing'; clinic.paymentFailedAt = null; }
  }
  // A clinic put on trial without an end date gets the plan's trial length.
  if (clinic.subscriptionStatus === 'trialing' && !clinic.trialEndsAt) clinic.trialEndsAt = new Date(now.getTime() + planFor(clinic.plan).trialDays * DAY);

  await tenantContext.bypass(() => clinic.save());
  await tenantContext.bypass(() => Subscription.findOneAndUpdate({ clinicId: clinic._id }, { plan: clinic.plan, status: clinic.subscriptionStatus, trialEndsAt: clinic.trialEndsAt, latestEventCreatedAt: now }));
  const after = { plan: clinic.plan, status: clinic.subscriptionStatus, trialEndsAt: clinic.trialEndsAt };
  await audit(clinic._id, actor, 'admin.subscription_updated', 'Clinic', clinic._id, { before, after, note: String(input.note || '').slice(0, 500) }, ip);
  return {
    id: String(clinic._id), ...after,
    warning: clinic.stripeSubscriptionId
      ? 'This clinic has a Stripe subscription. Stripe still bills it at its own price, and a later Stripe event (renewal, failed payment) can change the status again. Use this for access, trials and support; change the price in Stripe or the customer portal.'
      : null,
  };
}

export interface UserEdit { fullName?: unknown; phone?: unknown; role?: unknown; isActive?: unknown }

export async function updateUserAsAdmin(actor: Actor, userId: string, input: UserEdit, ip?: string) {
  if (!Types.ObjectId.isValid(userId)) throw Errors.NotFound('User not found');
  const user = await tenantContext.bypass(() => User.findById(userId));
  if (!user) throw Errors.NotFound('User not found');
  const isSelf = String(user._id) === actor.id;
  if (user.role === 'superadmin' && !isSelf) throw Errors.Forbidden('Another platform admin cannot be edited here');
  const before = { fullName: user.fullName, phone: user.phone, role: user.role, isActive: user.isActive };

  if (input.fullName !== undefined) {
    const name = String(input.fullName).trim();
    if (!name || name.length > 120) throw Errors.BadRequest('Name must be 1 to 120 characters');
    user.fullName = name;
  }
  if (input.phone !== undefined) user.phone = String(input.phone).trim().slice(0, 40);
  if (input.role !== undefined) {
    const role = String(input.role);
    if (isSelf) throw Errors.BadRequest('You cannot change your own role');
    if (!(EDITABLE_ROLES as readonly string[]).includes(role)) throw Errors.BadRequest(`Invalid role. Use one of: ${EDITABLE_ROLES.join(', ')}`);
    user.role = role as typeof user.role;
  }
  if (input.isActive !== undefined) {
    if (isSelf && !input.isActive) throw Errors.BadRequest('You cannot deactivate your own account');
    user.isActive = Boolean(input.isActive);
  }
  await tenantContext.bypass(() => user.save());
  const after = { fullName: user.fullName, phone: user.phone, role: user.role, isActive: user.isActive };
  await audit(user.clinicId, actor, 'admin.user_updated', 'User', user._id, { target: user.email, before, after }, ip);
  return { id: String(user._id), email: user.email, ...after };
}

/** Email the user a password-reset link (same flow as "Forgot password"). */
export async function sendUserPasswordReset(actor: Actor, userId: string, ip?: string) {
  if (!Types.ObjectId.isValid(userId)) throw Errors.NotFound('User not found');
  const user = await tenantContext.bypass(() => User.findById(userId).select('email clinicId role isActive'));
  if (!user) throw Errors.NotFound('User not found');
  if (!user.isActive) throw Errors.BadRequest('This account is inactive. Activate it first.');
  await authService.forgotPassword(user.email);
  await audit(user.clinicId, actor, 'admin.password_reset_sent', 'User', user._id, { target: user.email }, ip);
  return { sent: true, email: user.email };
}

const actorName = (u?: { fullName?: string; email?: string }) => u?.fullName || u?.email || null;

/** Audit trail for one clinic, newest first, with who did it. */
export async function clinicActivity(clinicId: string, o: ListOptions, q?: string) {
  if (!Types.ObjectId.isValid(clinicId)) throw Errors.NotFound('Clinic not found');
  const filter: Record<string, unknown> = { clinicId: new Types.ObjectId(clinicId) };
  if (q) filter.action = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  return events(filter, o);
}

/** Recent activity across the platform, optionally narrowed to one kind of action. */
export async function platformActivity(o: ListOptions, q?: string) {
  const filter: Record<string, unknown> = {};
  if (q) filter.action = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  return events(filter, o);
}

async function events(filter: Record<string, unknown>, o: ListOptions) {
  const [total, rows] = await Promise.all([
    tenantContext.bypass(() => AuditEvent.countDocuments(filter)),
    tenantContext.bypass(() => AuditEvent.find(filter).sort({ createdAt: -1, _id: -1 }).skip(o.skip).limit(o.limit).lean()),
  ]);
  const userIds = [...new Set(rows.map(r => r.actorUserId).filter(Boolean).map(String))];
  const clinicIds = [...new Set(rows.map(r => r.clinicId).filter(Boolean).map(String))];
  const [users, clinics] = await Promise.all([
    userIds.length ? tenantContext.bypass(() => User.find({ _id: { $in: userIds } }).select('fullName email').lean()) : [],
    clinicIds.length ? tenantContext.bypass(() => Clinic.find({ _id: { $in: clinicIds } }).select('name').lean()) : [],
  ]);
  const uBy = new Map(users.map(u => [String(u._id), u]));
  const cBy = new Map(clinics.map(c => [String(c._id), c.name]));
  return {
    data: rows.map(r => {
      const meta = (r.metadata || {}) as Record<string, unknown>;
      return {
        id: String(r._id), at: (r as unknown as { createdAt: Date }).createdAt, action: r.action, entityType: r.entityType, entityId: r.entityId ? String(r.entityId) : null,
        actor: actorName(r.actorUserId ? uBy.get(String(r.actorUserId)) : undefined) || (typeof meta.actorEmail === 'string' ? meta.actorEmail : null),
        clinic: cBy.get(String(r.clinicId)) || null, clinicId: String(r.clinicId), summary: summarise(r.action, meta),
      };
    }),
    meta: listMeta(total, o),
  };
}

/** One readable line for the common admin actions; others fall back to the raw action name. */
function summarise(action: string, m: Record<string, unknown>): string {
  const pick = (k: string) => { const v = m[k]; return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}; };
  if (action === 'admin.subscription_updated') { const b = pick('before'); const a = pick('after'); const parts: string[] = []; if (b.plan !== a.plan) parts.push(`plan ${b.plan} → ${a.plan}`); if (b.status !== a.status) parts.push(`status ${b.status} → ${a.status}`); if (String(b.trialEndsAt) !== String(a.trialEndsAt)) parts.push(`trial ends ${a.trialEndsAt ? new Date(String(a.trialEndsAt)).toISOString().slice(0, 10) : 'never'}`); return `${parts.join(', ') || 'No change'}${m.note ? ` — ${String(m.note)}` : ''}`; }
  if (action === 'admin.user_updated') return `Edited ${String(m.target || 'a user')}`;
  if (action === 'admin.password_reset_sent') return `Sent a password reset to ${String(m.target || 'a user')}`;
  if (action === 'impersonation.start') return `Viewed as ${String(m.viewingAs || 'the owner')}${m.reason ? ` — ${String(m.reason)}` : ''}`;
  return '';
}

/** Platform reports for the admin: growth, conversion, engagement, at-risk and usage. */
export async function adminReports(now = new Date(), weeks = 12) {
  return tenantContext.bypass(async () => {
    const since = new Date(now.getTime() - weeks * 7 * DAY);
    const d = (days: number) => new Date(now.getTime() - days * DAY);
    const [clinics, users, apptByClinic, patientsByClinic] = await Promise.all([
      Clinic.find({ deletedAt: null }).select('name plan subscriptionStatus createdAt trialEndsAt stripeSubscriptionId').lean(),
      User.find({ clinicId: { $ne: null } }).select('clinicId role isActive lastLogin email').lean(),
      Appointment.aggregate([{ $match: { start: { $gte: d(30) } } }, { $group: { _id: '$clinicId', n: { $sum: 1 } } }]),
      Patient.aggregate([{ $group: { _id: '$clinicId', n: { $sum: 1 } } }]),
    ]);
    const created = (c: unknown) => new Date((c as { createdAt: Date }).createdAt);
    const billed = (c: { subscriptionStatus: string; stripeSubscriptionId?: string | null }) => ['active', 'past_due'].includes(c.subscriptionStatus) && Boolean(c.stripeSubscriptionId);

    // Signups per week (oldest first), with how many of that week's signups are paying now.
    const weekly: { weekStart: string; signups: number; paying: number }[] = [];
    for (let i = weeks - 1; i >= 0; i -= 1) {
      const from = new Date(now.getTime() - (i + 1) * 7 * DAY); const to = new Date(now.getTime() - i * 7 * DAY);
      const inWeek = clinics.filter(c => created(c) >= from && created(c) < to);
      weekly.push({ weekStart: from.toISOString().slice(0, 10), signups: inWeek.length, paying: inWeek.filter(billed).length });
    }

    // Trial conversion: of clinics whose trial has ended, how many pay.
    const trialEnded = clinics.filter(c => c.trialEndsAt && new Date(c.trialEndsAt) < now && c.plan !== undefined);
    const converted = trialEnded.filter(billed).length;

    // Engagement from last logins.
    const lastByClinic = new Map<string, Date>();
    for (const u of users) if (u.lastLogin) { const k = String(u.clinicId); const cur = lastByClinic.get(k); if (!cur || u.lastLogin > cur) lastByClinic.set(k, u.lastLogin); }
    const activeClinics = (days: number) => clinics.filter(c => (lastByClinic.get(String(c._id)) || new Date(0)) > d(days)).length;
    const activeUsers = (days: number) => users.filter(u => u.isActive && u.lastLogin && u.lastLogin > d(days)).length;

    // Paying or trialing clinics nobody has opened for 14 days: the ones to call.
    const owners = new Map<string, string>(); for (const u of users) if (u.role === 'owner' && u.isActive && !owners.has(String(u.clinicId))) owners.set(String(u.clinicId), u.email);
    const atRisk = clinics
      .filter(c => ['active', 'trialing', 'past_due'].includes(c.subscriptionStatus) && (lastByClinic.get(String(c._id)) || new Date(0)) < d(14))
      .map(c => ({ id: String(c._id), name: c.name, plan: planFor(c.plan).name, status: c.subscriptionStatus, lastLogin: lastByClinic.get(String(c._id)) || null, owner: owners.get(String(c._id)) || null }))
      .sort((a, b) => (a.lastLogin ? a.lastLogin.getTime() : 0) - (b.lastLogin ? b.lastLogin.getTime() : 0)).slice(0, 25);

    const endingTrials = clinics
      .filter(c => c.subscriptionStatus === 'trialing' && c.trialEndsAt && new Date(c.trialEndsAt) > now && new Date(c.trialEndsAt).getTime() - now.getTime() < 14 * DAY)
      .map(c => ({ id: String(c._id), name: c.name, plan: planFor(c.plan).name, trialEndsAt: c.trialEndsAt, owner: owners.get(String(c._id)) || null }))
      .sort((a, b) => new Date(a.trialEndsAt!).getTime() - new Date(b.trialEndsAt!).getTime());

    const names = new Map(clinics.map(c => [String(c._id), c.name]));
    const leaders = (rows: { _id: unknown; n: number }[]) => rows.filter(r => names.has(String(r._id))).sort((a, b) => b.n - a.n).slice(0, 10).map(r => ({ id: String(r._id), name: names.get(String(r._id))!, count: r.n }));

    const statusCounts: Record<string, number> = {};
    for (const c of clinics) statusCounts[c.subscriptionStatus] = (statusCounts[c.subscriptionStatus] || 0) + 1;

    return {
      generatedAt: now, weeks, weekly,
      funnel: { signupsInPeriod: clinics.filter(c => created(c) >= since).length, trialEnded: trialEnded.length, converted, conversionRate: trialEnded.length ? Math.round((converted / trialEnded.length) * 1000) / 10 : null },
      engagement: { activeClinics7: activeClinics(7), activeClinics30: activeClinics(30), totalClinics: clinics.length, activeUsers1: activeUsers(1), activeUsers7: activeUsers(7), activeUsers30: activeUsers(30), totalUsers: users.filter(u => u.isActive).length },
      statusCounts, atRisk, endingTrials,
      usage: { appointments30: apptByClinic.reduce((s, r) => s + r.n, 0), patients: patientsByClinic.reduce((s, r) => s + r.n, 0), topByAppointments: leaders(apptByClinic), topByPatients: leaders(patientsByClinic) },
    };
  });
}
