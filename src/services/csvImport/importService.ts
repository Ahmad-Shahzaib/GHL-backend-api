import { Readable } from 'node:stream';
import { Model, Types } from 'mongoose';
import { Appointment, Patient, Payment, Provider } from '../../models';
import { Treatment } from '../../models/Treatment';
import { ImportType, optionalColumns, templates } from './definitions';
import { AdSpend } from '../../models/marketing/AdSpend';
import { parseBool, readPatientInput } from '../patientInput';
import { toCents } from '../../utils/money';
import { parseCsv } from './parser';

export interface ImportFailure { row: number; reason: string; /** The original row, so a corrected copy can be re-uploaded. */ data?: Record<string, string> }
export interface ImportSummary { type: ImportType; rowsProcessed: number; imported: number; skipped: number; failures: ImportFailure[]; /** True when more than MAX_FAILURES rows failed and the list was cut. */ failuresTruncated?: boolean; /** Ready-to-download CSV of the failed rows (row, reason, original columns). */ errorReportCsv?: string }
type CsvRow = { rowNumber: number; data: Record<string, string> };
const BATCH_SIZE = 500;
const MAX_FAILURES = 1000;

function required(row: Record<string, string>, fields: string[]): void { for (const field of fields) if (!row[field]) throw new Error(`${field} is required`); }
function enumValue(value: string, allowed: string[], field: string): string { if (!allowed.includes(value)) throw new Error(`${field} must be one of: ${allowed.join(', ')}`); return value; }
function cents(value: string, field: string): number { let c: number; try { c = toCents(value); } catch { throw new Error(`${field} must be a non-negative number`); } if (c < 0) throw new Error(`${field} must be a non-negative number`); return c; }
function utc(value: string, field: string): Date { const date = new Date(value); if (!value || Number.isNaN(date.getTime())) throw new Error(`${field} must be a valid ISO-8601 date`); return date; }
function externalRef(externalId: string): { source: string; externalId: string }[] { return [{ source: 'csv', externalId }]; }

async function ref(model: Model<any>, clinicId: Types.ObjectId, externalId: string): Promise<Types.ObjectId> {
  const document = await model.findOne({ clinicId, externalRefs: { $elemMatch: { source: 'csv', externalId } } }).select('_id').lean();
  if (!document) throw new Error(`Referenced external ID not found: ${externalId}`);
  return document._id;
}

