import { centsRange, parseList, searchFilter } from '../utils/listQuery';
import { toCents } from '../utils/money';
import { Router, Request, Response } from 'express';
import { authenticate } from '../middleware/auth';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { PaginationMeta } from '../types';
import { logger } from '../utils/logger';
import { Treatment } from '../models/Treatment';

const router = Router();

// ── RPH helpers ────────────────────────────────────────────────────────────

export function calcRph(price: number, duration: number, buffer: number, setup: number): number {
  const totalMin = duration + buffer + setup;
  return totalMin > 0 ? Math.round((price / totalMin) * 60) : 0;
}

export function assignRphTier(rph: number): number {
  if (rph >= 800) return 1;
  if (rph >= 500) return 2;
  if (rph >= 300) return 3;
  return 4;
}

/** Add price/margin figures. Price is stored in dollars; cost of goods in cents. */
export function withMargin<T extends { price?: number; costOfGoodsCents?: number }>(t: T) {
  const priceCents = toCents(t.price || 0);
  const costCents = t.costOfGoodsCents || 0;
  const marginCents = priceCents - costCents;
  return { ...t, costOfGoodsCents: costCents, marginCents, marginPct: priceCents > 0 ? Math.round((marginCents / priceCents) * 1000) / 10 : 0 };
}

/** Cost of goods from body: costOfGoodsCents, or cost_of_goods in dollars. Units used is a plain number. */
export function readCosts(body: any): { costOfGoodsCents?: number; unitsUsed?: number } {
  const out: { costOfGoodsCents?: number; unitsUsed?: number } = {};
  if (body.costOfGoodsCents !== undefined || (body.cost_of_goods !== undefined && body.cost_of_goods !== '')) {
    const cents = body.costOfGoodsCents !== undefined ? Number(body.costOfGoodsCents) : toCents(body.cost_of_goods);
    if (!Number.isInteger(cents) || cents < 0) throw Errors.BadRequest('Cost of goods must be zero or more');
    out.costOfGoodsCents = cents;
  }
  if (body.unitsUsed !== undefined && body.unitsUsed !== '') {
    const units = Number(body.unitsUsed);
    if (!Number.isFinite(units) || units < 0) throw Errors.BadRequest('Units used must be zero or more');
    out.unitsUsed = units;
  }
  return out;
}

// ── Routes ─────────────────────────────────────────────────────────────────

router.get('/search', authenticate, asyncHandler(async (req: Request, res: Response) => {
  const query = String(req.query.q || '').trim();
  const limit = Math.min(Number(req.query.limit) || 20, 100);
  const match: Record<string, unknown> = { isActive: true };
  if (query) match.$or = [{ name: { $regex: query, $options: 'i' } }, { category: { $regex: query, $options: 'i' } }, { provider_qualification: { $regex: query, $options: 'i' } }];
  const data = await Treatment.aggregate([{ $match: match }, { $sort: { name: 1 } }, { $limit: limit }, { $project: { name: 1, category: 1, price: { $divide: [{ $ifNull: ['$priceCents', { $multiply: ['$price', 100] }] }, 100] }, duration_minutes: { $ifNull: ['$durationMinutes', '$duration_minutes'] }, revenue_per_hour: 1, rph_tier: 1 } }]);
  res.json({ success: true, data });
}));

// GET all treatments
router.get('/', authenticate, asyncHandler(async (req: Request, res: Response) => {
  const list = parseList(req, { sortable: { name: 'name', price: 'price', duration: 'duration_minutes', rph: 'revenue_per_hour', createdAt: 'createdAt' }, defaultSort: 'name', defaultLimit: 100, maxLimit: 500 });
  const page = list.page, limit = list.limit;
  // Active only unless the table asks for inactive or all.
  const filter: any = req.query.status === 'all' ? {} : req.query.status === 'inactive' ? { isActive: false } : { isActive: true };
  if (req.query.category) filter.category = { $in: String(req.query.category).split(',') };
  const search = searchFilter(req.query.q, ['name', 'category']); if (search) Object.assign(filter, search);
  const price = centsRange(req.query.minPrice, req.query.maxPrice); if (price) filter.price = { ...(price.$gte !== undefined ? { $gte: price.$gte / 100 } : {}), ...(price.$lte !== undefined ? { $lte: price.$lte / 100 } : {}) };

  const [treatments, total] = await Promise.all([
    Treatment.find(filter).sort(list.sort).skip(list.skip).limit(limit).lean().then(rows => rows.map(withMargin)),
    Treatment.countDocuments(filter),
  ]);

  res.json({
    success: true,
    data: treatments,
    meta: { page, limit, total, totalPages: Math.ceil(total / limit) || 1, hasNextPage: page * limit < total, hasPrevPage: page > 1 } as PaginationMeta,
  });
}));

