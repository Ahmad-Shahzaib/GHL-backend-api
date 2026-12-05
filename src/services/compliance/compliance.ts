import { NextFunction, Request, Response } from 'express';
import mongoose, { Types } from 'mongoose';
import { Writable } from 'node:stream';
import { Errors } from '../../middleware/errorHandler';
import { Appointment, AuditEvent, Clinic, Invoice, Membership, Opportunity, Patient, PatientAccessLog, PatientActivity, PatientPackage, Payment, User } from '../../models';
import { tenantContext } from '../../tenancy';
import { logger } from '../../utils/logger';
import { notifyLater } from '../notifications/notify';
import { paymentService } from '../paymentService';

/**
 * Compliance (M5.4): patient access logging, right-of-access export, erasure, whole-clinic export, and
 * account deletion with a 30-day cancellation window.
 */

export const DELETION_GRACE_DAYS = 30;
const OBJECT_ID = /^[a-f0-9]{24}$/i;

// ── Access logging ───────────────────────────────────────────────────────────

/** Pure: what a GET under /api/contacts means for the access log. null = not a patient read. */
export function classifyContactsRead(path: string): { action: 'view' | 'timeline' | 'list'; patientId: string | null } | null {
  const clean = path.split('?')[0].replace(/\/+$/, '') || '/';
  if (clean === '/' || clean === '') return { action: 'list', patientId: null };
  const parts = clean.split('/').filter(Boolean);
  if (OBJECT_ID.test(parts[0])) {
    if (parts.length === 1) return { action: 'view', patientId: parts[0] };
    if (parts[1] === 'timeline') return { action: 'timeline', patientId: parts[0] };
    return { action: 'view', patientId: parts[0] };
  }
  if (parts[0] === 'duplicates') return { action: 'list', patientId: null };
  return null;
}

export async function logPatientAccess(req: Request, action: 'view' | 'timeline' | 'list' | 'export' | 'erase', patientId: string | null, count = 1): Promise<void> {
  if (!req.user?.clinicId) return;
  try {
    await tenantContext.bypass(() => PatientAccessLog.create({
      clinicId: new Types.ObjectId(req.user!.clinicId), userId: Types.ObjectId.isValid(req.user!.id) ? new Types.ObjectId(req.user!.id) : null, userEmail: req.user!.email || null,
      patientId: patientId && Types.ObjectId.isValid(patientId) ? new Types.ObjectId(patientId) : null, action, count, path: req.originalUrl.slice(0, 300), ip: req.ip || null,
      impersonatedBy: req.user!.impersonatorEmail || null,
    }));
  } catch (error) {
    logger.error('Patient access log write failed', { error: error instanceof Error ? error.message : String(error) });
  }
}

/** Middleware for /api/contacts: after a successful read, record who saw what. */
export function patientAccessLogger(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== 'GET') return next();
  const what = classifyContactsRead(req.path);
  if (!what) return next();
  const json = res.json.bind(res);
  let rows = 1;
  res.json = (body: unknown) => {
    const data = (body as { data?: unknown })?.data;
    if (what.action === 'list') rows = Array.isArray(data) ? data.length : Array.isArray((data as { contacts?: unknown[] })?.contacts) ? (data as { contacts: unknown[] }).contacts.length : Array.isArray((data as { groups?: unknown[] })?.groups) ? (data as { groups: unknown[] }).groups.length : 0;
    return json(body);
  };
  res.on('finish', () => { if (res.statusCode < 400) void logPatientAccess(req, what.action, what.patientId, rows); });
  next();
}

// ── Patient right of access and erasure ──────────────────────────────────────

const strip = <T extends Record<string, unknown>>(doc: T) => { const { __v, ...rest } = doc as Record<string, unknown>; return rest; };

export async function exportPatient(clinicId: string, patientId: string) {
  if (!Types.ObjectId.isValid(patientId)) throw Errors.NotFound('Patient not found');
  const cid = new Types.ObjectId(clinicId), pid = new Types.ObjectId(patientId);
  const patient = await Patient.findOne({ _id: pid, clinicId: cid }).lean();
  if (!patient) throw Errors.NotFound('Patient not found');
  const q = { clinicId: cid, patientId: pid };
  const [appointments, payments, invoices, activities, opportunities, packages, memberships] = await Promise.all([
    Appointment.find(q).lean(), Payment.find(q).lean(), Invoice.find(q).lean(), PatientActivity.find(q).lean(), Opportunity.find(q).lean(), PatientPackage.find(q).lean(), Membership.find(q).lean(),
  ]);
  return { exportedAt: new Date().toISOString(), patient: strip(patient as unknown as Record<string, unknown>), appointments: appointments.map(d => strip(d as unknown as Record<string, unknown>)), payments: payments.map(d => strip(d as unknown as Record<string, unknown>)), invoices: invoices.map(d => strip(d as unknown as Record<string, unknown>)), activities: activities.map(d => strip(d as unknown as Record<string, unknown>)), leads: opportunities.map(d => strip(d as unknown as Record<string, unknown>)), packages: packages.map(d => strip(d as unknown as Record<string, unknown>)), memberships: memberships.map(d => strip(d as unknown as Record<string, unknown>)) };
}

