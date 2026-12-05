import { markFirstContact } from '../services/leads/leadService';
import { dateRange, listMeta, oneOf, parseList, searchFilter } from '../utils/listQuery';
import { Router, Request } from 'express';
import { Types } from 'mongoose';
import { authenticate, requirePermission } from '../middleware/auth';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { Appointment, Invoice, Membership, Patient, PatientActivity, PatientPackage, Payment } from '../models';
import { ACTIVITY_KINDS } from '../models/people/PatientActivity';
import { LIFECYCLE_STAGES } from '../models/people/Patient';
import { findDuplicateGroups, mergePatients } from '../services/dedupeService';
import { recomputeLifecycle } from '../services/lifecycleService';
import { auditLog } from '../services/auditService';
import { readPatientInput } from '../services/patientInput';

const router = Router();
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const present = (row: any) => ({ ...row, id: String(row._id) });
// ── Lists, search, stats ─────────────────────────────────────────────────────────────────
router.get('/', authenticate, asyncHandler(async (req, res) => {
  // `limit` up to 500 is still accepted for older callers; the table pages 25 at a time.
  const list = parseList(req, { sortable: { name: 'lastName', createdAt: 'createdAt', lastVisitAt: 'lastVisitAt', visitCount: 'visitCount' }, defaultSort: 'name', defaultLimit: 20, maxLimit: 500 });
  const filter: Record<string, any> = { deletedAt: null, mergedIntoId: null };
  const search = searchFilter(req.query.q ?? req.query.query, ['firstName', 'lastName', 'email', 'phone']);
  if (search) Object.assign(filter, search);
  if (req.query.stage) {
    const stages = oneOf(req.query.stage, LIFECYCLE_STAGES, 'lifecycle stage');
    filter.lifecycleStage = { $in: stages };
  }
  if (req.query.tag) filter.tags = String(req.query.tag).toLowerCase();
  if (req.query.leadSource) filter.$and = [...(filter.$and || []), { $or: [{ leadSource: String(req.query.leadSource) }, { leadSource: null, source: String(req.query.leadSource) }] }];
  if (req.query.consent) filter[`consent.${oneOf(req.query.consent, ['marketing', 'sms', 'email'], 'consent')![0]}`] = true;
  const created = dateRange(req.query.from, req.query.to);
  if (created) filter.createdAt = created;
  const lastVisit = dateRange(req.query.lastVisitFrom, req.query.lastVisitTo);
  if (lastVisit) filter.lastVisitAt = lastVisit;
  if (req.query.minVisits !== undefined && req.query.minVisits !== '') filter.visitCount = { $gte: Math.max(0, Number(req.query.minVisits) || 0) };
  if (req.query.contact === 'email') filter.email = { $nin: [null, ''] };
  if (req.query.contact === 'phone') filter.phone = { $nin: [null, ''] };
  if (req.query.contact === 'none') filter.$and = [...(filter.$and || []), { $or: [{ email: null }, { email: '' }] }, { $or: [{ phone: null }, { phone: '' }] }];
  const [rows, total] = await Promise.all([
    Patient.find(filter).sort(list.sort).skip(list.skip).limit(list.limit).select('-externalRefs -notes').lean(),
    Patient.countDocuments(filter),
  ]);
  res.json({ success: true, data: rows.map(present), meta: listMeta(total, list) });
}));

router.get('/search', authenticate, asyncHandler(async (req, res) => {
  const pattern = new RegExp(escapeRegex(String(req.query.q || '').trim()), 'i');
  const rows = await Patient.find({ deletedAt: null, $or: [{ firstName: pattern }, { lastName: pattern }, { email: pattern }, { phone: pattern }] })
    .sort({ lastName: 1, firstName: 1 }).limit(Math.min(Number(req.query.limit) || 20, 100)).lean();
  res.json({ success: true, data: rows.map(present) });
}));

