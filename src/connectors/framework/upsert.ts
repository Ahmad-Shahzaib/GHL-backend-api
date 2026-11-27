import { Types } from 'mongoose';
import { Patient, Payment } from '../../models';
import { Treatment } from '../../models/Treatment';
import { normalizeEmail, normalizePhone } from '../../services/dedupeService';
import { assertCents, fromCents } from '../../utils/money';
import { assignRphTier, calcRph } from '../../routes/treatments.routes';

/**
 * Shared, idempotent write helpers for connectors. Every helper is keyed by (source, external id) so re-running a sync,
 * or a webhook arriving twice, never creates duplicates. Call inside a tenant context.
 */

export interface PatientFields { firstName: string; lastName: string; email?: string | null; phone?: string | null; dob?: Date | null; consentMarketing?: boolean; leadSource?: string | null }

/** Find the patient for an external customer, link an existing patient with the same email/phone, or create one. */
export async function upsertPatient(clinicId: string, source: string, externalId: string, f: PatientFields): Promise<{ id: Types.ObjectId; created: boolean }> {
  const cid = new Types.ObjectId(clinicId);
  const byRef = await Patient.findOne({ clinicId: cid, externalRefs: { $elemMatch: { source, externalId } } }).select('_id').lean();
  if (byRef) return { id: byRef._id, created: false };

  const email = normalizeEmail(f.email), phoneKey = normalizePhone(f.phone);
  let match = null;
  if (email) match = await Patient.findOne({ clinicId: cid, deletedAt: null, email }).select('_id').lean();
  if (!match && phoneKey) match = await Patient.findOne({ clinicId: cid, deletedAt: null, phoneKey }).select('_id').lean();
  if (match) {
    await Patient.updateOne({ _id: match._id }, { $addToSet: { externalRefs: { source, externalId } } });
    return { id: match._id, created: false };
  }
  const created = await Patient.create({
    clinicId: cid, firstName: f.firstName || 'Unknown', lastName: f.lastName || 'Patient', email, phone: f.phone || null, phoneKey, dob: f.dob ?? null,
    status: 'active', source, leadSource: f.leadSource ?? null, externalRefs: [{ source, externalId }],
    consent: { marketing: Boolean(f.consentMarketing), sms: false, email: false, updatedAt: f.consentMarketing ? new Date() : null },
  });
  return { id: created._id, created: true };
}

/** Payments need a patient. Money that arrives without a known customer is parked on one placeholder patient and flagged `unmatched`. */
export async function walkInPatientId(clinicId: string): Promise<Types.ObjectId> {
  const cid = new Types.ObjectId(clinicId);
  const existing = await Patient.findOne({ clinicId: cid, externalRefs: { $elemMatch: { source: 'system', externalId: 'walk-in' } } }).select('_id').lean();
  if (existing) return existing._id;
  const created = await Patient.create({ clinicId: cid, firstName: 'Walk-in', lastName: '(unmatched payments)', status: 'inactive', source: 'system', tags: ['system'], externalRefs: [{ source: 'system', externalId: 'walk-in' }] });
  return created._id;
}

export interface PaymentFields {
  patientId: Types.ObjectId; amountCents: number; currency: string; paidAt: Date; method: 'card' | 'cash' | 'bank_transfer' | 'financing' | 'other';
  status: 'pending' | 'succeeded' | 'failed'; kind?: 'payment' | 'refund'; refundOfPaymentId?: Types.ObjectId | null; unmatched?: boolean; reason?: string | null;
}

/** Insert once; on later syncs only the status can change (e.g. a pending payment completes). Returns true when newly created. */
export async function upsertPayment(clinicId: string, processor: 'square' | 'clover', externalId: string, f: PaymentFields): Promise<boolean> {
  assertCents(f.amountCents, 'payment amount');
  const kind = f.kind || 'payment';
  if (kind === 'refund' && f.amountCents > 0) throw new Error('Refund amounts must be negative');
  const cid = new Types.ObjectId(clinicId);
  const result = await Payment.updateOne(
    { clinicId: cid, processor, processorPaymentId: externalId },
    {
      $set: { status: f.status },
      $setOnInsert: {
        clinicId: cid, patientId: f.patientId, appointmentId: null, treatmentId: null, amountCents: f.amountCents, currency: f.currency.toUpperCase(), paidAt: f.paidAt,
        method: f.method, processor, processorPaymentId: externalId, kind, refundOfPaymentId: f.refundOfPaymentId ?? null, unmatched: Boolean(f.unmatched), reason: f.reason ?? null,
      },
    },
    { upsert: true },
  );
  return result.upsertedCount === 1;
}

export interface TreatmentFields { name: string; priceCents: number; durationMinutes: number; category?: string }

/** Catalogue items become treatments keyed `source:externalId`. Local edits to category/duration are kept; name and price follow the source. */
export async function upsertTreatment(clinicId: string, source: string, externalId: string, f: TreatmentFields): Promise<boolean> {
  assertCents(f.priceCents, 'price');
  const cid = new Types.ObjectId(clinicId);
  const price = fromCents(f.priceCents);
  const duration = Math.max(1, Math.round(f.durationMinutes));
  const rph = calcRph(price, duration, 10, 0);
  const result = await Treatment.updateOne(
    { clinicId: cid, externalId: `${source}:${externalId}` },
    {
      $set: { name: f.name, price, priceCents: f.priceCents },
      $setOnInsert: { clinicId: cid, externalId: `${source}:${externalId}`, locationId: clinicId, category: f.category || 'mid_ticket', duration_minutes: duration, durationMinutes: duration, buffer_minutes: 10, setup_minutes: 0, revenue_per_hour: rph, rph_tier: assignRphTier(rph), isActive: true },
    },
    { upsert: true },
  );
  return result.upsertedCount === 1;
}
