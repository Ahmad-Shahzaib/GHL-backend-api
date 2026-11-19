import { Readable } from 'node:stream';
import { Model, Types } from 'mongoose';
import { Appointment, Patient, Payment, Provider } from '../../models';
import { Treatment } from '../../models/Treatment';
import { ImportType, templates } from './definitions';
import { parseCsv } from './parser';

export interface ImportFailure { row: number; reason: string }
export interface ImportSummary { type: ImportType; rowsProcessed: number; imported: number; skipped: number; failures: ImportFailure[] }
type CsvRow = { rowNumber: number; data: Record<string, string> };
const BATCH_SIZE = 500;

function required(row: Record<string, string>, fields: string[]): void { for (const field of fields) if (!row[field]) throw new Error(`${field} is required`); }
function enumValue(value: string, allowed: string[], field: string): string { if (!allowed.includes(value)) throw new Error(`${field} must be one of: ${allowed.join(', ')}`); return value; }
function cents(value: string, field: string): number { const amount = Number(value); if (!Number.isFinite(amount) || amount < 0) throw new Error(`${field} must be a non-negative number`); return Math.round(amount * 100); }
function utc(value: string, field: string): Date { const date = new Date(value); if (!value || Number.isNaN(date.getTime())) throw new Error(`${field} must be a valid ISO-8601 date`); return date; }
function externalRef(externalId: string): { source: string; externalId: string }[] { return [{ source: 'csv', externalId }]; }

async function ref(model: Model<any>, clinicId: Types.ObjectId, externalId: string): Promise<Types.ObjectId> {
  const document = await model.findOne({ clinicId, externalRefs: { $elemMatch: { source: 'csv', externalId } } }).select('_id').lean();
  if (!document) throw new Error(`Referenced external ID not found: ${externalId}`);
  return document._id;
}

async function importRow(type: ImportType, clinicId: Types.ObjectId, row: Record<string, string>): Promise<boolean> {
  if (row.__csv_error) throw new Error(row.__csv_error);
  required(row, templates[type].filter(column => !['email','phone','source','qualifications','category','appointment_external_id','treatment_external_id'].includes(column)));
  if (type === 'patients') {
    enumValue(row.status, ['lead','active','inactive'], 'status');
    const result = await Patient.updateOne({ clinicId, externalRefs: { $elemMatch: { source: 'csv', externalId: row.external_id } } }, { $setOnInsert: { clinicId, externalRefs: externalRef(row.external_id), firstName: row.first_name, lastName: row.last_name, email: row.email || null, phone: row.phone || null, status: row.status, source: row.source || 'csv' } }, { upsert: true });
    return result.upsertedCount === 1;
  }
  if (type === 'providers') {
    enumValue(row.status, ['active','inactive'], 'status');
    const result = await Provider.updateOne({ clinicId, externalRefs: { $elemMatch: { source: 'csv', externalId: row.external_id } } }, { $setOnInsert: { clinicId, externalRefs: externalRef(row.external_id), displayName: row.display_name, email: row.email || null, phone: row.phone || null, status: row.status, qualifications: row.qualifications ? row.qualifications.split('|').map(value => value.trim()).filter(Boolean) : [] } }, { upsert: true });
    return result.upsertedCount === 1;
  }
  if (type === 'treatments') {
    enumValue(row.status, ['active','inactive'], 'status'); const priceCents = cents(row.price, 'price'); const durationMinutes = Number(row.duration_minutes);
    if (!Number.isInteger(durationMinutes) || durationMinutes < 1) throw new Error('duration_minutes must be a positive integer');
    const result = await Treatment.updateOne({ clinicId, externalId: row.external_id }, { $setOnInsert: { clinicId, externalId: row.external_id, locationId: clinicId.toString(), name: row.name, category: row.category || 'uncategorized', priceCents, durationMinutes, price: priceCents / 100, duration_minutes: durationMinutes, isActive: row.status === 'active' } }, { upsert: true });
    return result.upsertedCount === 1;
  }
  if (type === 'appointments') {
    enumValue(row.status, ['booked','confirmed','completed','cancelled','no_show'], 'status');
    const [patientId, providerId] = await Promise.all([ref(Patient, clinicId, row.patient_external_id), ref(Provider, clinicId, row.provider_external_id)]);
    const treatment = await Treatment.findOne({ clinicId, externalId: row.treatment_external_id }).select('_id').lean(); if (!treatment) throw new Error(`Referenced treatment not found: ${row.treatment_external_id}`);
    const startsAt = utc(row.start_at, 'start_at'); const endsAt = utc(row.end_at, 'end_at'); if (endsAt <= startsAt) throw new Error('end_at must be after start_at');
    const filter = row.external_id ? { clinicId, externalRefs: { $elemMatch: { source: 'csv', externalId: row.external_id } } } : { clinicId, patientId, treatmentId: treatment._id, startsAt };
    const result = await Appointment.updateOne(filter, { $setOnInsert: { clinicId, externalRefs: externalRef(row.external_id), patientId, providerId, treatmentId: treatment._id, startsAt, endsAt, status: row.status, priceCents: cents(row.price, 'price') } }, { upsert: true });
    return result.upsertedCount === 1;
  }
  enumValue(row.method, ['card','cash','bank_transfer','financing','other'], 'method'); enumValue(row.status, ['pending','succeeded','failed','refunded','partially_refunded'], 'status');
  const patientId = await ref(Patient, clinicId, row.patient_external_id); const appointmentId = row.appointment_external_id ? await ref(Appointment, clinicId, row.appointment_external_id) : null;
  const treatment = row.treatment_external_id ? await Treatment.findOne({ clinicId, externalId: row.treatment_external_id }).select('_id').lean() : null;
  const result = await Payment.updateOne({ clinicId, processor: 'other', processorPaymentId: row.external_id }, { $setOnInsert: { clinicId, patientId, appointmentId, treatmentId: treatment?._id || null, amountCents: cents(row.amount, 'amount'), paidAt: utc(row.paid_at, 'paid_at'), method: row.method, status: row.status, currency: row.currency.toUpperCase(), processor: 'other', processorPaymentId: row.external_id } }, { upsert: true });
  return result.upsertedCount === 1;
}

export async function importCsv(type: ImportType, clinicId: string, stream: Readable): Promise<ImportSummary> {
  const summary: ImportSummary = { type, rowsProcessed: 0, imported: 0, skipped: 0, failures: [] }; let batch: CsvRow[] = [];
  const flush = async (): Promise<void> => {
    const currentBatch = batch;
    batch = [];
    const tenantId = new Types.ObjectId(clinicId);
    const results = await Promise.all(currentBatch.map(async item => {
      try {
        return { item, inserted: await importRow(type, tenantId, item.data) };
      } catch (error) {
        return { item, error: error instanceof Error ? error.message : 'Invalid row' };
      }
    }));
    for (const result of results) {
      summary.rowsProcessed++;
      if ('error' in result) {
        summary.skipped++;
        summary.failures.push({ row: result.item.rowNumber, reason: result.error || 'Invalid row' });
      } else if (result.inserted) {
        summary.imported++;
      } else {
        summary.skipped++;
        summary.failures.push({ row: result.item.rowNumber, reason: 'Duplicate record' });
      }
    }
  };
  for await (const row of parseCsv(stream)) { batch.push(row); if (batch.length >= BATCH_SIZE) await flush(); }
  if (batch.length) await flush(); return summary;
}

