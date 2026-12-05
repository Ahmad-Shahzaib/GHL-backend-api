import { centsRange, dateRange, escapeRegex, listMeta, objectIdParam, oneOf, parseList, searchFilter } from '../utils/listQuery';
import { Router, Request } from 'express';
import { Types } from 'mongoose';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { requirePermission } from '../middleware/auth';
import { Invoice, Patient, Payment } from '../models';
import { MoneyError, readMoneyInput } from '../utils/money';
import { createInvoice, issueInvoice, recordPayment, refundInvoice, setFinancing, voidInvoice } from '../services/invoiceService';
import { auditLog } from '../services/auditService';

const router = Router();
const removal = requirePermission('payments.delete'); // refunds and voids are sensitive

const amount = (body: any, label: string): number => {
  try {
    const v = readMoneyInput(body, { cents: 'amountCents', dollars: 'amount' }, label);
    if (v === undefined) throw Errors.BadRequest(`${label} is required`);
    return v;
  } catch (e) { if (e instanceof MoneyError) throw Errors.BadRequest(e.message); throw e; }
};
const load = async (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw Errors.NotFound('Invoice not found');
  const inv = await Invoice.findById(id);
  if (!inv) throw Errors.NotFound('Invoice not found');
  return inv;
};
const present = (i: any) => ({ ...(i.toObject ? i.toObject() : i), id: String(i._id) });

router.get('/', asyncHandler(async (req: Request, res) => {
  const list = parseList(req, { sortable: { createdAt: 'createdAt', dueAt: 'dueAt', total: 'totalCents', balance: 'balanceCents', number: 'number' }, defaultSort: '-createdAt', defaultLimit: 25, maxLimit: 200 });
  const filter: Record<string, any> = {};
  const status = oneOf(req.query.status, ['draft', 'open', 'partially_paid', 'paid', 'refunded', 'void'], 'status'); if (status) filter.status = { $in: status };
  const patientId = objectIdParam(req.query.patientId, 'patientId'); if (patientId) filter.patientId = patientId;
  if (req.query.overdue === 'true') { filter.status = { $in: ['open', 'partially_paid'] }; filter.dueAt = { $lt: new Date() }; }
  const created = dateRange(req.query.from, req.query.to); if (created) filter.createdAt = created;
  const total = centsRange(req.query.minTotal, req.query.maxTotal); if (total) filter.totalCents = total;
  if (req.query.financing === 'true') filter['financing.provider'] = { $ne: null };
  const text = String(req.query.q || '').trim();
  if (text) {
    // Invoice number, or the patient's name / email.
    const byPatient = searchFilter(text, ['firstName', 'lastName', 'email']);
    const ids = (await Patient.find({ deletedAt: null, ...byPatient }).select('_id').limit(500).lean()).map(p => p._id);
    filter.$or = [{ number: { $regex: escapeRegex(text), $options: 'i' } }, { patientId: { $in: ids } }];
  }
  const [rows, count] = await Promise.all([
    // The list never needs line items: the detail view loads them.
    Invoice.find(filter).sort(list.sort).skip(list.skip).limit(list.limit).select('-lineItems -notes').populate('patientId', 'firstName lastName email').lean(),
    Invoice.countDocuments(filter),
  ]);
  res.json({ success: true, data: rows.map(r => ({ ...r, id: String(r._id) })), meta: listMeta(count, list) });
}));

/** Money still owed, and how much of it is overdue. */
router.get('/summary', asyncHandler(async (req, res) => {
  const [row] = await Invoice.aggregate([
    { $match: { clinicId: new Types.ObjectId(req.user!.clinicId), status: { $in: ['open', 'partially_paid'] } } },
    { $group: { _id: null, outstandingCents: { $sum: '$balanceCents' }, openCount: { $sum: 1 }, overdueCents: { $sum: { $cond: [{ $and: [{ $ne: ['$dueAt', null] }, { $lt: ['$dueAt', new Date()] }] }, '$balanceCents', 0] } } } },
  ]);
  res.json({ success: true, data: { outstandingCents: row?.outstandingCents || 0, overdueCents: row?.overdueCents || 0, openCount: row?.openCount || 0 } });
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const inv = await load(req.params.id);
  const [patient, payments] = await Promise.all([Patient.findById(inv.patientId).select('firstName lastName email phone').lean(), Payment.find({ invoiceId: inv._id }).sort({ paidAt: 1 }).lean()]);
  res.json({ success: true, data: { ...present(inv), patient, payments: payments.map(p => ({ ...p, id: String(p._id) })) } });
}));

router.post('/', asyncHandler(async (req, res) => {
  if (!req.body.patientId || !Types.ObjectId.isValid(req.body.patientId)) throw Errors.BadRequest('patientId is required');
  const inv = await createInvoice(req.user!.clinicId, req.user!.id, req.body);
  res.status(201).json({ success: true, data: present(inv) });
}));

router.post('/:id/issue', asyncHandler(async (req, res) => {
  res.json({ success: true, data: present(await issueInvoice(await load(req.params.id))) });
}));

router.post('/:id/payments', asyncHandler(async (req, res) => {
  const inv = await load(req.params.id);
  const result = await recordPayment(inv, { amountCents: amount(req.body, 'Payment amount'), method: String(req.body.method || 'cash'), paidAt: req.body.paidAt ? new Date(req.body.paidAt) : undefined }, req.user!.id);
  res.status(201).json({ success: true, data: { payment: { ...result.payment.toObject(), id: String(result.payment._id) }, invoice: present(result.invoice) } });
}));

router.post('/:id/refunds', removal, asyncHandler(async (req, res) => {
  const inv = await load(req.params.id);
  const before = present(inv);
  const result = await refundInvoice(inv, { amountCents: amount(req.body, 'Refund amount'), paymentId: req.body.paymentId, reason: req.body.reason ? String(req.body.reason).slice(0, 300) : null }, req.user!.id);
  await auditLog(req, 'invoice.refund', 'Invoice', inv._id, { paidCents: before.paidCents, refundedCents: before.refundedCents, status: before.status }, { refundedCents: result.invoice.refundedCents, status: result.invoice.status, reason: req.body.reason || null });
  res.status(201).json({ success: true, data: { refunds: result.refunds.map(r => ({ ...r.toObject(), id: String(r._id) })), invoice: present(result.invoice) } });
}));

router.post('/:id/void', removal, asyncHandler(async (req, res) => {
  const inv = await load(req.params.id);
  const before = { status: inv.status };
  const voided = await voidInvoice(inv);
  await auditLog(req, 'invoice.void', 'Invoice', inv._id, before, { status: voided.status });
  res.json({ success: true, data: present(voided) });
}));

router.put('/:id/financing', asyncHandler(async (req, res) => {
  const inv = await load(req.params.id);
  const before = { financing: (inv.financing as any)?.toObject ? (inv.financing as any).toObject() : inv.financing };
  const updated = await setFinancing(inv, req.body || {}, req.user!.id);
  await auditLog(req, 'invoice.financing', 'Invoice', inv._id, before, { financing: (updated.financing as any).toObject?.() ?? updated.financing });
  res.json({ success: true, data: present(updated) });
}));

export default router;
