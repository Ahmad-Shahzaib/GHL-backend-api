import { Types } from 'mongoose';
import { Appointment, Invoice, Patient, Payment, Treatment } from '../../models';
import { Errors } from '../../middleware/errorHandler';
import { findDuplicateGroups } from '../dedupeService';

/**
 * Data quality (M3.3): rule checks that find records the KPIs cannot use properly, a fix queue for each,
 * and a 0–100 health score. Every query runs in the caller's tenant context.
 */
export type Severity = 'critical' | 'warning' | 'info';
/** What the UI can offer to fix a record in place. */
export type FixAction = 'set_lead_source' | 'set_status' | 'open_patient' | 'open_invoice' | 'open_duplicates' | 'set_treatment';

export interface CheckDefinition { key: string; label: string; description: string; severity: Severity; weight: number; fix: FixAction }

export const CHECKS: CheckDefinition[] = [
  { key: 'attended_without_payment', label: 'Attended visits with no payment or invoice', description: 'Treatments delivered in the last 90 days with nothing charged. Revenue may be missing from reports, or was never collected.', severity: 'critical', weight: 5, fix: 'open_patient' },
  { key: 'stale_appointments', label: 'Past appointments never closed out', description: 'Appointments more than a day in the past that are still "booked" or "confirmed". Mark them showed, completed, no-show or cancelled so show rate and utilization are right.', severity: 'warning', weight: 3, fix: 'set_status' },
  { key: 'missing_lead_source', label: 'Patients without a lead source', description: 'Without a source, marketing reports cannot credit the channel that brought the patient in.', severity: 'warning', weight: 3, fix: 'set_lead_source' },
  { key: 'duplicate_patients', label: 'Possible duplicate patients', description: 'Records that share an email, phone, or name and date of birth. Duplicates inflate new-patient counts and split visit history.', severity: 'warning', weight: 2, fix: 'open_duplicates' },
  { key: 'unmapped_treatment', label: 'Appointments with an unknown treatment', description: 'The treatment on these appointments no longer exists (often from an import or sync). Treatment and equipment reports skip them.', severity: 'warning', weight: 2, fix: 'set_treatment' },
  { key: 'invoice_missing_provider', label: 'Invoice lines without a provider', description: 'Open or paid invoices with line items that name no provider, so provider revenue and commission are understated.', severity: 'info', weight: 1, fix: 'open_invoice' },
  { key: 'unmatched_payments', label: 'Payments not matched to a patient record', description: 'Payments imported from a payment system that could not be linked to a known patient with confidence.', severity: 'info', weight: 1, fix: 'open_patient' },
  { key: 'missing_contact', label: 'Patients with no email or phone', description: 'These patients cannot be reached for reminders, rebooking or reviews.', severity: 'info', weight: 1, fix: 'open_patient' },
];

const DAY = 86400000;
const ATTENDED = ['showed', 'completed'];

interface CheckQuery {
  /** Records the check applies to (the denominator of the score). */
  population: () => Promise<number>;
  /** Records that fail the check. */
  count: () => Promise<number>;
  /** Up to `limit` failing records for the fix queue. */
  list: (limit: number) => Promise<QueueItem[]>;
}

export interface QueueItem { id: string; title: string; detail: string; date: string | null; patientId?: string | null; invoiceId?: string | null; status?: string | null }

const name = (p?: { firstName?: string; lastName?: string } | null) => (p ? `${p.firstName || ''} ${p.lastName || ''}`.trim() || 'Unnamed patient' : 'Unknown patient');
const fmtDate = (d?: Date | null) => (d ? new Date(d).toISOString() : null);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Filter = Record<string, any>;