router.get('/stats', authenticate, asyncHandler(async (req, res) => {
  const base = { clinicId: new Types.ObjectId(req.user!.clinicId), deletedAt: null };
  const [stages, sources, tags] = await Promise.all([
    Patient.aggregate([{ $match: base }, { $group: { _id: '$lifecycleStage', n: { $sum: 1 } } }]),
    Patient.aggregate([{ $match: base }, { $group: { _id: { $ifNull: ['$leadSource', '$source'] }, n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 20 }]),
    Patient.aggregate([{ $match: base }, { $unwind: '$tags' }, { $group: { _id: '$tags', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 30 }]),
  ]);
  const byStage: Record<string, number> = Object.fromEntries(LIFECYCLE_STAGES.map(s => [s, 0]));
  for (const s of stages) byStage[s._id || 'lead'] = s.n;
  res.json({ success: true, data: { total: Object.values(byStage).reduce((a, b) => a + b, 0), byStage, bySource: sources.map(s => ({ source: s._id || 'unknown', count: s.n })), tags: tags.map(t => ({ tag: t._id, count: t.n })) } });
}));

// ── Duplicates and merge (needs the settings permission: merging cannot be undone) ───────────
const manage = requirePermission('settings');

router.get('/duplicates', authenticate, manage, asyncHandler(async (req, res) => {
  const groups = await findDuplicateGroups(req.user!.clinicId);
  res.json({ success: true, data: groups, meta: { groups: groups.length } });
}));

router.post('/merge', authenticate, manage, asyncHandler(async (req, res) => {
  const { primaryId, duplicateIds } = req.body || {};
  if (!primaryId || !Array.isArray(duplicateIds)) throw Errors.BadRequest('primaryId and duplicateIds are required');
  const result = await mergePatients(req.user!.clinicId, String(primaryId), duplicateIds.map(String));
  await auditLog(req, 'contact.merge', 'Contact', primaryId, null, { mergedFrom: duplicateIds, moved: result.moved });
  res.json({ success: true, data: result });
}));

router.post('/lifecycle/recompute', authenticate, manage, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await recomputeLifecycle(req.user!.clinicId) });
}));

// ── CRUD ─────────────────────────────────────────────────────────────────────────────────
router.post('/', authenticate, asyncHandler(async (req, res) => {
  const firstName = String(req.body.firstName || '').trim(), lastName = String(req.body.lastName || '').trim();
  if (!firstName || !lastName) throw Errors.BadRequest('First and last name are required');
  const input = readPatientInput(req.body);
  const doc: Record<string, unknown> = { clinicId: req.user!.clinicId, status: 'active', source: 'manual' };
  for (const [k, v] of Object.entries(input)) {
    if (k.includes('.')) { const [a, b] = k.split('.'); (doc[a] = (doc[a] as any) || {})[b] = v; } else doc[k] = v;
  }
  doc.firstName = firstName; doc.lastName = lastName;
  const row = await Patient.create(doc);
  res.status(201).json({ success: true, data: { ...row.toObject(), id: row._id } });
}));

router.put('/:id', authenticate, asyncHandler(async (req, res) => {
  const update = readPatientInput(req.body);
  const row = await Patient.findOneAndUpdate({ _id: req.params.id, deletedAt: null }, { $set: update }, { new: true, runValidators: true }).lean();
  if (!row) throw Errors.NotFound('Patient not found');
  res.json({ success: true, data: present(row) });
}));

router.delete('/:id', authenticate, asyncHandler(async (req, res) => {
  const row = await Patient.findByIdAndUpdate(req.params.id, { $set: { status: 'inactive', deletedAt: new Date() } }, { new: true }).lean();
  if (!row) throw Errors.NotFound('Patient not found');
  res.json({ success: true, data: { id: req.params.id, deleted: true } });
}));

// ── Timeline and notes ───────────────────────────────────────────────────────────────────
type TimelineEvent = { type: string; at: Date; title: string; detail?: string | null; status?: string | null; amountCents?: number; refId: string };

