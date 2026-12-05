import { Request, Router } from 'express';
import { Types } from 'mongoose';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { requirePermission } from '../middleware/auth';
import { LeadForm, Opportunity, Patient, PatientActivity, Pipeline, User } from '../models';
import { ASSIGNMENT_STRATEGIES, newPublicKey, newSecret } from '../models/leads/LeadForm';
import { DEFAULT_STAGES, ensureDefaultPipeline, intakeLead, leadStats, LOST_REASONS, markFirstContact, validateLead } from '../services/leads/leadService';
import { notifyLater } from '../services/notifications/notify';
import { auditLog } from '../services/auditService';
import { tenantContext } from '../tenancy';
import { getDateRange } from '../utils/dateRange';
import { readMoneyInput } from '../utils/money';
import { hasPermission, resolvePermissions } from '../utils/permissions';

/** Leads board, pipeline stages, lead forms and speed-to-lead (M4.2). Mounted with `patients` permission. */
const router = Router();
const cid = (req: Request) => new Types.ObjectId(req.user!.clinicId);
const oidOrNull = (v: unknown) => (v && Types.ObjectId.isValid(String(v)) ? new Types.ObjectId(String(v)) : null);
const settingsOnly = requirePermission('settings');

// ── Pipelines and stages ─────────────────────────────────────────────────────

router.get('/meta', asyncHandler(async (req, res) => {
  await ensureDefaultPipeline(req.user!.clinicId);
  const [pipelines, users] = await Promise.all([
    Pipeline.find({ clinicId: cid(req), status: 'active' }).sort({ createdAt: 1 }).lean(),
    tenantContext.bypass(() => User.find({ clinicId: cid(req), isActive: true }).select('fullName email role permissions').lean()),
  ]);
  res.json({ success: true, data: {
    lostReasons: LOST_REASONS,
    pipelines: pipelines.map(p => ({ id: String(p._id), name: p.name, stages: [...p.stages].sort((a, b) => a.order - b.order).map(s => ({ id: String(s._id), name: s.name, order: s.order, outcome: s.outcome })) })),
    assignees: users.filter(u => u.role !== 'viewer' && hasPermission(resolvePermissions(u.role, u.permissions), 'patients')).map(u => ({ id: String(u._id), name: u.fullName || u.email })),
  } });
}));

type StageInput = { id?: string; name?: string; outcome?: string };
function readStages(raw: unknown) {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 15) throw Errors.BadRequest('A pipeline needs between 2 and 15 stages');
  const stages = (raw as StageInput[]).map((s, i) => {
    const name = String(s.name || '').trim();
    if (!name || name.length > 60) throw Errors.BadRequest('Every stage needs a name (up to 60 characters)');
    const outcome = s.outcome || 'open';
    if (!['open', 'won', 'lost'].includes(outcome)) throw Errors.BadRequest('Stage outcome must be open, won or lost');
    return { ...(oidOrNull(s.id) ? { _id: oidOrNull(s.id)! } : {}), name, order: i, outcome: outcome as 'open' | 'won' | 'lost' };
  });
  if (!stages.some(s => s.outcome === 'open')) throw Errors.BadRequest('Keep at least one open stage');
  if (new Set(stages.map(s => s.name.toLowerCase())).size !== stages.length) throw Errors.BadRequest('Stage names must be different');
  return stages;
}

router.post('/pipelines', settingsOnly, asyncHandler(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) throw Errors.BadRequest('Pipeline name is required');
  const p = await Pipeline.create({ clinicId: cid(req), name, status: 'active', stages: req.body.stages ? readStages(req.body.stages) : DEFAULT_STAGES });
  res.status(201).json({ success: true, data: { id: String(p._id) } });
}));

router.put('/pipelines/:id', settingsOnly, asyncHandler(async (req, res) => {
  const p = await Pipeline.findOne({ _id: req.params.id, clinicId: cid(req) });
  if (!p) throw Errors.NotFound('Pipeline not found');
  const before = p.toObject();
  if (req.body.name !== undefined) { const n = String(req.body.name).trim(); if (!n) throw Errors.BadRequest('Pipeline name is required'); p.name = n; }
  if (req.body.stages !== undefined) {
    const stages = readStages(req.body.stages);
    const kept = new Set(stages.filter(s => '_id' in s).map(s => String((s as { _id: Types.ObjectId })._id)));
    const removed = p.stages.filter(s => !kept.has(String(s._id))).map(s => s._id);
    if (removed.length && await Opportunity.exists({ clinicId: cid(req), pipelineId: p._id, stageId: { $in: removed }, status: 'open' })) {
      throw Errors.BadRequest('Move the open leads out of a stage before deleting it');
    }
    p.set('stages', stages);
  }
  await p.save();
  await auditLog(req, 'pipeline.update', 'Pipeline', p._id, before, p.toObject());
  res.json({ success: true, data: { id: String(p._id) } });
}));