function queries(clinicId: string, now = new Date()): Record<string, CheckQuery> {
  const id = new Types.ObjectId(clinicId);
  const livePatients: Filter = { clinicId: id, deletedAt: null, mergedIntoId: null };
  const noSource: Filter = { ...livePatients, $and: [{ $or: [{ leadSource: null }, { leadSource: '' }] }, { $or: [{ 'utm.source': null }, { 'utm.source': '' }, { 'utm.source': { $exists: false } }] }, { $or: [{ source: null }, { source: '' }] }] };
  const noContact: Filter = { ...livePatients, $and: [{ $or: [{ email: null }, { email: '' }] }, { $or: [{ phone: null }, { phone: '' }] }] };
  const since90 = new Date(now.getTime() - 90 * DAY);
  const staleBefore = new Date(now.getTime() - DAY);
  const stale: Filter = { clinicId: id, deletedAt: null, status: { $in: ['booked', 'confirmed'] }, startsAt: { $lt: staleBefore } };
  const recentAttended: Filter = { clinicId: id, deletedAt: null, status: { $in: ATTENDED }, startsAt: { $gte: since90, $lte: now } };

  const unpaidPipeline = [
    { $match: recentAttended },
    { $lookup: { from: Payment.collection.name, let: { a: '$_id' }, pipeline: [{ $match: { $expr: { $eq: ['$appointmentId', '$$a'] } } }, { $limit: 1 }], as: 'pay' } },
    { $lookup: { from: Invoice.collection.name, let: { a: '$_id' }, pipeline: [{ $match: { $expr: { $eq: ['$appointmentId', '$$a'] }, status: { $ne: 'void' } } }, { $limit: 1 }], as: 'inv' } },
    { $match: { pay: { $size: 0 }, inv: { $size: 0 } } },
  ];
  const unmappedPipeline = [
    { $match: { clinicId: id, deletedAt: null, status: { $ne: 'rescheduled' } } },
    { $lookup: { from: Treatment.collection.name, localField: 'treatmentId', foreignField: '_id', as: 't' } },
    { $match: { t: { $size: 0 } } },
  ];
  const invoiceNoProvider: Filter = { clinicId: id, status: { $in: ['open', 'partially_paid', 'paid'] }, lineItems: { $elemMatch: { providerId: null } } };

  const patientsById = async (ids: unknown[]) => new Map((await Patient.find({ _id: { $in: ids } } as Filter).select('firstName lastName').lean()).map(p => [String((p as { _id: unknown })._id), p as { firstName?: string; lastName?: string }]));
  const countOf = async (pipeline: object[]) => (await Appointment.aggregate([...pipeline, { $count: 'n' }] as never[]))[0]?.n || 0;

  return {
    attended_without_payment: {
      population: () => Appointment.countDocuments(recentAttended),
      count: () => countOf(unpaidPipeline),
      list: async limit => {
        const rows = await Appointment.aggregate([...unpaidPipeline, { $sort: { startsAt: -1 } }, { $limit: limit }] as never[]);
        const pts = await patientsById(rows.map(r => r.patientId));
        return rows.map(r => ({ id: String(r._id), title: name(pts.get(String(r.patientId))), detail: `Visit with no payment or invoice${r.priceCents ? ` · list price $${(r.priceCents / 100).toFixed(2)}` : ''}`, date: fmtDate(r.startsAt), patientId: String(r.patientId), status: r.status }));
      },
    },
    stale_appointments: {
      population: () => Appointment.countDocuments({ clinicId: id, deletedAt: null, startsAt: { $lt: staleBefore }, status: { $ne: 'rescheduled' } } as Filter),
      count: () => Appointment.countDocuments(stale),
      list: async limit => {
        const rows = await Appointment.find(stale).sort({ startsAt: -1 }).limit(limit).lean();
        const pts = await patientsById(rows.map(r => r.patientId));
        return rows.map(r => ({ id: String(r._id), title: name(pts.get(String(r.patientId))), detail: `Still "${r.status}"`, date: fmtDate(r.startsAt), patientId: String(r.patientId), status: r.status }));
      },
    },
    missing_lead_source: {
      population: () => Patient.countDocuments(livePatients),
      count: () => Patient.countDocuments(noSource),
      list: async limit => (await Patient.find(noSource).sort({ createdAt: -1 }).limit(limit).select('firstName lastName email phone createdAt').lean())
        .map(p => ({ id: String(p._id), title: name(p), detail: p.email || p.phone || 'No contact details', date: fmtDate(p.createdAt), patientId: String(p._id) })),
    },
    duplicate_patients: {
      population: () => Patient.countDocuments(livePatients),
      count: async () => (await findDuplicateGroups(clinicId)).reduce((s, g) => s + g.patients.length - 1, 0),
      list: async limit => (await findDuplicateGroups(clinicId)).slice(0, limit).map((g, i) => ({ id: g.id || `group-${i}`, title: g.patients.map(p => `${p.firstName} ${p.lastName}`.trim()).join(' · '), detail: `${g.patients.length} records, ${g.confidence} confidence (${g.reasons.join(', ')})`, date: null, patientId: g.patients[0]?.id || null })),
    },
    unmapped_treatment: {
      population: () => Appointment.countDocuments({ clinicId: id, deletedAt: null, status: { $ne: 'rescheduled' } } as Filter),
      count: () => countOf(unmappedPipeline),
      list: async limit => {
        const rows = await Appointment.aggregate([...unmappedPipeline, { $sort: { startsAt: -1 } }, { $limit: limit }] as never[]);
        const pts = await patientsById(rows.map(r => r.patientId));
        return rows.map(r => ({ id: String(r._id), title: name(pts.get(String(r.patientId))), detail: 'Treatment not found', date: fmtDate(r.startsAt), patientId: String(r.patientId), status: r.status }));
      },
    },
    invoice_missing_provider: {
      population: () => Invoice.countDocuments({ clinicId: id, status: { $in: ['open', 'partially_paid', 'paid'] } } as Filter),
      count: () => Invoice.countDocuments(invoiceNoProvider),
      list: async limit => {
        const rows = await Invoice.find(invoiceNoProvider).sort({ createdAt: -1 }).limit(limit).lean();
        const pts = await patientsById(rows.map(r => r.patientId));
        return rows.map(r => ({ id: String(r._id), title: `Invoice ${(r as { number?: string }).number || String(r._id).slice(-6)} · ${name(pts.get(String(r.patientId)))}`, detail: `${r.lineItems.filter(l => !l.providerId).length} line(s) without a provider`, date: fmtDate((r as { createdAt?: Date }).createdAt), patientId: String(r.patientId), invoiceId: String(r._id), status: r.status }));
      },
    },
    unmatched_payments: {
      population: () => Payment.countDocuments({ clinicId: id }),
      count: () => Payment.countDocuments({ clinicId: id, unmatched: true }),
      list: async limit => {
        const rows = await Payment.find({ clinicId: id, unmatched: true }).sort({ paidAt: -1 }).limit(limit).lean();
        const pts = await patientsById(rows.map(r => r.patientId));
        return rows.map(r => ({ id: String(r._id), title: name(pts.get(String(r.patientId))), detail: `$${(r.amountCents / 100).toFixed(2)} via ${r.processor}, linked to a placeholder patient`, date: fmtDate(r.paidAt), patientId: String(r.patientId) }));
      },
    },
    missing_contact: {
      population: () => Patient.countDocuments(livePatients),
      count: () => Patient.countDocuments(noContact),
      list: async limit => (await Patient.find(noContact).sort({ createdAt: -1 }).limit(limit).select('firstName lastName createdAt').lean())
        .map(p => ({ id: String(p._id), title: name(p), detail: 'No email or phone', date: fmtDate(p.createdAt), patientId: String(p._id) })),
    },
  };
}

