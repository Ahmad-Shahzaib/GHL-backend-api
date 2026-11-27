import { AnyBulkWriteOperation, Types } from 'mongoose';
import { Appointment, Clinic, Patient } from '../models';
import { LifecycleStage } from '../models/people/Patient';
import { tenantContext } from '../tenancy';
import { logger } from '../utils/logger';

export const DEFAULT_LAPSED_AFTER_DAYS = 180;
/** Statuses that mean "the patient actually came". */
export const ATTENDED_STATUSES = ['showed', 'completed'];
/** Statuses that no longer hold a slot or count towards a consult being on the books. */
export const INACTIVE_STATUSES = ['cancelled', 'no_show', 'rescheduled'];

export interface LifecycleInput {
  attendedTreatments: number;
  hasConsult: boolean;
  lastVisitAt: Date | null;
  lapsedAfterDays: number;
  now?: Date;
}

/**
 * Lead → Consult → Patient → Repeat → Lapsed.
 *  lead     no consult and no treatment visit yet
 *  consult  a consult is booked or was attended, no treatment visit yet
 *  patient  exactly one attended treatment
 *  repeat   two or more attended treatments
 *  lapsed   has had treatment, but no attended visit for `lapsedAfterDays`
 */
export function computeStage(input: LifecycleInput): LifecycleStage {
  const now = input.now ?? new Date();
  if (input.attendedTreatments >= 1 && input.lastVisitAt) {
    const cutoff = now.getTime() - input.lapsedAfterDays * 86_400_000;
    if (input.lastVisitAt.getTime() < cutoff) return 'lapsed';
  }
  if (input.attendedTreatments >= 2) return 'repeat';
  if (input.attendedTreatments === 1) return 'patient';
  return input.hasConsult ? 'consult' : 'lead';
}

export async function lapsedAfterDays(clinicId: string | Types.ObjectId): Promise<number> {
  const clinic = await Clinic.findById(clinicId).select('lapsedAfterDays').lean();
  const days = Number((clinic as any)?.lapsedAfterDays);
  return Number.isFinite(days) && days > 0 ? days : DEFAULT_LAPSED_AFTER_DAYS;
}

/**
 * Recompute lifecycle fields for one clinic (all patients, or just `patientIds`). Only writes patients whose
 * values changed. Safe to call from any context: it names the clinic explicitly and bypasses tenant scope.
 */
export function recomputeLifecycle(clinicId: string, patientIds?: Array<string | Types.ObjectId>): Promise<{ checked: number; updated: number }> {
  return tenantContext.bypass(async () => {
    const cid = new Types.ObjectId(clinicId);
    const days = await lapsedAfterDays(cid);
    const now = new Date();
    const scope = patientIds ? { patientId: { $in: patientIds.map(id => new Types.ObjectId(String(id))) } } : {};

    const rows: Array<{ _id: Types.ObjectId; attendedTreatments: number; attended: number; hasConsult: number; first: Date | null; last: Date | null }> = await Appointment.aggregate([
      { $match: { clinicId: cid, deletedAt: null, ...scope } },
      { $group: {
        _id: '$patientId',
        attendedTreatments: { $sum: { $cond: [{ $and: [{ $in: ['$status', ATTENDED_STATUSES] }, { $ne: ['$type', 'consult'] }] }, 1, 0] } },
        attended: { $sum: { $cond: [{ $in: ['$status', ATTENDED_STATUSES] }, 1, 0] } },
        hasConsult: { $max: { $cond: [{ $and: [{ $eq: ['$type', 'consult'] }, { $not: [{ $in: ['$status', INACTIVE_STATUSES] }] }] }, 1, 0] } },
        first: { $min: { $cond: [{ $in: ['$status', ATTENDED_STATUSES] }, '$startsAt', null] } },
        last: { $max: { $cond: [{ $in: ['$status', ATTENDED_STATUSES] }, '$startsAt', null] } },
      } },
    ]);
    const byPatient = new Map(rows.map(r => [String(r._id), r]));

    const patients = await Patient.find({ clinicId: cid, deletedAt: null, ...(patientIds ? { _id: { $in: patientIds } } : {}) })
      .select('lifecycleStage visitCount firstVisitAt lastVisitAt').lean();

    const ops: AnyBulkWriteOperation<any>[] = [];
    for (const p of patients) {
      const r = byPatient.get(String(p._id));
      const next = {
        lifecycleStage: computeStage({ attendedTreatments: r?.attendedTreatments || 0, hasConsult: Boolean(r?.hasConsult), lastVisitAt: r?.last ?? null, lapsedAfterDays: days, now }),
        visitCount: r?.attended || 0,
        firstVisitAt: r?.first ?? null,
        lastVisitAt: r?.last ?? null,
      };
      const same = p.lifecycleStage === next.lifecycleStage && (p.visitCount || 0) === next.visitCount
        && (p.firstVisitAt?.getTime() ?? null) === (next.firstVisitAt?.getTime() ?? null)
        && (p.lastVisitAt?.getTime() ?? null) === (next.lastVisitAt?.getTime() ?? null);
      if (!same) ops.push({ updateOne: { filter: { _id: p._id, clinicId: cid }, update: { $set: { ...next, lifecycleUpdatedAt: now } } } });
    }
    for (let i = 0; i < ops.length; i += 500) await Patient.bulkWrite(ops.slice(i, i + 500), { ordered: false });
    return { checked: patients.length, updated: ops.length };
  });
}

/** Fire-and-forget refresh for one patient after an appointment changes; never throws. */
export function refreshPatientLifecycle(clinicId: unknown, patientId: unknown): void {
  if (!clinicId || !patientId) return;
  recomputeLifecycle(String(clinicId), [String(patientId)]).catch(error => logger.warn('Lifecycle refresh failed', { error: error instanceof Error ? error.message : String(error) }));
}

/** Daily safety net: also moves patients to "lapsed" as time passes, which no appointment event would trigger. */
class LifecycleScheduler {
  private timer: NodeJS.Timeout | null = null;
  start(everyHours = 24): void {
    if (this.timer) return;
    const run = async () => {
      const clinics = await tenantContext.bypass(() => Clinic.find({ deletedAt: null }).select('_id').lean());
      for (const clinic of clinics) {
        try { const r = await recomputeLifecycle(String(clinic._id)); if (r.updated) logger.info(`Lifecycle: ${r.updated}/${r.checked} patients updated for clinic ${clinic._id}`); }
        catch (error) { logger.error('Lifecycle job failed', { clinicId: String(clinic._id), error: error instanceof Error ? error.message : String(error) }); }
      }
    };
    setTimeout(() => void run(), 60_000).unref(); // shortly after boot
    this.timer = setInterval(() => void run(), everyHours * 3_600_000);
    this.timer.unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
export const lifecycleScheduler = new LifecycleScheduler();
