import { Types } from 'mongoose';
import { Counter, LeadForm, Opportunity, Patient, PatientActivity, Pipeline, User } from '../../models';
import type { ILeadForm } from '../../models/leads/LeadForm';
import { Errors } from '../../middleware/errorHandler';
import { tenantContext } from '../../tenancy';
import { hasPermission, resolvePermissions } from '../../utils/permissions';
import { normalizeEmail, normalizePhone } from '../dedupeService';
import { notifyLater } from '../notifications/notify';

/** Leads and pipeline (M4.2): intake from any channel, dedupe, pipeline placement, assignment, speed-to-lead. */

export const DEFAULT_STAGES = [
  { name: 'New lead', order: 0, outcome: 'open' as const },
  { name: 'Contacted', order: 1, outcome: 'open' as const },
  { name: 'Consult booked', order: 2, outcome: 'open' as const },
  { name: 'Won', order: 3, outcome: 'won' as const },
  { name: 'Lost', order: 4, outcome: 'lost' as const },
];
export const LOST_REASONS = ['Price', 'Not ready yet', 'Chose another clinic', 'No response', 'Not a good fit', 'Duplicate or spam', 'Other'] as const;
/** A repeat enquiry inside this window updates the open card instead of creating a second one. */
const REOPEN_WINDOW_DAYS = 30;

export interface LeadInput {
  firstName?: string | null; lastName?: string | null; fullName?: string | null; email?: string | null; phone?: string | null; message?: string | null;
  leadSource?: string | null; interest?: string | null;
  utm?: Partial<Record<'source' | 'medium' | 'campaign' | 'content' | 'term', string | null>>;
  clickIds?: Partial<Record<'fbclid' | 'fbc' | 'fbp' | 'gclid', string | null>>;
  adRef?: Partial<Record<'platform' | 'campaignId' | 'adSetId' | 'adId', string | null>>;
  consent?: { marketing?: boolean; sms?: boolean; email?: boolean };
  /** Stable id from the source system (e.g. Meta leadgen id) so a re-delivered lead is not duplicated. */
  externalRef?: { source: string; externalId: string } | null;
}

export interface IntakeOptions { channel: string; form?: Pick<ILeadForm, '_id' | 'name' | 'leadSource' | 'pipelineId' | 'stageId' | 'assignment' | 'assigneeIds'> | null; pipelineId?: string | null; stageId?: string | null; assignedUserId?: string | null; actorUserId?: string | null; now?: Date }
export interface IntakeResult { patientId: string; opportunityId: string; newPatient: boolean; newOpportunity: boolean; duplicate: boolean; assignedUserId: string | null }

const clean = (v: unknown, max = 200): string | null => { const s = typeof v === 'string' ? v.trim() : v === null || v === undefined ? '' : String(v).trim(); return s ? s.slice(0, max) : null; };

