import jwt from 'jsonwebtoken';
import mongoose, { Types } from 'mongoose';
import { config } from '../../config';
import { Errors } from '../../middleware/errorHandler';
import { Agency, AuditEvent, Clinic, Integration, Location, SyncJob, User } from '../../models';
import { tenantContext } from '../../tenancy';
import { monthlyPriceCents, planFor } from '../billing/plans';
import { emailProvider } from '../notifications/mailer';
import { paymentService } from '../paymentService';

/** Super admin (M5.2): platform overview with MRR, impersonation, system health and sync monitor. */

const DAY = 86400000;
/** Statuses that are paying (or about to retry paying). Trials and canceled clinics add no MRR. */
const PAYING = ['active', 'past_due'];

export interface AccountRow {
  id: string; name: string; agency: string | null; plan: string; planName: string; status: string; locations: number; users: number;
  mrrCents: number; billed: boolean; createdAt: Date; trialEndsAt: Date | null; paymentFailedAt: Date | null; lastLogin: Date | null; ownerEmail: string | null;
}

export async function platformOverview(now = new Date()) {
  return tenantContext.bypass(async () => {
    const [clinics, agencies, locationCounts, users] = await Promise.all([
      Clinic.find({ deletedAt: null }).select('name plan subscriptionStatus createdAt trialEndsAt paymentFailedAt agencyId updatedAt stripeSubscriptionId').lean(),
      Agency.find({}).select('name status plan').lean(),
      Location.aggregate([{ $match: { deletedAt: null } }, { $group: { _id: '$clinicId', n: { $sum: 1 } } }]),
      User.aggregate([{ $match: { clinicId: { $ne: null }, isActive: true } }, { $group: { _id: '$clinicId', n: { $sum: 1 }, lastLogin: { $max: '$lastLogin' }, owner: { $min: { $cond: [{ $eq: ['$role', 'owner'] }, '$email', null] } } } }]),
    ]);
    const locBy = new Map(locationCounts.map(l => [String(l._id), l.n as number]));
    const userBy = new Map(users.map(u => [String(u._id), u as { n: number; lastLogin: Date | null; owner: string | null }]));
    const agencyBy = new Map(agencies.map(a => [String(a._id), a.name]));

    const rows: AccountRow[] = clinics.map(c => {
      const plan = planFor(c.plan);
      const locations = locBy.get(String(c._id)) || 1;
      const u = userBy.get(String(c._id));
      return {
        id: String(c._id), name: c.name, agency: c.agencyId ? agencyBy.get(String(c.agencyId)) || null : null, plan: plan.key, planName: plan.name, status: c.subscriptionStatus,
        // Only clinics with a Stripe subscription pay; demo, comped or agency-covered clinics add no MRR.
        locations, users: u?.n || 0, billed: Boolean(c.stripeSubscriptionId), mrrCents: PAYING.includes(c.subscriptionStatus) && c.stripeSubscriptionId ? monthlyPriceCents(plan, locations) : 0,
        createdAt: (c as unknown as { createdAt: Date }).createdAt, trialEndsAt: c.trialEndsAt || null, paymentFailedAt: c.paymentFailedAt || null, lastLogin: u?.lastLogin || null, ownerEmail: u?.owner || null,
      };
    });
    const count = (pred: (r: AccountRow) => boolean) => rows.filter(pred).length;
    const byPlan: Record<string, { clinics: number; mrrCents: number }> = {};
    for (const r of rows) { byPlan[r.planName] ??= { clinics: 0, mrrCents: 0 }; byPlan[r.planName].clinics += 1; byPlan[r.planName].mrrCents += r.mrrCents; }
    const canceled30 = clinics.filter(c => c.subscriptionStatus === 'canceled' && new Date((c as unknown as { updatedAt: Date }).updatedAt).getTime() > now.getTime() - 30 * DAY).length;
    const paying = count(r => PAYING.includes(r.status) && r.billed);
    return {
      totals: {
        clinics: rows.length, agencies: agencies.length, paying, unbilledActive: count(r => PAYING.includes(r.status) && !r.billed), trialing: count(r => r.status === 'trialing'), pastDue: count(r => r.status === 'past_due'),
        paused: count(r => ['paused', 'unpaid'].includes(r.status)), canceled: count(r => r.status === 'canceled'),
        mrrCents: rows.reduce((s, r) => s + r.mrrCents, 0), arrCents: rows.reduce((s, r) => s + r.mrrCents, 0) * 12,
        newLast30: count(r => new Date(r.createdAt).getTime() > now.getTime() - 30 * DAY),
        canceledLast30: canceled30,
        trialsEndingIn7: count(r => r.status === 'trialing' && Boolean(r.trialEndsAt) && new Date(r.trialEndsAt!).getTime() - now.getTime() < 7 * DAY && new Date(r.trialEndsAt!).getTime() > now.getTime()),
      },
      byPlan: Object.entries(byPlan).map(([plan, v]) => ({ plan, ...v })).sort((a, b) => b.mrrCents - a.mrrCents),
      accounts: rows.sort((a, b) => b.mrrCents - a.mrrCents || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    };
  });
}

export const IMPERSONATION_MINUTES = 30;

/** Issue a short-lived token to act as a clinic's owner. Every use is audited in the clinic's own log. */
export async function startImpersonation(admin: { id: string; email: string }, clinicId: string, reason: string, meta: { ip?: string; userAgent?: string }) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw Errors.BadRequest('Give a reason (for the audit log), at least 5 characters');
  if (!Types.ObjectId.isValid(clinicId)) throw Errors.NotFound('Clinic not found');
  return tenantContext.bypass(async () => {
    const clinic = await Clinic.findOne({ _id: clinicId, deletedAt: null }).select('name').lean();
    if (!clinic) throw Errors.NotFound('Clinic not found');
    const owner = await User.findOne({ clinicId: clinic._id, role: 'owner', isActive: true }).sort({ createdAt: 1 }).lean();
    if (!owner) throw Errors.BadRequest('This clinic has no active owner to view as');
    const expiresAt = new Date(Date.now() + IMPERSONATION_MINUTES * 60000);
    const token = jwt.sign({ userId: String(owner._id), clinicId: String(clinic._id), role: owner.role, email: owner.email, impersonatorId: admin.id, purpose: 'impersonation' }, config.JWT_SECRET, { expiresIn: `${IMPERSONATION_MINUTES}m` });
    await AuditEvent.create({ clinicId: clinic._id, actorUserId: new Types.ObjectId(admin.id), action: 'impersonation.start', entityType: 'User', entityId: owner._id, metadata: { actorEmail: admin.email, actorRole: 'superadmin', reason: why, viewingAs: owner.email, expiresAt, ip: meta.ip, userAgent: meta.userAgent || '' } });
    return { token, expiresAt, clinic: { id: String(clinic._id), name: clinic.name }, user: { id: String(owner._id), email: owner.email, fullName: owner.fullName, role: owner.role, permissions: ['*'] } };
  });
}