async function importRow(type: ImportType, clinicId: Types.ObjectId, row: Record<string, string>): Promise<boolean> {
  if (row.__csv_error) throw new Error(row.__csv_error);
  required(row, templates[type].filter(column => !optionalColumns.includes(column)));
  if (type === 'patients') {
    enumValue(row.status, ['lead','active','inactive'], 'status');
    const consent = { marketing: parseBool(row.consent_marketing, 'consent_marketing'), sms: parseBool(row.consent_sms, 'consent_sms'), email: parseBool(row.consent_email, 'consent_email') };
    const extra = readPatientInput({
      dob: row.dob || undefined, leadSource: row.lead_source || undefined,
      tags: row.tags ? row.tags.split(/[|;]/) : undefined,
      utm: { source: row.utm_source || undefined, medium: row.utm_medium || undefined, campaign: row.utm_campaign || undefined, content: row.utm_content || undefined, term: row.utm_term || undefined },
      consent: Object.fromEntries(Object.entries(consent).filter(([, v]) => v !== undefined)),
      phone: row.phone || null,
    });
    const result = await Patient.updateOne({ clinicId, externalRefs: { $elemMatch: { source: 'csv', externalId: row.external_id } } }, { $setOnInsert: { clinicId, externalRefs: externalRef(row.external_id), firstName: row.first_name, lastName: row.last_name, email: row.email || null, status: row.status, source: row.source || 'csv', ...extra } }, { upsert: true });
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
    enumValue(row.status, ['booked','confirmed','showed','completed','cancelled','no_show'], 'status'); const apptType = row.type ? enumValue(row.type, ['consult','treatment'], 'type') : 'treatment';
    const [patientId, providerId] = await Promise.all([ref(Patient, clinicId, row.patient_external_id), ref(Provider, clinicId, row.provider_external_id)]);
    const treatment = await Treatment.findOne({ clinicId, externalId: row.treatment_external_id }).select('_id').lean(); if (!treatment) throw new Error(`Referenced treatment not found: ${row.treatment_external_id}`);
    const startsAt = utc(row.start_at, 'start_at'); const endsAt = utc(row.end_at, 'end_at'); if (endsAt <= startsAt) throw new Error('end_at must be after start_at');
    const filter = row.external_id ? { clinicId, externalRefs: { $elemMatch: { source: 'csv', externalId: row.external_id } } } : { clinicId, patientId, treatmentId: treatment._id, startsAt };
    const result = await Appointment.updateOne(filter, { $setOnInsert: { clinicId, externalRefs: externalRef(row.external_id), patientId, providerId, treatmentId: treatment._id, startsAt, endsAt, status: row.status, type: apptType, priceCents: cents(row.price, 'price') } }, { upsert: true });
    return result.upsertedCount === 1;
  }
  if (type === 'ad_spend') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date)) throw new Error('date must be YYYY-MM-DD');
    const platform = enumValue(row.platform.toLowerCase(), ['meta','google','tiktok','other'], 'platform') as 'meta';
    const count = (v: string, f: string) => { if (!v) return 0; const n = Number(v.replace(/,/g, '')); if (!Number.isInteger(n) || n < 0) throw new Error(`${f} must be a whole number`); return n; };
    const key = { clinicId, platform, date: row.date, campaignId: row.campaign_id || null, campaignName: row.campaign_name, adSetId: null, adId: row.ad_name ? `name:${row.ad_name}` : null };
    const update = { $set: { spendCents: cents(row.spend, 'spend'), impressions: count(row.impressions, 'impressions'), clicks: count(row.clicks, 'clicks'), platformLeads: count(row.leads, 'leads'), adSetName: row.ad_set_name || null, adName: row.ad_name || null, currency: (row.currency || 'USD').toUpperCase(), source: 'csv' as const } };
    try {
      // Spend is a figure that gets corrected: re-uploading a day replaces it (counted as imported, not as a duplicate).
      await AdSpend.updateOne(key, update, { upsert: true });
      return true;
    } catch (error) {
      // Two rows for the same day and campaign in one batch race to insert: the loser updates instead.
      if ((error as { code?: number }).code !== 11000) throw error;
      await AdSpend.updateOne(key, update);
      return true;
    }
  }
  enumValue(row.method, ['card','cash','bank_transfer','financing','other'], 'method'); enumValue(row.status, ['pending','succeeded','failed','refunded','partially_refunded'], 'status');
  const patientId = await ref(Patient, clinicId, row.patient_external_id); const appointmentId = row.appointment_external_id ? await ref(Appointment, clinicId, row.appointment_external_id) : null;
  const treatment = row.treatment_external_id ? await Treatment.findOne({ clinicId, externalId: row.treatment_external_id }).select('_id').lean() : null;
  const result = await Payment.updateOne({ clinicId, processor: 'other', processorPaymentId: row.external_id }, { $setOnInsert: { clinicId, patientId, appointmentId, treatmentId: treatment?._id || null, amountCents: cents(row.amount, 'amount'), paidAt: utc(row.paid_at, 'paid_at'), method: row.method, status: row.status, currency: row.currency.toUpperCase(), processor: 'other', processorPaymentId: row.external_id } }, { upsert: true });
  return result.upsertedCount === 1;
}

const cleanRow = (data: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(data).filter(([k]) => k !== '__csv_error'));
function pushFailure(summary: ImportSummary, failure: ImportFailure): void {
  if (summary.failures.length >= MAX_FAILURES) { summary.failuresTruncated = true; return; }
  summary.failures.push(failure);
}

const csvCell = (value: string | number | undefined): string => {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`; // stop spreadsheet formula injection when the report is opened in Excel
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** CSV of the rows that failed: row number, reason, then the original columns, so the file can be fixed and re-uploaded. */
export function buildErrorReport(failures: ImportFailure[]): string {
  const columns = [...new Set(failures.flatMap(f => Object.keys(f.data || {})))];
  const lines = [['row', 'error', ...columns].map(csvCell).join(',')];
  for (const f of failures) lines.push([f.row, f.reason, ...columns.map(c => f.data?.[c] ?? '')].map(csvCell).join(','));
  return `${lines.join('\n')}\n`;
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
        pushFailure(summary, { row: result.item.rowNumber, reason: result.error || 'Invalid row', data: cleanRow(result.item.data) });
      } else if (result.inserted) {
        summary.imported++;
      } else {
        summary.skipped++;
        pushFailure(summary, { row: result.item.rowNumber, reason: 'Duplicate record', data: cleanRow(result.item.data) });
      }
    }
  };
  for await (const row of parseCsv(stream)) { batch.push(row); if (batch.length >= BATCH_SIZE) await flush(); }
  if (batch.length) await flush();
  if (summary.failures.length) summary.errorReportCsv = buildErrorReport(summary.failures);
  return summary;
}