// ── Board ────────────────────────────────────────────────────────────────────

router.get('/board', asyncHandler(async (req, res) => {
  const pipeline = req.query.pipelineId ? await Pipeline.findOne({ _id: oidOrNull(req.query.pipelineId), clinicId: cid(req) }).lean() : (await ensureDefaultPipeline(req.user!.clinicId)).toObject();
  if (!pipeline) throw Errors.NotFound('Pipeline not found');
  const filter: Record<string, unknown> = { clinicId: cid(req), pipelineId: pipeline._id };
  // Open cards always; closed ones from the last 30 days so Won/Lost columns stay short.
  filter.$or = [{ status: 'open' }, { closedAt: { $gte: new Date(Date.now() - 30 * 86400000) } }];
  if (req.query.assignee === 'me') filter.assignedUserId = new Types.ObjectId(req.user!.id);
  else if (oidOrNull(req.query.assignee)) filter.assignedUserId = oidOrNull(req.query.assignee);
  const opps = await Opportunity.find(filter).sort({ openedAt: -1 }).limit(500).lean();
  const [patients, users] = await Promise.all([
    Patient.find({ _id: { $in: opps.map(o => o.patientId) } }).select('firstName lastName email phone leadSource utm').lean(),
    tenantContext.bypass(() => User.find({ _id: { $in: opps.map(o => o.assignedUserId).filter(Boolean) } }).select('fullName email').lean()),
  ]);
  const pById = new Map(patients.map(p => [String(p._id), p]));
  const uById = new Map(users.map(u => [String(u._id), u.fullName || u.email]));
  const firstOpen = [...pipeline.stages].sort((a, b) => a.order - b.order).find(s => s.outcome === 'open');
  const cards = opps.map(o => {
    const p = pById.get(String(o.patientId));
    return {
      id: String(o._id), title: o.title, status: o.status, stageId: String(o.stageId || firstOpen?._id || ''), patientId: String(o.patientId),
      name: p ? `${p.firstName} ${p.lastName}`.replace(/ -$/, '').trim() : 'Unknown', email: p?.email || null, phone: p?.phone || null,
      source: o.source || p?.leadSource || null, campaign: p?.utm?.campaign || null, valueCents: o.estimatedValueCents || 0,
      openedAt: o.openedAt, firstContactAt: o.firstContactAt, closedAt: o.closedAt, lostReason: o.lostReason,
      assignedUserId: o.assignedUserId ? String(o.assignedUserId) : null, assignedName: o.assignedUserId ? uById.get(String(o.assignedUserId)) || 'Removed user' : null,
    };
  });
  res.json({ success: true, data: {
    pipeline: { id: String(pipeline._id), name: pipeline.name, stages: [...pipeline.stages].sort((a, b) => a.order - b.order).map(s => ({ id: String(s._id), name: s.name, outcome: s.outcome })) },
    cards,
  } });
}));

router.get('/stats', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await leadStats(req.user!.clinicId, getDateRange(req)) });
}));

/** Add a lead by hand (phone call, walk-in). */
router.post('/', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const input = { firstName: b.firstName, lastName: b.lastName, email: b.email, phone: b.phone, message: b.message, leadSource: b.leadSource, interest: b.interest, consent: b.consent };
  const problem = validateLead(input);
  if (problem) throw Errors.BadRequest(problem);
  const result = await intakeLead(req.user!.clinicId, input, { channel: 'manual', pipelineId: b.pipelineId || null, stageId: b.stageId || null, assignedUserId: b.assignedUserId || null, actorUserId: req.user!.id });
  res.status(201).json({ success: true, data: result });
}));