export async function systemHealth(now = new Date()) {
  const start = Date.now();
  let dbOk = false;
  try { await mongoose.connection.db?.admin().ping(); dbOk = true; } catch { dbOk = false; }
  const dbLatencyMs = Date.now() - start;
  return tenantContext.bypass(async () => {
    const since = new Date(now.getTime() - DAY);
    const [jobStats, failing, recentFailures] = await Promise.all([
      SyncJob.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
      Integration.find({ status: 'error' }).select('clinicId provider lastError lastSyncedAt').limit(50).lean(),
      SyncJob.find({ status: 'failed', createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(25).select('clinicId provider error attempts createdAt finishedAt').lean(),
    ]);
    const clinicIds = [...new Set([...failing, ...recentFailures].map(r => String(r.clinicId)))].map(id => new Types.ObjectId(id));
    const names = new Map((await Clinic.find({ _id: { $in: clinicIds } }).select('name').lean()).map(c => [String(c._id), c.name]));
    const mem = process.memoryUsage();
    return {
      status: dbOk ? (failing.length ? 'degraded' : 'ok') : 'down',
      checkedAt: now.toISOString(),
      api: { uptimeSeconds: Math.round(process.uptime()), node: process.version, env: config.NODE_ENV, memoryMb: { rss: Math.round(mem.rss / 1048576), heapUsed: Math.round(mem.heapUsed / 1048576) } },
      database: { ok: dbOk, latencyMs: dbLatencyMs, state: ['disconnected', 'connected', 'connecting', 'disconnecting'][mongoose.connection.readyState] || 'unknown' },
      services: {
        email: emailProvider(), stripe: paymentService.isConfigured(), ai: Boolean(config.ANTHROPIC_API_KEY), metaWebhook: Boolean(config.META_APP_SECRET && config.META_VERIFY_TOKEN),
      },
      syncJobs24h: Object.fromEntries(jobStats.map(j => [j._id, j.n])),
      failingIntegrations: failing.map(f => ({ clinicId: String(f.clinicId), clinic: names.get(String(f.clinicId)) || 'Unknown', provider: f.provider, lastError: f.lastError, lastSyncedAt: f.lastSyncedAt })),
      recentFailedJobs: recentFailures.map(j => ({ clinic: names.get(String(j.clinicId)) || 'Unknown', provider: j.provider, error: (j as { error?: string }).error || null, attempts: (j as { attempts?: number }).attempts || 0, at: (j as unknown as { createdAt: Date }).createdAt })),
    };
  });
}