router.get('/:id/timeline', authenticate, asyncHandler(async (req, res) => {
  const patient = await Patient.findById(req.params.id).lean();
  if (!patient) throw Errors.NotFound('Patient not found');
  const pid = patient._id;
  const limit = Math.min(Number(req.query.limit) || 100, 300);
  const [appointments, payments, activities, invoices, packages, memberships] = await Promise.all([
    Appointment.find({ patientId: pid, deletedAt: null }).populate('treatmentId', 'name').populate('providerId', 'displayName').sort({ startsAt: -1 }).limit(limit).lean(),
    Payment.find({ patientId: pid }).sort({ paidAt: -1 }).limit(limit).lean(),
    PatientActivity.find({ patientId: pid }).sort({ occurredAt: -1 }).limit(limit).lean(),
    Invoice.find({ patientId: pid }).sort({ createdAt: -1 }).limit(limit).select('number status totalCents paidCents createdAt').lean(),
    PatientPackage.find({ patientId: pid }).sort({ purchasedAt: -1 }).limit(limit).select('name sessionsTotal sessionsUsed status purchasedAt').lean(),
    Membership.find({ patientId: pid }).sort({ startedAt: -1 }).limit(limit).select('name status startedAt').lean(),
  ]);

  const events: TimelineEvent[] = [{ type: 'created', at: patient.createdAt, title: 'Patient record created', detail: patient.leadSource || patient.source, refId: String(pid) }];
  for (const a of appointments as any[]) events.push({ type: 'appointment', at: a.startsAt, title: `${a.type === 'consult' ? 'Consult' : 'Appointment'}: ${a.treatmentId?.name || 'Treatment'}`, detail: a.providerId?.displayName ? `with ${a.providerId.displayName}` : null, status: a.status, amountCents: a.priceCents, refId: String(a._id) });
  for (const p of payments as any[]) events.push({ type: p.kind === 'refund' ? 'refund' : 'payment', at: p.paidAt, title: p.kind === 'refund' ? 'Refund' : 'Payment', detail: `${p.method} · ${p.processor}`, status: p.status, amountCents: p.amountCents, refId: String(p._id) });
  for (const a of activities as any[]) events.push({ type: a.kind, at: a.occurredAt, title: a.subject || (a.kind === 'note' ? 'Note' : `${a.kind.toUpperCase()}${a.direction ? ` (${a.direction})` : ''}`), detail: a.body, refId: String(a._id) });
  for (const i of invoices as any[]) events.push({ type: 'invoice', at: i.createdAt, title: `Invoice ${i.number}`, status: i.status, amountCents: i.totalCents, refId: String(i._id) });
  for (const k of packages as any[]) events.push({ type: 'package', at: k.purchasedAt, title: `Package: ${k.name}`, detail: `${k.sessionsUsed}/${k.sessionsTotal} sessions used`, status: k.status, refId: String(k._id) });
  for (const m of memberships as any[]) events.push({ type: 'membership', at: m.startedAt, title: `Membership: ${m.name}`, status: m.status, refId: String(m._id) });

  events.sort((a, b) => +new Date(b.at) - +new Date(a.at));
  res.json({ success: true, data: { patient: present(patient), events: events.slice(0, limit) } });
}));

router.post('/:id/activities', authenticate, asyncHandler(async (req: Request, res) => {
  const patient = await Patient.findOne({ _id: req.params.id, deletedAt: null }).select('_id').lean();
  if (!patient) throw Errors.NotFound('Patient not found');
  const kind = String(req.body.kind || 'note');
  if (!(ACTIVITY_KINDS as readonly string[]).includes(kind)) throw Errors.BadRequest('Unknown activity type');
  const body = String(req.body.body || '').trim();
  if (!body) throw Errors.BadRequest('Write something first');
  if (req.body.direction && !['inbound', 'outbound'].includes(req.body.direction)) throw Errors.BadRequest('Invalid direction');
  const occurredAt = req.body.occurredAt ? new Date(req.body.occurredAt) : new Date();
  if (isNaN(+occurredAt)) throw Errors.BadRequest('Invalid date');
  const row = await PatientActivity.create({ clinicId: req.user!.clinicId, patientId: patient._id, kind: kind as any, direction: req.body.direction || null, subject: req.body.subject || null, body, authorUserId: req.user!.id, occurredAt });
  // An outbound call/message stops the speed-to-lead clock on the patient's open leads.
  if (req.body.direction === 'outbound' && kind !== 'note') await markFirstContact(req.user!.clinicId, patient._id, occurredAt);
  res.status(201).json({ success: true, data: { ...row.toObject(), id: row._id } });
}));

router.delete('/:id/activities/:activityId', authenticate, asyncHandler(async (req, res) => {
  const row = await PatientActivity.findOneAndDelete({ _id: req.params.activityId, patientId: req.params.id });
  if (!row) throw Errors.NotFound('Entry not found');
  res.json({ success: true, data: { id: req.params.activityId, deleted: true } });
}));

router.get('/:id', authenticate, asyncHandler(async (req, res) => {
  const row = await Patient.findOne({ _id: req.params.id, deletedAt: null }).lean();
  if (!row) throw Errors.NotFound('Patient not found');
  res.json({ success: true, data: row });
}));

export default router;
