import { toCents } from '../utils/money';
import { Types } from 'mongoose';
import { Patient } from '../models';
import { centsRange, dateRange, listMeta, objectIdParam, oneOf, parseList, searchFilter } from '../utils/listQuery';
import { Router, Request, Response } from 'express';
import { Payment } from '../models';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { authenticate } from '../middleware/auth';
import { getDateRange } from '../utils/dateRange';
import { randomUUID } from 'node:crypto';

const router = Router();
router.use(authenticate);
/** Payments list: paged, sortable, filterable (patient search, method, status, processor, type, date, amount). */
router.get('/', asyncHandler(async (req: Request, res: Response) => {
  const list = parseList(req, { sortable: { paidAt: 'paidAt', amount: 'amountCents', createdAt: 'createdAt' }, defaultSort: '-paidAt', defaultLimit: 25, maxLimit: 500 });
  const filter: Record<string, unknown> = {};
  const paid = req.query.from || req.query.to ? dateRange(req.query.from, req.query.to) : req.query.startDate || req.query.endDate ? (() => { const r = getDateRange(req); return { $gte: r.start, $lte: r.end }; })() : null;
  if (paid) filter.paidAt = paid;
  const method = oneOf(req.query.method, ['card', 'cash', 'bank_transfer', 'financing', 'other'], 'method'); if (method) filter.method = { $in: method };
  const status = oneOf(req.query.status, ['pending', 'succeeded', 'failed', 'refunded', 'partially_refunded'], 'status'); if (status) filter.status = { $in: status };
  const processor = oneOf(req.query.processor, ['stripe', 'manual', 'ghl', 'square', 'clover', 'other'], 'processor'); if (processor) filter.processor = { $in: processor };
  const kind = oneOf(req.query.kind, ['payment', 'refund'], 'type'); if (kind) filter.kind = { $in: kind };
  const amount = centsRange(req.query.minAmount, req.query.maxAmount); if (amount) filter.amountCents = amount;
  const patientId = objectIdParam(req.query.patientId, 'patient'); if (patientId) filter.patientId = patientId;
  if (req.query.unmatched === 'true') filter.unmatched = true;
  const search = searchFilter(req.query.q, ['firstName', 'lastName', 'email', 'phone']);
  if (search) {
    const ids = (await Patient.find({ deletedAt: null, ...search }).select('_id').limit(500).lean()).map(p => p._id);
    filter.patientId = patientId ? patientId : { $in: ids };
  }
  const [rows, total, sums] = await Promise.all([
    Payment.find(filter).sort(list.sort).skip(list.skip).limit(list.limit).populate('patientId', 'firstName lastName').populate('treatmentId', 'name').lean(),
    Payment.countDocuments(filter),
    Payment.aggregate([{ $match: { ...filter, clinicId: new Types.ObjectId(req.user!.clinicId) } }, { $group: { _id: null, cents: { $sum: { $cond: [{ $eq: ['$status', 'succeeded'] }, '$amountCents', 0] } } } }]),
  ]);
  res.json({ success: true, data: rows, meta: { ...listMeta(total, list), totalCents: sums[0]?.cents || 0 } });
}));
router.post('/', asyncHandler(async (req: Request, res: Response) => { const amount=Number(req.body.amount); if(!req.body.patientId||!Number.isFinite(amount)||amount<0) throw Errors.BadRequest('patientId and a valid amount are required'); const row=await Payment.create({clinicId:req.user!.clinicId,patientId:req.body.patientId,appointmentId:req.body.appointmentId||null,treatmentId:req.body.treatmentId||null,amountCents:toCents(req.body.amount),currency:String(req.body.currency||'USD').toUpperCase(),paidAt:new Date(req.body.paidAt||Date.now()),method:req.body.method||'card',status:req.body.status||'succeeded',processor:'manual',processorPaymentId:req.body.externalId||`manual:${randomUUID()}`}); res.status(201).json({success:true,data:row}); }));
router.put('/:id', asyncHandler(async (req: Request, res: Response) => { const update:any={}; for(const key of ['method','status','currency','patientId','appointmentId','treatmentId']) if(req.body[key]!==undefined) update[key]=req.body[key]; if(req.body.amount!==undefined) update.amountCents=toCents(req.body.amount); if(req.body.paidAt) update.paidAt=new Date(req.body.paidAt); const row=await Payment.findByIdAndUpdate(req.params.id,{$set:update},{new:true,runValidators:true}).lean(); if(!row) throw Errors.NotFound('Payment not found'); res.json({success:true,data:row}); }));
router.delete('/:id', asyncHandler(async (req: Request, res: Response) => { const row=await Payment.findByIdAndDelete(req.params.id); if(!row) throw Errors.NotFound('Payment not found'); res.json({success:true,data:{id:req.params.id,deleted:true}}); }));
export default router;