/** Move, assign, value, win or lose a lead. Losing needs a reason. */
router.patch('/:id', asyncHandler(async (req, res) => {
  const opp = await Opportunity.findOne({ _id: oidOrNull(req.params.id), clinicId: cid(req) });
  if (!opp) throw Errors.NotFound('Lead not found');
  const before = opp.toObject();
  const pipeline = await Pipeline.findOne({ _id: opp.pipelineId, clinicId: cid(req) }).lean();
  const b = req.body || {};

  if (b.stageId !== undefined) {
    const stage = pipeline?.stages.find(s => String(s._id) === String(b.stageId));
    if (!stage) throw Errors.BadRequest('Stage not found in this pipeline');
    if (stage.outcome === 'lost') {
      const reason = String(b.lostReason || '').trim();
      if (!reason) throw Errors.BadRequest('Choose a reason when marking a lead as lost');
      if (reason.length > 80) throw Errors.BadRequest('Lost reason is too long');
      opp.lostReason = reason;
      opp.lostNote = b.lostNote ? String(b.lostNote).slice(0, 1000) : null;
      opp.status = 'lost';
      opp.closedAt = new Date();
    } else if (stage.outcome === 'won') {
      opp.status = 'won'; opp.closedAt = new Date(); opp.lostReason = null; opp.lostNote = null;
    } else {
      opp.status = 'open'; opp.closedAt = null; opp.lostReason = null; opp.lostNote = null;
    }
    opp.stageId = stage._id;
  }
  if (b.assignedUserId !== undefined) {
    const uid = b.assignedUserId === null || b.assignedUserId === '' ? null : oidOrNull(b.assignedUserId);
    if (b.assignedUserId && !uid) throw Errors.BadRequest('Invalid assignee');
    if (uid && !(await tenantContext.bypass(() => User.exists({ _id: uid, clinicId: cid(req), isActive: true })))) throw Errors.BadRequest('Assignee is not an active user of this clinic');
    const changed = String(uid || '') !== String(opp.assignedUserId || '');
    opp.assignedUserId = uid; opp.assignedAt = uid ? new Date() : null;
    if (changed && uid && String(uid) !== req.user!.id) {
      notifyLater({ clinicId: req.user!.clinicId, kind: 'lead.assigned', userIds: [uid], email: true, title: `Lead assigned to you: ${opp.title}`, body: 'A lead was assigned to you. Contact them soon: speed matters.', link: `/dashboard/leads?lead=${opp._id}`, actionLabel: 'Open lead' });
    }
  }
  if (b.title !== undefined) { const t = String(b.title).trim(); if (!t) throw Errors.BadRequest('Title is required'); opp.title = t.slice(0, 200); }
  const value = readMoneyInput(b, { cents: 'estimatedValueCents', dollars: 'estimatedValue' }, 'value');
  if (value !== undefined) { if (value < 0) throw Errors.BadRequest('Value must be zero or more'); opp.estimatedValueCents = value; }
  await opp.save();
  await auditLog(req, 'lead.update', 'Opportunity', opp._id, before, opp.toObject());
  res.json({ success: true, data: { id: String(opp._id), status: opp.status, stageId: String(opp.stageId), firstContactAt: opp.firstContactAt } });
}));

/** Log a contact attempt; the first one stops the speed-to-lead clock. */
router.post('/:id/contact', asyncHandler(async (req, res) => {
  const opp = await Opportunity.findOne({ _id: oidOrNull(req.params.id), clinicId: cid(req) });
  if (!opp) throw Errors.NotFound('Lead not found');
  const kind = String(req.body.kind || 'call');
  if (!['call', 'sms', 'email', 'whatsapp'].includes(kind)) throw Errors.BadRequest('kind must be call, sms, email or whatsapp');
  const now = new Date();
  await PatientActivity.create({ clinicId: cid(req), patientId: opp.patientId, kind: kind as 'call', direction: 'outbound', subject: null, body: String(req.body.note || '').slice(0, 2000) || `${kind[0].toUpperCase()}${kind.slice(1)} attempt`, authorUserId: new Types.ObjectId(req.user!.id), occurredAt: now });
  await markFirstContact(req.user!.clinicId, opp.patientId, now);
  // Move "New lead" cards to the next open stage automatically.
  const pipeline = await Pipeline.findOne({ _id: opp.pipelineId, clinicId: cid(req) }).lean();
  const open = pipeline ? [...pipeline.stages].sort((a, b) => a.order - b.order).filter(s => s.outcome === 'open') : [];
  if (open.length > 1 && String(opp.stageId) === String(open[0]._id) && opp.status === 'open') await Opportunity.updateOne({ _id: opp._id }, { $set: { stageId: open[1]._id } });
  const fresh = await Opportunity.findById(opp._id).lean();
  res.status(201).json({ success: true, data: { id: String(opp._id), firstContactAt: fresh?.firstContactAt, stageId: String(fresh?.stageId) } });
}));

// ── Lead forms ───────────────────────────────────────────────────────────────