// GET single treatment
router.get('/:id', authenticate, asyncHandler(async (req: Request, res: Response) => {
  const treatment = await Treatment.findById(req.params.id).lean();
  if (!treatment) throw Errors.NotFound('Treatment not found');
  res.json({ success: true, data: withMargin(treatment) });
}));

// POST create treatment
router.post('/', authenticate, asyncHandler(async (req: Request, res: Response) => {
  const locationId = req.user?.locationId || req.user!.clinicId;
  const {
    name, category, price, duration_minutes,
    buffer_minutes, setup_minutes,
    required_equipment, prime_hour_eligible,
    room_type, provider_qualification,
  } = req.body;

  if (!name)              throw Errors.BadRequest('Treatment name is required');
  if (!category)          throw Errors.BadRequest('Category is required');
  if (price === undefined) throw Errors.BadRequest('Price is required');
  if (!duration_minutes)  throw Errors.BadRequest('Duration is required');

  const buf = parseFloat(buffer_minutes) || 10;
  const stp = parseFloat(setup_minutes)  || 0;
  const rph = calcRph(parseFloat(price), parseFloat(duration_minutes), buf, stp);

  const treatment = await Treatment.create({
    clinicId: req.user!.clinicId,
    locationId,
    name,
    category,
    price:                  parseFloat(price),
    duration_minutes:       parseFloat(duration_minutes),
    buffer_minutes:         buf,
    setup_minutes:          stp,
    required_equipment:     required_equipment || [],
    prime_hour_eligible:    prime_hour_eligible !== false,
    revenue_per_hour:       rph,
    rph_tier:               assignRphTier(rph),
    room_type:              room_type              || '',
    provider_qualification: provider_qualification || '',
    isActive: true,
    ...readCosts(req.body),
  });

  logger.info(`Treatment created: ${name} (RPH $${rph}, Tier ${assignRphTier(rph)}) for location ${locationId}`);
  res.status(201).json({ success: true, data: withMargin(treatment.toObject()) });
}));

// PUT update treatment
router.put('/:id', authenticate, asyncHandler(async (req: Request, res: Response) => {
  // Whitelist: the body must never be able to change clinicId, ids or computed fields.
  const update: Record<string, any> = {};
  for (const key of ['name', 'category', 'price', 'duration_minutes', 'buffer_minutes', 'setup_minutes', 'required_equipment', 'prime_hour_eligible', 'room_type', 'provider_qualification', 'isActive']) {
    if (req.body[key] !== undefined) update[key] = req.body[key];
  }
  Object.assign(update, readCosts(req.body));

  // Recompute RPH + tier whenever price or any time field changes
  const price    = parseFloat(update.price)            ?? undefined;
  const duration = parseFloat(update.duration_minutes) ?? undefined;
  const buffer   = parseFloat(update.buffer_minutes)   ?? undefined;
  const setup    = parseFloat(update.setup_minutes)    ?? undefined;

  if (price !== undefined || duration !== undefined || buffer !== undefined || setup !== undefined) {
    // Fetch existing to fill in any missing fields
    const existing = await Treatment.findById(req.params.id).lean();
    if (!existing) throw Errors.NotFound('Treatment not found');

    const finalPrice    = price    ?? existing.price;
    const finalDuration = duration ?? existing.duration_minutes;
    const finalBuffer   = buffer   ?? existing.buffer_minutes ?? 10;
    const finalSetup    = setup    ?? existing.setup_minutes   ?? 0;

    const rph = calcRph(finalPrice, finalDuration, finalBuffer, finalSetup);
    update.revenue_per_hour = rph;
    update.rph_tier         = assignRphTier(rph);
  }

  const treatment = await Treatment.findByIdAndUpdate(req.params.id, update, { new: true }).lean();
  if (!treatment) throw Errors.NotFound('Treatment not found');
  res.json({ success: true, data: withMargin(treatment) });
}));

// DELETE treatment
router.delete('/:id', authenticate, asyncHandler(async (req: Request, res: Response) => {
  await Treatment.findByIdAndDelete(req.params.id);
  res.json({ success: true, data: null });
}));

export default router;