/** Split a full name when first/last are not given separately. */
export function splitName(input: Pick<LeadInput, 'firstName' | 'lastName' | 'fullName'>): { firstName: string; lastName: string } {
  const first = clean(input.firstName, 80), last = clean(input.lastName, 80);
  if (first || last) return { firstName: first || 'Unknown', lastName: last || '' };
  const parts = (clean(input.fullName, 160) || '').split(/\s+/).filter(Boolean);
  if (!parts.length) return { firstName: 'Unknown', lastName: '' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

/** Validate a public submission: a lead needs a way to reach them. */
export function validateLead(input: LeadInput): string | null {
  const email = clean(input.email), phone = clean(input.phone);
  if (!email && !phone) return 'Please give an email address or a phone number.';
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'That email address does not look right.';
  if (phone && (phone.replace(/\D/g, '').length < 7 || phone.length > 30)) return 'That phone number does not look right.';
  return null;
}

/** The clinic's lead pipeline, created with default stages the first time. */
export async function ensureDefaultPipeline(clinicId: string) {
  const cid = new Types.ObjectId(clinicId);
  const existing = await Pipeline.findOne({ clinicId: cid, status: 'active' }).sort({ createdAt: 1 });
  if (existing) return existing;
  try {
    return await Pipeline.create({ clinicId: cid, name: 'Leads', status: 'active', stages: DEFAULT_STAGES });
  } catch (error) {
    const again = await Pipeline.findOne({ clinicId: cid, name: 'Leads' });
    if (again) return again;
    throw error;
  }
}

/** Users who may work leads: full access to patients, active. */
async function leadWorkers(clinicId: string, onlyIds?: Types.ObjectId[]): Promise<Types.ObjectId[]> {
  const filter: Record<string, unknown> = { clinicId: new Types.ObjectId(clinicId), isActive: true };
  if (onlyIds?.length) filter._id = { $in: onlyIds };
  const users = await tenantContext.bypass(() => User.find(filter).select('role permissions').sort({ _id: 1 }).lean());
  return users.filter(u => u.role !== 'viewer' && hasPermission(resolvePermissions(u.role, u.permissions), 'patients')).map(u => u._id as Types.ObjectId);
}

/** Round robin keeps a per-clinic counter, so consecutive leads go to the next person in a stable order. */
export async function chooseAssignee(clinicId: string, strategy: ILeadForm['assignment'], assigneeIds: Types.ObjectId[] = []): Promise<Types.ObjectId | null> {
  if (strategy === 'none') return null;
  const pool = await leadWorkers(clinicId, assigneeIds.length ? assigneeIds : undefined);
  if (!pool.length) return null;
  if (strategy === 'single' || pool.length === 1) return pool[0];
  const counter = await Counter.findOneAndUpdate({ clinicId: new Types.ObjectId(clinicId), key: 'lead-round-robin' }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' }).lean() as { seq: number } | null;
  return pool[((counter?.seq || 1) - 1) % pool.length];
}

/** Create or update the patient and pipeline card for an enquiry. Runs inside the clinic's tenant context. */
export async function intakeLead(clinicId: string, input: LeadInput, opts: IntakeOptions): Promise<IntakeResult> {
  const cid = new Types.ObjectId(clinicId);
  const now = opts.now || new Date();
  const { firstName, lastName } = splitName(input);
  const email = normalizeEmail(clean(input.email));
  const phone = clean(input.phone, 30);
  const phoneKey = normalizePhone(phone);
  const leadSource = clean(input.leadSource, 80) || opts.form?.leadSource || clean(input.utm?.source, 80) || opts.channel;
  const utm = Object.fromEntries((['source', 'medium', 'campaign', 'content', 'term'] as const).map(k => [k, clean(input.utm?.[k], 200)]));
  const clickIds = Object.fromEntries((['fbclid', 'fbc', 'fbp', 'gclid'] as const).map(k => [k, clean(input.clickIds?.[k], 500)]));
  const adRef = Object.fromEntries((['platform', 'campaignId', 'adSetId', 'adId'] as const).map(k => [k, clean(input.adRef?.[k], 100)]));

  // 1. Patient: by source id, then email, then phone; else new.
  let patient = input.externalRef ? await Patient.findOne({ clinicId: cid, deletedAt: null, externalRefs: { $elemMatch: input.externalRef } }) : null;
  const duplicate = Boolean(patient);
  if (patient && input.externalRef) {
    // Re-delivered lead (webhook retry or overlapping sync): already handled, change nothing.
    const last = await Opportunity.findOne({ clinicId: cid, patientId: patient._id }).sort({ openedAt: -1 }).lean();
    if (last) return { patientId: String(patient._id), opportunityId: String(last._id), newPatient: false, newOpportunity: false, duplicate: true, assignedUserId: last.assignedUserId ? String(last.assignedUserId) : null };
  }
  if (!patient && email) patient = await Patient.findOne({ clinicId: cid, deletedAt: null, mergedIntoId: null, email });
  if (!patient && phoneKey) patient = await Patient.findOne({ clinicId: cid, deletedAt: null, mergedIntoId: null, phoneKey });
  let newPatient = false;
  if (!patient) {
    patient = await Patient.create({
      clinicId: cid, firstName, lastName: lastName || '-', email, phone, phoneKey, status: 'lead', lifecycleStage: 'lead', source: opts.channel, leadSource, utm, clickIds, adRef,
      consent: { marketing: Boolean(input.consent?.marketing), sms: Boolean(input.consent?.sms), email: Boolean(input.consent?.email), updatedAt: input.consent ? now : null },
      externalRefs: input.externalRef ? [input.externalRef] : [],
    });
    newPatient = true;
  } else {
    // Fill gaps only: never overwrite what the clinic already knows.
    const set: Record<string, unknown> = {};
    if (!patient.email && email) set.email = email;
    if (!patient.phone && phone) { set.phone = phone; set.phoneKey = phoneKey; }
    if (!patient.leadSource && leadSource) set.leadSource = leadSource;
    for (const k of Object.keys(utm)) if (utm[k] && !(patient.utm as unknown as Record<string, unknown> | undefined)?.[k]) set[`utm.${k}`] = utm[k];
    for (const k of Object.keys(clickIds)) if (clickIds[k] && !(patient.clickIds as unknown as Record<string, unknown> | undefined)?.[k]) set[`clickIds.${k}`] = clickIds[k];
    for (const k of Object.keys(adRef)) if (adRef[k] && !(patient.adRef as unknown as Record<string, unknown> | undefined)?.[k]) set[`adRef.${k}`] = adRef[k];
    if (input.consent?.marketing) { set['consent.marketing'] = true; set['consent.updatedAt'] = now; }
    const update: Record<string, unknown> = {};
    if (Object.keys(set).length) update.$set = set;
    if (input.externalRef) update.$addToSet = { externalRefs: input.externalRef };
    if (Object.keys(update).length) await Patient.updateOne({ _id: patient._id }, update);
  }

  // 2. Pipeline card: reuse a recent open card for this patient.
  const pipeline = opts.pipelineId || opts.form?.pipelineId ? await Pipeline.findOne({ _id: opts.pipelineId || opts.form?.pipelineId, clinicId: cid }) : await ensureDefaultPipeline(clinicId);
  if (!pipeline) throw Errors.BadRequest('Pipeline not found');
  const stages = [...(pipeline.stages || [])].sort((a, b) => a.order - b.order);
  const wantedStage = String(opts.stageId || opts.form?.stageId || '');
  const stage = stages.find(s => String(s._id) === wantedStage) || stages.find(s => s.outcome === 'open') || stages[0];
  let opp = await Opportunity.findOne({ clinicId: cid, patientId: patient._id, pipelineId: pipeline._id, status: 'open', openedAt: { $gte: new Date(now.getTime() - REOPEN_WINDOW_DAYS * 86400000) } });
  const newOpportunity = !opp;
  let assignedUserId: Types.ObjectId | null = opp?.assignedUserId ?? null;
  if (!opp) {
    if (opts.assignedUserId && Types.ObjectId.isValid(opts.assignedUserId)) assignedUserId = new Types.ObjectId(opts.assignedUserId);
    else assignedUserId = await chooseAssignee(clinicId, opts.form?.assignment || 'round_robin', (opts.form?.assigneeIds || []) as Types.ObjectId[]);
    const label = clean(input.interest, 80) || opts.form?.name || leadSource || 'Enquiry';
    opp = await Opportunity.create({
      clinicId: cid, patientId: patient._id, title: `${firstName} ${lastName}`.trim() + ` — ${label}`, pipelineId: pipeline._id, stageId: stage?._id ?? null,
      status: 'open', estimatedValueCents: 0, openedAt: now, source: leadSource, leadFormId: opts.form?._id ?? null,
      assignedUserId, assignedAt: assignedUserId ? now : null,
    });
  }

  // 3. Timeline entry with what they wrote.
  const message = clean(input.message, 2000);
  await PatientActivity.create({
    clinicId: cid, patientId: patient._id, kind: 'note', direction: 'inbound', subject: `Lead via ${opts.form?.name || opts.channel}`,
    body: [message, clean(input.interest, 120) ? `Interested in: ${clean(input.interest, 120)}` : null, utm.campaign ? `Campaign: ${utm.campaign}` : null].filter(Boolean).join('\n') || 'New enquiry',
    authorUserId: opts.actorUserId && Types.ObjectId.isValid(opts.actorUserId) ? new Types.ObjectId(opts.actorUserId) : null, occurredAt: now,
  });
  if (opts.form?._id) await LeadForm.updateOne({ _id: opts.form._id }, { $inc: { submissions: 1 }, $set: { lastSubmissionAt: now } });

  // 4. Tell the assignee (or everyone who works leads) right away: speed-to-lead starts now.
  if (newOpportunity) {
    notifyLater({
      clinicId, kind: 'lead.new', severity: 'info', email: true,
      title: `New lead: ${firstName} ${lastName}`.trim(),
      body: `${leadSource ? `Source: ${leadSource}. ` : ''}${message ? `"${message.slice(0, 280)}"` : 'Contact them as soon as possible.'}`,
      link: `/dashboard/leads?lead=${opp._id}`, actionLabel: 'Open lead',
      ...(assignedUserId ? { userIds: [assignedUserId] } : { permission: 'patients' }),
    });
  }
  return { patientId: String(patient._id), opportunityId: String(opp._id), newPatient, newOpportunity, duplicate, assignedUserId: assignedUserId ? String(assignedUserId) : null };
}

/** Record the first outbound contact on a patient's open leads (speed-to-lead). Idempotent. */
export async function markFirstContact(clinicId: string, patientId: string | Types.ObjectId, at = new Date()): Promise<number> {
  const r = await Opportunity.updateMany({ clinicId: new Types.ObjectId(clinicId), patientId: new Types.ObjectId(String(patientId)), status: 'open', firstContactAt: null, openedAt: { $lte: at } }, { $set: { firstContactAt: at } });
  return r.modifiedCount;
}

/** Speed-to-lead and funnel numbers for leads opened in a period. */
export async function leadStats(clinicId: string, range: { start: Date; end: Date }, now = new Date()) {
  const rows = await Opportunity.find({ clinicId: new Types.ObjectId(clinicId), openedAt: { $gte: range.start, $lte: range.end } }).select('openedAt firstContactAt status lostReason source assignedUserId').lean();
  const minutes = rows.filter(r => r.firstContactAt).map(r => (new Date(r.firstContactAt!).getTime() - new Date(r.openedAt).getTime()) / 60000).sort((a, b) => a - b);
  const median = minutes.length ? (minutes.length % 2 ? minutes[(minutes.length - 1) / 2] : (minutes[minutes.length / 2 - 1] + minutes[minutes.length / 2]) / 2) : null;
  const within15 = minutes.filter(m => m <= 15).length;
  const waiting = rows.filter(r => r.status === 'open' && !r.firstContactAt);
  const lost = rows.filter(r => r.status === 'lost');
  const reasons: Record<string, number> = {};
  for (const r of lost) reasons[r.lostReason || 'Not given'] = (reasons[r.lostReason || 'Not given'] || 0) + 1;
  const round1 = (n: number) => Math.round(n * 10) / 10;
  return {
    leads: rows.length,
    contacted: minutes.length,
    contactedPct: rows.length ? round1((minutes.length / rows.length) * 100) : null,
    medianMinutesToContact: median === null ? null : round1(median),
    within15MinPct: minutes.length ? round1((within15 / minutes.length) * 100) : null,
    waiting: waiting.length,
    oldestWaitingMinutes: waiting.length ? Math.round((now.getTime() - Math.min(...waiting.map(w => new Date(w.openedAt).getTime()))) / 60000) : null,
    won: rows.filter(r => r.status === 'won').length,
    lost: lost.length,
    winRate: rows.filter(r => r.status !== 'open').length ? round1((rows.filter(r => r.status === 'won').length / rows.filter(r => r.status !== 'open').length) * 100) : null,
    lostReasons: Object.entries(reasons).map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
  };
}