/**
 * Erase a patient's personal data. Financial records (payments, invoices) are kept for tax law but point at an
 * anonymous record; notes and messages are blanked; the patient can no longer be found by name, email or phone.
 */
export async function erasePatient(clinicId: string, patientId: string) {
  if (!Types.ObjectId.isValid(patientId)) throw Errors.NotFound('Patient not found');
  const cid = new Types.ObjectId(clinicId), pid = new Types.ObjectId(patientId);
  const patient = await Patient.findOne({ _id: pid, clinicId: cid });
  if (!patient) throw Errors.NotFound('Patient not found');
  const now = new Date();
  await Patient.updateOne({ _id: pid }, { $set: {
    firstName: 'Erased', lastName: 'patient', email: null, phone: null, phoneKey: null, dob: null, notes: null, tags: [], leadSource: null, source: null,
    utm: { source: null, medium: null, campaign: null, content: null, term: null }, clickIds: { fbclid: null, fbc: null, fbp: null, gclid: null }, adRef: { platform: null, campaignId: null, adSetId: null, adId: null },
    consent: { marketing: false, sms: false, email: false, updatedAt: now }, externalRefs: [], status: 'inactive', deletedAt: now,
  } });
  const [activities, appointments, opportunities] = await Promise.all([
    PatientActivity.updateMany({ clinicId: cid, patientId: pid }, { $set: { subject: null, body: '[erased]' } }),
    Appointment.updateMany({ clinicId: cid, patientId: pid }, { $set: { notes: null, cancellationReason: null } }),
    Opportunity.updateMany({ clinicId: cid, patientId: pid }, { $set: { title: 'Erased patient', lostNote: null } }),
  ]);
  return { patientId, erasedAt: now.toISOString(), activitiesCleared: activities.modifiedCount, appointmentsCleared: appointments.modifiedCount, leadsCleared: opportunities.modifiedCount };
}

// ── Whole-clinic export and deletion ─────────────────────────────────────────

/** Fields never exported: secrets and credentials. */
const SECRET_FIELDS = ['passwordHash', 'passwordSetToken', 'passwordResetToken', 'magicLinkToken', 'totpSecretEnc', 'recoveryCodes', 'encryptedCredentials', 'secret'];
/** Every model that belongs to one clinic (has a required clinicId), discovered at runtime so new models are never missed. */
export function clinicScopedModels(): mongoose.Model<unknown>[] {
  // Users are handled separately (agency admins and super admins must never be removed with a clinic).
  return Object.values(mongoose.models).filter(m => m.schema.path('clinicId') && !['Clinic', 'User'].includes(m.modelName)) as mongoose.Model<unknown>[];
}

/** Stream every record of a clinic as NDJSON lines: {"collection": "...", "record": {...}}. */
export async function streamClinicExport(clinicId: string, out: Writable): Promise<number> {
  const cid = new Types.ObjectId(clinicId);
  let n = 0;
  const write = (line: string) => new Promise<void>(resolve => { if (!out.write(line)) out.once('drain', resolve); else resolve(); });
  await tenantContext.bypass(async () => {
    const clinic = await Clinic.findById(cid).select('-stripeCustomerId -stripeSubscriptionId').lean();
    await write(`${JSON.stringify({ collection: 'clinic', record: clinic })}\n`);
    for (const model of clinicScopedModels()) {
      const cursor = model.find({ clinicId: cid }).select(SECRET_FIELDS.map(f => `-${f}`).join(' ')).lean().cursor();
      for await (const doc of cursor) { await write(`${JSON.stringify({ collection: model.collection.name, record: doc })}\n`); n += 1; }
    }
  });
  return n;
}

