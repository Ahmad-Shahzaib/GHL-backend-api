import { Router, Request } from 'express';
import { Types } from 'mongoose';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { Appointment, Membership, MembershipPlan, PackagePlan, Patient, PatientPackage } from '../models';
import { MoneyError, readMoneyInput } from '../utils/money';
import { createInvoice } from '../services/invoiceService';
import { addInterval, runMembershipBilling } from '../services/membershipService';
import { requirePermission } from '../middleware/auth';

const present = (d: any) => ({ ...(d.toObject ? d.toObject() : d), id: String(d._id) });
const price = (body: any): number => {
  try { const v = readMoneyInput(body, { cents: 'priceCents', dollars: 'price' }, 'Price'); if (v === undefined || v < 0) throw Errors.BadRequest('Price is required'); return v; }
  catch (e) { if (e instanceof MoneyError) throw Errors.BadRequest(e.message); throw e; }
};
const oid = (id: unknown, label: string) => { if (!id || !Types.ObjectId.isValid(String(id))) throw Errors.BadRequest(`Invalid ${label}`); return new Types.ObjectId(String(id)); };

// ═════════════════════════════ Session packages ═════════════════════════════
export const packagesRouter = Router();

packagesRouter.get('/plans', asyncHandler(async (_req, res) => {
  res.json({ success: true, data: (await PackagePlan.find({}).sort({ name: 1 }).lean()).map(present) });
}));

packagesRouter.post('/plans', asyncHandler(async (req, res) => {
  const name = String(req.body.name || '').trim();
  const sessions = Number(req.body.sessions);
  if (!name) throw Errors.BadRequest('Name is required');
  if (!Number.isInteger(sessions) || sessions < 1 || sessions > 200) throw Errors.BadRequest('Sessions must be a whole number between 1 and 200');
  const validDays = req.body.validDays ? Number(req.body.validDays) : null;
  if (validDays !== null && (!Number.isInteger(validDays) || validDays < 1)) throw Errors.BadRequest('Valid days must be a whole number');
  if (await PackagePlan.exists({ name })) throw Errors.BadRequest('A package with this name already exists');
  const row = await PackagePlan.create({ clinicId: req.user!.clinicId, name, sessions, priceCents: price(req.body), validDays, treatmentId: req.body.treatmentId ? oid(req.body.treatmentId, 'treatmentId') : null });
  res.status(201).json({ success: true, data: present(row) });
}));

packagesRouter.put('/plans/:id', asyncHandler(async (req, res) => {
  const update: Record<string, unknown> = {};
  if (req.body.name !== undefined) update.name = String(req.body.name).trim();
  if (req.body.active !== undefined) update.active = Boolean(req.body.active);
  if (req.body.priceCents !== undefined || req.body.price !== undefined) update.priceCents = price(req.body);
  const row = await PackagePlan.findByIdAndUpdate(req.params.id, { $set: update }, { new: true, runValidators: true }).lean();
  if (!row) throw Errors.NotFound('Package not found');
  res.json({ success: true, data: present(row) });
}));

/** Sell a package: creates the patient's package and an invoice for it. */
packagesRouter.post('/sell', asyncHandler(async (req: Request, res) => {
  const plan = await PackagePlan.findOne({ _id: oid(req.body.planId, 'planId'), active: true });
  if (!plan) throw Errors.NotFound('Package not found');
  const patient = await Patient.findOne({ _id: oid(req.body.patientId, 'patientId'), deletedAt: null }).select('_id').lean();
  if (!patient) throw Errors.NotFound('Patient not found');
  const invoice = await createInvoice(req.user!.clinicId, req.user!.id, {
    patientId: String(patient._id), lineItems: [{ treatmentId: plan.treatmentId ? String(plan.treatmentId) : undefined, description: `${plan.name} (${plan.sessions} sessions)`, quantity: 1, unitPriceCents: plan.priceCents }],
  });
  const now = new Date();
  const pkg = await PatientPackage.create({
    clinicId: req.user!.clinicId, patientId: patient._id, planId: plan._id, name: plan.name, treatmentId: plan.treatmentId, sessionsTotal: plan.sessions, priceCents: plan.priceCents,
    invoiceId: invoice._id, purchasedAt: now, expiresAt: plan.validDays ? new Date(now.getTime() + plan.validDays * 86_400_000) : null,
  });
  res.status(201).json({ success: true, data: { package: present(pkg), invoice: present(invoice) } });
}));