export interface CheckResult extends CheckDefinition { count: number; population: number; passRate: number | null }
export interface DataHealth { score: number; grade: 'good' | 'fair' | 'poor'; checks: CheckResult[]; checkedAt: string }

/** Pure: weighted share of clean records. Checks with no records in scope do not count. */
export function healthScore(checks: Pick<CheckResult, 'count' | 'population' | 'weight'>[]): number {
  let weight = 0, failing = 0;
  for (const c of checks) {
    if (c.population <= 0) continue;
    weight += c.weight;
    failing += c.weight * Math.min(1, c.count / c.population);
  }
  return weight ? Math.round(100 * (1 - failing / weight)) : 100;
}

export async function getDataHealth(clinicId: string): Promise<DataHealth> {
  const q = queries(clinicId);
  const checks = await Promise.all(CHECKS.map(async def => {
    const [count, population] = await Promise.all([q[def.key].count(), q[def.key].population()]);
    return { ...def, count, population, passRate: population ? Math.round((1 - Math.min(1, count / population)) * 1000) / 10 : null };
  }));
  const score = healthScore(checks);
  return { score, grade: score >= 90 ? 'good' : score >= 70 ? 'fair' : 'poor', checks, checkedAt: new Date().toISOString() };
}

export async function getCheckQueue(clinicId: string, key: string, limit = 50): Promise<{ check: CheckDefinition; items: QueueItem[] }> {
  const check = CHECKS.find(c => c.key === key);
  if (!check) throw Errors.NotFound('Unknown data check');
  return { check, items: await queries(clinicId)[key].list(Math.min(200, Math.max(1, limit))) };
}
