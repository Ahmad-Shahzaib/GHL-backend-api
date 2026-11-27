import { toCents } from '../utils/money';
import { Router } from 'express';
import { getEquipmentRoi } from '../services/equipmentRoiService';
import { getDateRange } from '../utils/dateRange';
import { Equipment } from '../models/Equipment';
import { asyncHandler, Errors } from '../middleware/errorHandler';

const router = Router();
/** purchase_cost (dollars) or purchaseCostCents. Returns undefined when not sent. */
function readPurchaseCost(body: any): number | undefined {
  if (body.purchaseCostCents === undefined && (body.purchase_cost === undefined || body.purchase_cost === '')) return undefined;
  const cents = body.purchaseCostCents !== undefined ? Number(body.purchaseCostCents) : toCents(body.purchase_cost);
  if (!Number.isInteger(cents) || cents < 0) throw Errors.BadRequest('Purchase cost must be zero or more');
  return cents;
}

// GET /api/equipment/roi?startDate&endDate — revenue vs cost per machine (defaults to the last 90 days)
router.get('/roi', asyncHandler(async (req, res) => {
  const range = getDateRange(req, 90);
  res.json({ success: true, data: await getEquipmentRoi(req.user!.clinicId, range), dateRange: { startDate: range.start.toISOString(), endDate: range.end.toISOString() } });
}));
router.get('/', asyncHandler(async (_req, res) => res.json({ success: true, data: await Equipment.find().sort({ createdAt: 1 }).lean() })));
router.post('/', asyncHandler(async (req, res) => { const { name, is_fully_paid = true } = req.body; if (!String(name || '').trim()) throw Errors.BadRequest('Machine name is required'); const monthlyCost = is_fully_paid ? 0 : Number(req.body.monthly_cost || 0); if (!Number.isFinite(monthlyCost) || monthlyCost < 0) throw Errors.BadRequest('monthly_cost must be a positive number'); const data = await Equipment.create({ clinicId: req.user!.clinicId, name: String(name).trim(), is_fully_paid, monthly_cost: monthlyCost, monthlyCostCents: toCents(monthlyCost), ...(readPurchaseCost(req.body) !== undefined ? { purchaseCostCents: readPurchaseCost(req.body) } : {}) }); res.status(201).json({ success: true, data }); }));
router.patch('/:id', asyncHandler(async (req, res) => { const update: Record<string, unknown> = {}; if (req.body.name !== undefined) update.name = String(req.body.name).trim(); if (req.body.is_fully_paid !== undefined) update.is_fully_paid = Boolean(req.body.is_fully_paid); if (req.body.monthly_cost !== undefined || req.body.is_fully_paid === true) { const monthlyCost = req.body.is_fully_paid === true ? 0 : Number(req.body.monthly_cost); if (!Number.isFinite(monthlyCost) || monthlyCost < 0) throw Errors.BadRequest('monthly_cost must be a positive number'); update.monthly_cost = monthlyCost; update.monthlyCostCents = toCents(monthlyCost); } const purchase = readPurchaseCost(req.body); if (purchase !== undefined) update.purchaseCostCents = purchase; const data = await Equipment.findByIdAndUpdate(req.params.id, { $set: update }, { new: true, runValidators: true }).lean(); if (!data) throw Errors.NotFound('Equipment not found'); res.json({ success: true, data }); }));
router.delete('/:id', asyncHandler(async (req, res) => { const data = await Equipment.findByIdAndDelete(req.params.id); if (!data) throw Errors.NotFound('Equipment not found'); res.json({ success: true, data: { message: 'Equipment deleted' } }); }));
export default router;
