import { Types } from 'mongoose';
import { Alert, Appointment, Clinic, Invoice, Opportunity, Patient, PatientActivity, Payment } from '../../models';
import { tenantContext } from '../../tenancy';
import { logger } from '../../utils/logger';
import { notify } from '../notifications/notify';

/**
 * Automated rules (M4.3). Each rule finds records that break it; the runner keeps one open alert per record
 * (the violations log), resolves alerts whose condition has cleared, and notifies the right person once.
 */
export type RuleSeverity = 'critical' | 'warning' | 'info';
export interface RuleDefinition { key: string; label: string; description: string; severity: RuleSeverity; threshold: number; thresholdUnit: 'minutes' | 'hours'; thresholdLabel: string; min: number; max: number; email: boolean }

export const RULES: RuleDefinition[] = [
  { key: 'lead_not_contacted', label: 'Lead not contacted in time', description: 'A new lead has had no call, text or email yet.', severity: 'critical', threshold: 15, thresholdUnit: 'minutes', thresholdLabel: 'Alert after (minutes)', min: 5, max: 1440, email: true },
  { key: 'no_show_no_followup', label: 'No-show not followed up', description: 'A patient missed an appointment and nobody has contacted them or rebooked them.', severity: 'warning', threshold: 24, thresholdUnit: 'hours', thresholdLabel: 'Alert after (hours)', min: 1, max: 168, email: false },
  { key: 'showed_without_invoice', label: 'Visit without invoice or payment', description: 'A patient attended but nothing was charged or invoiced.', severity: 'warning', threshold: 24, thresholdUnit: 'hours', thresholdLabel: 'Alert after (hours)', min: 1, max: 168, email: false },
];
export const RULE_BY_KEY = new Map(RULES.map(r => [r.key, r]));

export interface RuleSetting { enabled: boolean; threshold: number }
export function ruleSettings(stored: Record<string, { enabled?: boolean; threshold?: number }> | undefined | null): Record<string, RuleSetting> {
  return Object.fromEntries(RULES.map(r => {
    const s = stored?.[r.key] || {};
    const t = Number(s.threshold);
    return [r.key, { enabled: s.enabled !== false, threshold: Number.isFinite(t) ? Math.min(r.max, Math.max(r.min, Math.round(t))) : r.threshold }];
  }));
}

export interface Violation { dedupeKey: string; title: string; description: string; assigneeUserId: Types.ObjectId | null; link: string; entityType: string; entityId: string; revenueImpact: number }

const LOOKBACK_DAYS = 14;
const DAY = 86400000;
const LIVE = ['booked', 'confirmed', 'showed', 'completed'];
const name = (p?: { firstName?: string; lastName?: string } | null) => (p ? `${p.firstName || ''} ${p.lastName || ''}`.replace(/ -$/, '').trim() || 'A patient' : 'A patient');

async function patientsById(ids: unknown[]) {
  return new Map((await Patient.find({ _id: { $in: ids } } as Record<string, unknown>).select('firstName lastName').lean()).map(p => [String(p._id), p as { firstName?: string; lastName?: string }]));
}