packagesRouter.get('/patient/:patientId', asyncHandler(async (req, res) => {
  res.json({ success: true, data: (await PatientPackage.find({ patientId: oid(req.params.patientId, 'patientId') }).sort({ purchasedAt: -1 }).lean()).map(present) });
}));

packagesRouter.get('/', asyncHandler(async (req, res) => {
  const filter: Record<string, unknown> = {};
  if (req.query.status) filter.status = String(req.query.status);
  const rows = await PatientPackage.find(filter).sort({ purchasedAt: -1 }).limit(Math.min(Number(req.query.limit) || 100, 300)).populate('patientId', 'firstName lastName').lean();
  res.json({ success: true, data: rows.map(r => ({ ...r, id: String(r._id), sessionsLeft: r.sessionsTotal - r.sessionsUsed })) });
}));

/** Use one session. The decrement is a single conditional update, so two clicks can never use the same last session twice. */
packagesRouter.post('/:id/redeem', asyncHandler(async (req: Request, res) => {
  const id = oid(req.params.id, 'package id');
  const appointmentId = req.body.appointmentId ? oid(req.body.appointmentId, 'appointmentId') : null;
  if (appointmentId) {
    const appt = await Appointment.findOne({ _id: appointmentId }).select('patientId').lean();
    const pkg = await PatientPackage.findById(id).select('patientId redemptions').lean();
    if (!appt || !pkg) throw Errors.NotFound('Package or appointment not found');
    if (String(appt.patientId) !== String(pkg.patientId)) throw Errors.BadRequest('That appointment belongs to a different patient');
    if (pkg.redemptions?.some(r => String(r.appointmentId) === String(appointmentId))) throw Errors.BadRequest('This appointment already used a session');
  }
  const now = new Date();
  const updated = await PatientPackage.findOneAndUpdate(
    { _id: id, status: 'active', $expr: { $lt: ['$sessionsUsed', '$sessionsTotal'] }, $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
    { $inc: { sessionsUsed: 1 }, $push: { redemptions: { at: now, appointmentId, byUserId: req.user!.id, note: req.body.note ? String(req.body.note).slice(0, 200) : null } } },
    { returnDocument: 'after' },
  );
  if (!updated) {
    const pkg = await PatientPackage.findById(id).lean();
    if (!pkg) throw Errors.NotFound('Package not found');
    throw Errors.BadRequest(pkg.status === 'exhausted' || pkg.sessionsUsed >= pkg.sessionsTotal ? 'No sessions left on this package' : `This package is ${pkg.status}`);
  }
  if (updated.sessionsUsed >= updated.sessionsTotal) { updated.status = 'exhausted'; await updated.save(); }
  res.json({ success: true, data: { ...present(updated), sessionsLeft: updated.sessionsTotal - updated.sessionsUsed } });
}));

packagesRouter.post('/:id/cancel', asyncHandler(async (req, res) => {
  const row = await PatientPackage.findOneAndUpdate({ _id: oid(req.params.id, 'package id'), status: 'active' }, { $set: { status: 'cancelled' } }, { new: true }).lean();
  if (!row) throw Errors.NotFound('Active package not found');
  res.json({ success: true, data: present(row) });
}));

// ═════════════════════════════ Memberships ═════════════════════════════
export const membershipsRouter = Router();

membershipsRouter.get('/plans', asyncHandler(async (_req, res) => {
  res.json({ success: true, data: (await MembershipPlan.find({}).sort({ name: 1 }).lean()).map(present) });
}));

membershipsRouter.post('/plans', asyncHandler(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) throw Errors.BadRequest('Name is required');
  const interval = String(req.body.interval || 'month');
  if (!['month', 'year'].includes(interval)) throw Errors.BadRequest('Interval must be month or year');
  if (await MembershipPlan.exists({ name })) throw Errors.BadRequest('A membership with this name already exists');
  const row = await MembershipPlan.create({ clinicId: req.user!.clinicId, name, interval: interval as 'month' | 'year', priceCents: price(req.body), description: req.body.description || null });
  res.status(201).json({ success: true, data: present(row) });
}));