const formView = (f: Record<string, any>, withSecret = false) => ({
  id: String(f._id), name: f.name, publicKey: f.publicKey, ...(withSecret ? { secret: f.secret } : {}), isActive: f.isActive, leadSource: f.leadSource,
  pipelineId: f.pipelineId ? String(f.pipelineId) : null, stageId: f.stageId ? String(f.stageId) : null, assignment: f.assignment,
  assigneeIds: (f.assigneeIds || []).map(String), allowedOrigins: f.allowedOrigins || [], redirectUrl: f.redirectUrl, successMessage: f.successMessage,
  submissions: f.submissions || 0, lastSubmissionAt: f.lastSubmissionAt,
});

function readForm(b: Record<string, any>) {
  const out: Record<string, unknown> = {};
  if (b.name !== undefined) { const n = String(b.name).trim(); if (!n) throw Errors.BadRequest('Form name is required'); out.name = n.slice(0, 120); }
  if (b.isActive !== undefined) out.isActive = Boolean(b.isActive);
  if (b.leadSource !== undefined) out.leadSource = String(b.leadSource || '').trim().slice(0, 80) || null;
  if (b.pipelineId !== undefined) out.pipelineId = oidOrNull(b.pipelineId);
  if (b.stageId !== undefined) out.stageId = oidOrNull(b.stageId);
  if (b.assignment !== undefined) { if (!(ASSIGNMENT_STRATEGIES as readonly string[]).includes(b.assignment)) throw Errors.BadRequest('Unknown assignment'); out.assignment = b.assignment; }
  if (b.assigneeIds !== undefined) out.assigneeIds = (Array.isArray(b.assigneeIds) ? b.assigneeIds : []).map(oidOrNull).filter(Boolean);
  if (b.allowedOrigins !== undefined) {
    const list = (Array.isArray(b.allowedOrigins) ? b.allowedOrigins : String(b.allowedOrigins).split(/[\s,]+/)).map((o: string) => String(o).trim().replace(/\/$/, '')).filter(Boolean);
    for (const o of list) if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o)) throw Errors.BadRequest(`"${o}" is not a website origin like https://example.com`);
    out.allowedOrigins = list;
  }
  if (b.redirectUrl !== undefined) { const u = String(b.redirectUrl || '').trim(); if (u && !/^https?:\/\//.test(u)) throw Errors.BadRequest('Redirect must be a full https:// address'); out.redirectUrl = u || null; }
  if (b.successMessage !== undefined) out.successMessage = String(b.successMessage || '').slice(0, 300) || 'Thanks! We will be in touch shortly.';
  return out;
}

router.get('/forms', asyncHandler(async (req, res) => {
  const forms = await LeadForm.find({ clinicId: cid(req) }).sort({ createdAt: 1 }).lean();
  res.json({ success: true, data: forms.map(f => formView(f)) });
}));

router.post('/forms', settingsOnly, asyncHandler(async (req, res) => {
  const f = await LeadForm.create({ clinicId: cid(req), name: 'Website form', ...readForm(req.body || {}) });
  await auditLog(req, 'leadform.create', 'LeadForm', f._id, null, { name: f.name });
  const full = await LeadForm.findById(f._id).select('+secret').lean();
  res.status(201).json({ success: true, data: formView(full!, true) });
}));

router.get('/forms/:id/secret', settingsOnly, asyncHandler(async (req, res) => {
  const f = await LeadForm.findOne({ _id: oidOrNull(req.params.id), clinicId: cid(req) }).select('+secret').lean();
  if (!f) throw Errors.NotFound('Form not found');
  res.json({ success: true, data: { secret: f.secret } });
}));

router.put('/forms/:id', settingsOnly, asyncHandler(async (req, res) => {
  const update = readForm(req.body || {});
  if (req.body.rotate === 'publicKey') update.publicKey = newPublicKey();
  if (req.body.rotate === 'secret') update.secret = newSecret();
  const f = await LeadForm.findOneAndUpdate({ _id: oidOrNull(req.params.id), clinicId: cid(req) }, { $set: update }, { returnDocument: 'after' }).select('+secret').lean();
  if (!f) throw Errors.NotFound('Form not found');
  await auditLog(req, 'leadform.update', 'LeadForm', f._id, null, { ...update, secret: update.secret ? '[rotated]' : undefined });
  res.json({ success: true, data: formView(f, Boolean(req.body.rotate === 'secret')) });
}));

router.delete('/forms/:id', settingsOnly, asyncHandler(async (req, res) => {
  const f = await LeadForm.findOneAndDelete({ _id: oidOrNull(req.params.id), clinicId: cid(req) }).lean();
  if (!f) throw Errors.NotFound('Form not found');
  await auditLog(req, 'leadform.delete', 'LeadForm', f._id, { name: f.name }, null);
  res.json({ success: true, data: { id: String(f._id) } });
}));

export default router;