const finders: Record<string, (clinicId: Types.ObjectId, threshold: number, now: Date) => Promise<Violation[]>> = {
  async lead_not_contacted(cid, minutes, now) {
    const opps = await Opportunity.find({ clinicId: cid, status: 'open', firstContactAt: null, openedAt: { $lte: new Date(now.getTime() - minutes * 60000), $gte: new Date(now.getTime() - 7 * DAY) } }).select('patientId title openedAt assignedUserId').limit(500).lean();
    const pts = await patientsById(opps.map(o => o.patientId));
    return opps.map(o => {
      const waited = Math.round((now.getTime() - new Date(o.openedAt).getTime()) / 60000);
      return {
        dedupeKey: `lead_not_contacted:${o._id}`, title: `${name(pts.get(String(o.patientId)))} has not been contacted`,
        description: `Lead came in ${waited >= 120 ? `${Math.round(waited / 60)} hours` : `${waited} minutes`} ago with no call, text or email logged. Leads contacted within 5 minutes convert far more often.`,
        assigneeUserId: o.assignedUserId || null, link: `/dashboard/leads?lead=${o._id}`, entityType: 'Opportunity', entityId: String(o._id), revenueImpact: 0,
      };
    });
  },

  async no_show_no_followup(cid, hours, now) {
    const noShows = await Appointment.find({ clinicId: cid, deletedAt: null, status: 'no_show', startsAt: { $lte: new Date(now.getTime() - hours * 3600000), $gte: new Date(now.getTime() - LOOKBACK_DAYS * DAY) } }).select('patientId startsAt priceCents').limit(500).lean();
    if (!noShows.length) return [];
    const patientIds = [...new Set(noShows.map(a => String(a.patientId)))].map(id => new Types.ObjectId(id));
    const [later, contacts] = await Promise.all([
      Appointment.find({ clinicId: cid, deletedAt: null, patientId: { $in: patientIds }, status: { $in: LIVE } } as Record<string, unknown>).select('patientId startsAt createdAt').lean() as Promise<Array<{ patientId: Types.ObjectId; startsAt: Date; createdAt?: Date }>>,
      PatientActivity.find({ clinicId: cid, patientId: { $in: patientIds }, direction: 'outbound' }).select('patientId occurredAt').lean(),
    ]);
    const pts = await patientsById(patientIds);
    return noShows.filter(a => {
      const t = new Date(a.startsAt).getTime();
      const rebooked = later.some(l => String(l.patientId) === String(a.patientId) && (new Date(l.startsAt).getTime() > t || new Date((l as { createdAt?: Date }).createdAt || 0).getTime() > t));
      const contacted = contacts.some(c => String(c.patientId) === String(a.patientId) && new Date(c.occurredAt).getTime() > t);
      return !rebooked && !contacted;
    }).map(a => ({
      dedupeKey: `no_show_no_followup:${a._id}`, title: `${name(pts.get(String(a.patientId)))} missed an appointment`,
      description: `No-show on ${new Date(a.startsAt).toISOString().slice(0, 10)}. Nobody has contacted or rebooked them yet.`,
      assigneeUserId: null, link: `/dashboard/patients/${a.patientId}`, entityType: 'Appointment', entityId: String(a._id), revenueImpact: Math.round((a.priceCents || 0) / 100),
    }));
  },

  async showed_without_invoice(cid, hours, now) {
    const rows = await Appointment.aggregate([
      { $match: { clinicId: cid, deletedAt: null, status: { $in: ['showed', 'completed'] }, startsAt: { $lte: new Date(now.getTime() - hours * 3600000), $gte: new Date(now.getTime() - LOOKBACK_DAYS * DAY) } } },
      { $lookup: { from: Payment.collection.name, let: { a: '$_id' }, pipeline: [{ $match: { $expr: { $eq: ['$appointmentId', '$$a'] } } }, { $limit: 1 }], as: 'pay' } },
      { $lookup: { from: Invoice.collection.name, let: { a: '$_id' }, pipeline: [{ $match: { $expr: { $eq: ['$appointmentId', '$$a'] }, status: { $ne: 'void' } } }, { $limit: 1 }], as: 'inv' } },
      { $match: { pay: { $size: 0 }, inv: { $size: 0 } } },
      { $limit: 500 },
    ] as never[]);
    const pts = await patientsById(rows.map((r: { patientId: unknown }) => r.patientId));
    return rows.map((r: { _id: Types.ObjectId; patientId: Types.ObjectId; startsAt: Date; priceCents?: number }) => ({
      dedupeKey: `showed_without_invoice:${r._id}`, title: `Nothing charged for ${name(pts.get(String(r.patientId)))}'s visit`,
      description: `Visit on ${new Date(r.startsAt).toISOString().slice(0, 10)}${r.priceCents ? ` (list price $${(r.priceCents / 100).toFixed(2)})` : ''} has no invoice or payment.`,
      assigneeUserId: null, link: `/dashboard/patients/${r.patientId}`, entityType: 'Appointment', entityId: String(r._id), revenueImpact: Math.round((r.priceCents || 0) / 100),
    }));
  },
};