membershipsRouter.put('/plans/:id', asyncHandler(async (req, res) => {
  const update: Record<string, unknown> = {};
  if (req.body.name !== undefined) update.name = String(req.body.name).trim();
  if (req.body.active !== undefined) update.active = Boolean(req.body.active);
  if (req.body.priceCents !== undefined || req.body.price !== undefined) update.priceCents = price(req.body); // existing members keep the price they signed up at
  const row = await MembershipPlan.findByIdAndUpdate(req.params.id, { $set: update }, { new: true, runValidators: true }).lean();
  if (!row) throw Errors.NotFound('Membership not found');
  res.json({ success: true, data: present(row) });
}));

membershipsRouter.get('/', asyncHandler(async (req, res) => {
  const filter: Record<string, unknown> = {};
  if (req.query.status) filter.status = String(req.query.status);
  if (req.query.patientId) filter.patientId = oid(req.query.patientId, 'patientId');
  const rows = await Membership.find(filter).sort({ createdAt: -1 }).limit(300).populate('patientId', 'firstName lastName').lean();
  res.json({ success: true, data: rows.map(r => ({ ...r, id: String(r._id) })) });
}));

membershipsRouter.post('/', asyncHandler(async (req: Request, res) => {
  const plan = await MembershipPlan.findOne({ _id: oid(req.body.planId, 'planId'), active: true });
  if (!plan) throw Errors.NotFound('Membership not found');
  const patient = await Patient.findOne({ _id: oid(req.body.patientId, 'patientId'), deletedAt: null }).select('_id').lean();
  if (!patient) throw Errors.NotFound('Patient not found');
  if (await Membership.exists({ patientId: patient._id, planId: plan._id, status: { $in: ['active', 'paused', 'past_due'] } })) throw Errors.BadRequest('This patient already has this membership');
  const startedAt = req.body.startedAt ? new Date(req.body.startedAt) : new Date();
  if (isNaN(+startedAt)) throw Errors.BadRequest('Invalid start date');
  const row = await Membership.create({ clinicId: req.user!.clinicId, patientId: patient._id, planId: plan._id, name: plan.name, priceCents: plan.priceCents, interval: plan.interval, startedAt, nextBillingAt: startedAt });
  const billed = await runMembershipBilling(req.user!.clinicId); // bills the first period right away when it starts today or earlier
  res.status(201).json({ success: true, data: { membership: present((await Membership.findById(row._id))!), billing: billed } });
}));

for (const [action, from, to] of [['pause', ['active', 'past_due'], 'paused'], ['resume', ['paused'], 'active'], ['cancel', ['active', 'paused', 'past_due'], 'cancelled']] as const) {
  membershipsRouter.post(`/:id/${action}`, asyncHandler(async (req, res) => {
    const set: Record<string, unknown> = { status: to };
    if (action === 'cancel') set.cancelledAt = new Date();
    if (action === 'resume') { const m = await Membership.findById(req.params.id).lean(); if (m && m.nextBillingAt < new Date()) set.nextBillingAt = addInterval(new Date(), m.interval, 0); } // do not bill the paused months
    const row = await Membership.findOneAndUpdate({ _id: oid(req.params.id, 'membership id'), status: { $in: [...from] } }, { $set: set }, { new: true }).lean();
    if (!row) throw Errors.NotFound(`Membership cannot be ${action === 'cancel' ? 'cancelled' : action + 'd'} right now`);
    res.json({ success: true, data: present(row) });
  }));
}

/** Run billing now (normally hourly). Needs settings access. */
membershipsRouter.post('/run-billing', requirePermission('settings'), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await runMembershipBilling(req.user!.clinicId) });
}));

