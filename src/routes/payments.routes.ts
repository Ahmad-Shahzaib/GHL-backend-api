import { toCents } from '../utils/money';
import { Router, Request, Response } from 'express';
import { Payment } from '../models';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { authenticate } from '../middleware/auth';
import { getDateRange } from '../utils/dateRange';
import { randomUUID } from 'node:crypto';

const router = Router();
router.use(authenticate);
router.get('/', asyncHandler(async (req: Request, res: Response) => { const range=getDateRange(req); const rows=await Payment.find({paidAt:{$gte:range.start,$lte:range.end}}).sort({paidAt:-1}).limit(Math.min(Number(req.query.limit)||200,500)).populate('patientId','firstName lastName').populate('treatmentId','name').lean(); res.json({success:true,data:rows}); }));
router.post('/', asyncHandler(async (req: Request, res: Response) => { const amount=Number(req.body.amount); if(!req.body.patientId||!Number.isFinite(amount)||amount<0) throw Errors.BadRequest('patientId and a valid amount are required'); const row=await Payment.create({clinicId:req.user!.clinicId,patientId:req.body.patientId,appointmentId:req.body.appointmentId||null,treatmentId:req.body.treatmentId||null,amountCents:toCents(req.body.amount),currency:String(req.body.currency||'USD').toUpperCase(),paidAt:new Date(req.body.paidAt||Date.now()),method:req.body.method||'card',status:req.body.status||'succeeded',processor:'manual',processorPaymentId:req.body.externalId||`manual:${randomUUID()}`}); res.status(201).json({success:true,data:row}); }));
router.put('/:id', asyncHandler(async (req: Request, res: Response) => { const update:any={}; for(const key of ['method','status','currency','patientId','appointmentId','treatmentId']) if(req.body[key]!==undefined) update[key]=req.body[key]; if(req.body.amount!==undefined) update.amountCents=toCents(req.body.amount); if(req.body.paidAt) update.paidAt=new Date(req.body.paidAt); const row=await Payment.findByIdAndUpdate(req.params.id,{$set:update},{new:true,runValidators:true}).lean(); if(!row) throw Errors.NotFound('Payment not found'); res.json({success:true,data:row}); }));
router.delete('/:id', asyncHandler(async (req: Request, res: Response) => { const row=await Payment.findByIdAndDelete(req.params.id); if(!row) throw Errors.NotFound('Payment not found'); res.json({success:true,data:{id:req.params.id,deleted:true}}); }));
export default router;