export async function requestClinicDeletion(req: Request, confirmName: string) {
  const clinic = await tenantContext.bypass(() => Clinic.findById(req.user!.clinicId));
  if (!clinic) throw Errors.NotFound('Clinic not found');
  if (String(confirmName || '').trim() !== clinic.name) throw Errors.BadRequest('Type the clinic name exactly to confirm');
  if (clinic.deletionScheduledFor) return { scheduledFor: clinic.deletionScheduledFor };
  clinic.deletionScheduledFor = new Date(Date.now() + DELETION_GRACE_DAYS * 86400000);
  clinic.deletionRequestedBy = new Types.ObjectId(req.user!.id);
  await tenantContext.bypass(() => clinic.save());
  if (clinic.stripeSubscriptionId && paymentService.isConfigured()) {
    await paymentService.setCancelAtPeriodEnd(clinic.stripeSubscriptionId, true).catch(e => logger.warn('Could not stop renewal', { error: e instanceof Error ? e.message : String(e) }));
  }
  await AuditEvent.create({ clinicId: clinic._id, actorUserId: new Types.ObjectId(req.user!.id), action: 'account.deletion_requested', entityType: 'Clinic', entityId: clinic._id, metadata: { actorEmail: req.user!.email, scheduledFor: clinic.deletionScheduledFor, ip: req.ip } });
  notifyLater({ clinicId: String(clinic._id), kind: 'account.deletion', severity: 'critical', email: true, permission: 'settings', title: `${clinic.name} is scheduled for deletion`, body: `All clinic data will be permanently deleted on ${clinic.deletionScheduledFor.toISOString().slice(0, 10)}. Download an export before then. To keep the account, cancel the deletion in Clinic Settings → Data & privacy.`, link: '/dashboard/settings', actionLabel: 'Review' });
  return { scheduledFor: clinic.deletionScheduledFor };
}

export async function cancelClinicDeletion(req: Request) {
  const clinic = await tenantContext.bypass(() => Clinic.findById(req.user!.clinicId));
  if (!clinic) throw Errors.NotFound('Clinic not found');
  if (!clinic.deletionScheduledFor) return { cancelled: false };
  clinic.deletionScheduledFor = null; clinic.deletionRequestedBy = null;
  await tenantContext.bypass(() => clinic.save());
  if (clinic.stripeSubscriptionId && paymentService.isConfigured()) await paymentService.setCancelAtPeriodEnd(clinic.stripeSubscriptionId, false).catch(() => undefined);
  await AuditEvent.create({ clinicId: clinic._id, actorUserId: new Types.ObjectId(req.user!.id), action: 'account.deletion_cancelled', entityType: 'Clinic', entityId: clinic._id, metadata: { actorEmail: req.user!.email } });
  return { cancelled: true };
}

/** Permanently delete every record of a clinic. Only called for clinics whose deletion date has passed. */
export async function purgeClinic(clinicId: string): Promise<Record<string, number>> {
  const cid = new Types.ObjectId(clinicId);
  const counts: Record<string, number> = {};
  await tenantContext.bypass(async () => {
    for (const model of clinicScopedModels()) {
      const r = await model.deleteMany({ clinicId: cid });
      if (r.deletedCount) counts[model.modelName] = r.deletedCount;
    }
    const users = await User.deleteMany({ clinicId: cid, role: { $nin: ['superadmin', 'agency_admin'] } });
    if (users.deletedCount) counts.User = users.deletedCount;
    await Clinic.deleteOne({ _id: cid });
  });
  return counts;
}

export async function runScheduledDeletions(now = new Date()): Promise<number> {
  const due = await tenantContext.bypass(() => Clinic.find({ deletionScheduledFor: { $ne: null, $lte: now } }).select('_id name').lean());
  for (const c of due) {
    const counts = await purgeClinic(String(c._id));
    logger.warn('Clinic purged after scheduled deletion', { clinicId: String(c._id), counts });
  }
  return due.length;
}

let timer: NodeJS.Timeout | null = null;
export const deletionScheduler = {
  start(): void {
    if (timer) return;
    timer = setInterval(() => { runScheduledDeletions().catch(e => logger.error('Scheduled deletion failed', { error: e instanceof Error ? e.message : String(e) })); }, 3600000);
    timer.unref?.();
  },
  stop(): void { if (timer) clearInterval(timer); timer = null; },
};

export const RETENTION_POLICY = [
  { data: 'Patient access log', kept: '6 years', why: 'HIPAA documentation retention' },
  { data: 'Audit log of changes', kept: 'Life of the account', why: 'Accountability for edits to clinical and financial records' },
  { data: 'Payments and invoices', kept: 'Life of the account (kept anonymised after a patient is erased)', why: 'Tax and accounting law' },
  { data: 'In-app notifications', kept: '90 days', why: 'Operational only' },
  { data: 'Conversions sent to Meta (event ids only)', kept: '400 days', why: 'Prevents sending the same event twice' },
  { data: 'Everything else', kept: `Until the account is deleted, then purged after ${DELETION_GRACE_DAYS} days`, why: 'Clinic owns its data' },
];