export interface RunSummary { clinicId: string; created: number; resolved: number; open: number }

/** Evaluate every enabled rule for one clinic. Call inside that clinic's tenant context. */
export async function runRulesForClinic(clinicId: string, now = new Date(), opts: { notify?: boolean } = {}): Promise<RunSummary> {
  const cid = new Types.ObjectId(clinicId);
  const clinic = await tenantContext.bypass(() => Clinic.findById(cid).select('alertRules').lean());
  const settings = ruleSettings(clinic?.alertRules);
  let created = 0, resolved = 0, open = 0;

  for (const rule of RULES) {
    const setting = settings[rule.key];
    const current = setting.enabled ? await finders[rule.key](cid, setting.threshold, now) : [];
    const keys = new Set(current.map(v => v.dedupeKey));

    // Condition cleared (or rule turned off): resolve automatically.
    const stale = await Alert.updateMany({ clinicId: cid, rule_key: rule.key, is_resolved: false, dedupe_key: { $nin: [...keys] } }, { $set: { is_resolved: true, resolved_at: now, resolved_by: 'auto' } });
    resolved += stale.modifiedCount;

    const existing = new Set((await Alert.find({ clinicId: cid, rule_key: rule.key, is_resolved: false }).select('dedupe_key').lean()).map(a => a.dedupe_key));
    const fresh = current.filter(v => !existing.has(v.dedupeKey));
    for (const v of fresh) {
      try {
        await Alert.create({
          clinicId: cid, locationId: clinicId, alert_type: rule.key, rule_key: rule.key, dedupe_key: v.dedupeKey, severity: rule.severity, title: v.title, description: v.description,
          affected_resource: v.entityType, recommended_action: rule.description, revenue_impact: v.revenueImpact, triggered_by: 'rule', assignee_user_id: v.assigneeUserId,
          entity_type: v.entityType, entity_id: v.entityId, link: v.link, metadata: { entityId: v.entityId },
        });
        created += 1;
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error; // another run created it first
      }
    }
    open += current.length;

    if (opts.notify !== false && fresh.length) {
      // A single alert gets its own notification; two or more from the same rule arrive as one summary, so the bell stays readable.
      if (fresh.length === 1) {
        for (const v of fresh) {
          await notify({ clinicId, kind: `alert.${rule.key}`, severity: rule.severity, title: v.title, body: v.description, link: v.link, email: rule.email, actionLabel: 'Open', ...(v.assigneeUserId ? { userIds: [v.assigneeUserId] } : { permission: 'alerts' }) });
        }
      } else {
        await notify({ clinicId, kind: `alert.${rule.key}`, severity: rule.severity, title: `${fresh.length} new alerts: ${rule.label}`, body: rule.description, link: '/dashboard/alerts', email: rule.email, actionLabel: 'Review alerts', permission: 'alerts' });
      }
    }
  }
  return { clinicId, created, resolved, open };
}

/** Run every clinic. Used by the scheduler. */
export async function runAllRules(now = new Date()): Promise<RunSummary[]> {
  const clinics = await tenantContext.bypass(() => Clinic.find({ deletedAt: null, subscriptionStatus: { $nin: ['canceled', 'unpaid'] } }).select('_id').lean());
  const out: RunSummary[] = [];
  for (const c of clinics) {
    const clinicId = String(c._id);
    try {
      out.push(await tenantContext.run({ clinicId, userId: 'system', role: 'system' }, () => runRulesForClinic(clinicId, now)));
    } catch (error) {
      logger.warn('Alert rules failed for clinic', { clinicId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return out;
}

let timer: NodeJS.Timeout | null = null;
let running = false;
export const alertRulesScheduler = {
  start(intervalMs = 5 * 60000): void {
    if (timer) return;
    timer = setInterval(() => {
      if (running) return;
      running = true;
      runAllRules().catch(e => logger.warn('Alert rules run failed', { error: e instanceof Error ? e.message : String(e) })).finally(() => { running = false; });
    }, intervalMs);
    timer.unref?.();
  },
  stop(): void { if (timer) clearInterval(timer); timer = null; },
};
