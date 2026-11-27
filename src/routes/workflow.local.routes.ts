import { Router, Request, Response } from 'express';
import { Types } from 'mongoose';
import { authenticate } from '../middleware/auth';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { Appointment, Workflow } from '../models';
import { getDateRange } from '../utils/dateRange';

const router = Router();
router.use(authenticate);

function getClinicId(req: Request): Types.ObjectId {
  if (!req.user?.clinicId) throw Errors.Unauthorized('Clinic context is required');
  return new Types.ObjectId(req.user.clinicId);
}

const PRIME_HOURS = [10, 11, 12, 13, 14];

/**
 * GET /api/workflows/rules/optimization
 */
router.get('/rules/optimization', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const rules = await Workflow.find({ clinicId, category: 'optimization' }).lean();
  res.json({ success: true, data: rules });
}));

/**
 * PUT /api/workflows/rules/optimization
 */
router.put('/rules/optimization', asyncHandler(async (req: Request, res: Response) => {
  if (!Array.isArray(req.body)) throw Errors.BadRequest('Rules must be an array');
  res.json({ success: true, data: req.body });
}));

/**
 * GET /api/workflows/analysis/violations
 * Analyzes appointment schedules for prime-hour violations and revenue leaks
 */
router.get('/analysis/violations', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);

  const violations = await Appointment.aggregate([
    {
      $match: {
        clinicId,
        startsAt: { $gte: range.start, $lte: range.end },
        status: { $nin: ['cancelled', 'no_show', 'rescheduled'] },
      },
    },
    {
      $lookup: {
        from: 'treatments',
        localField: 'treatmentId',
        foreignField: '_id',
        as: 'treatment',
      },
    },
    {
      $unwind: { path: '$treatment', preserveNullAndEmptyArrays: true },
    },
    {
      $addFields: {
        hour: { $hour: { date: '$startsAt', timezone: 'UTC' } },
        tier: { $ifNull: ['$treatment.rph_tier', 4] },
        treatmentName: { $ifNull: ['$treatment.name', 'Standard Treatment'] },
      },
    },
    {
      $match: {
        hour: { $in: PRIME_HOURS },
        tier: { $gte: 3 },
      },
    },
    {
      $project: {
        _id: 0,
        id: { $toString: '$_id' },
        appointmentId: { $toString: '$_id' },
        treatmentName: 1,
        hour: 1,
        startsAt: 1,
        tier: 1,
        severity: {
          $cond: [{ $eq: ['$tier', 4] }, 'critical', 'warning'],
        },
        message: {
          $concat: [
            'Tier ',
            { $toString: '$tier' },
            ' procedure booked during peak revenue hour (',
            { $toString: '$hour' },
            ':00 UTC)',
          ],
        },
        revenueImpact: {
          $cond: [{ $eq: ['$tier', 4] }, 350, 150],
        },
      },
    },
    { $sort: { startsAt: -1 } },
    { $limit: 100 },
  ]);

  res.json({ success: true, data: violations });
}));

/**
 * GET /api/workflows/schedule/blocks
 * Group appointments by hour for visual prime vs off-peak utilization
 */
router.get('/schedule/blocks', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = req.query.date
    ? (() => {
        const start = new Date(String(req.query.date));
        if (Number.isNaN(start.getTime())) throw Errors.BadRequest('date must be a valid ISO date');
        start.setUTCHours(0, 0, 0, 0);
        return { start, end: new Date(start.getTime() + 86400000) };
      })()
    : getDateRange(req);

  const blocks = await Appointment.aggregate([
    {
      $match: {
        clinicId,
        startsAt: { $gte: range.start, $lt: range.end },
        status: { $nin: ['cancelled', 'no_show', 'rescheduled'] },
      },
    },
    {
      $lookup: {
        from: 'treatments',
        localField: 'treatmentId',
        foreignField: '_id',
        as: 'treatment',
      },
    },
    {
      $project: {
        hour: { $hour: { date: '$startsAt', timezone: 'UTC' } },
        tier: { $ifNull: [{ $first: '$treatment.rph_tier' }, 4] },
      },
    },
    {
      $group: {
        _id: '$hour',
        total: { $sum: 1 },
        highTicket: { $sum: { $cond: [{ $in: ['$tier', [1, 2]] }, 1, 0] } },
        lowTicket: { $sum: { $cond: [{ $in: ['$tier', [3, 4]] }, 1, 0] } },
      },
    },
  ]);

  const map = new Map(blocks.map(b => [b._id, b]));
  const data = Array.from({ length: 12 }, (_, i) => {
    const hour = i + 8;
    const b = map.get(hour);
    return {
      hour,
      label: `${hour}:00`,
      isPrime: PRIME_HOURS.includes(hour),
      total: b?.total || 0,
      highTicket: b?.highTicket || 0,
      lowTicket: b?.lowTicket || 0,
    };
  });

  res.json({ success: true, data });
}));

/**
 * GET /api/workflows/stats/summary
 */
router.get('/stats/summary', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);

  const [workflows, apptStats, violationsCount] = await Promise.all([
    Workflow.aggregate([
      { $match: { clinicId } },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          active: { $sum: { $cond: [{ $eq: ['$status', 'published'] }, 1, 0] } },
        },
      },
    ]),
    Appointment.aggregate([
      {
        $match: {
          clinicId,
          startsAt: { $gte: range.start, $lte: range.end },
        },
      },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          completed: { $sum: { $cond: [{ $in: ['$status', ['completed', 'showed']] }, 1, 0] } },
        },
      },
    ]),
    Appointment.aggregate([
      {
        $match: {
          clinicId,
          startsAt: { $gte: range.start, $lte: range.end },
          status: { $nin: ['cancelled', 'no_show', 'rescheduled'] },
        },
      },
      {
        $lookup: {
          from: 'treatments',
          localField: 'treatmentId',
          foreignField: '_id',
          as: 'treatment',
        },
      },
      {
        $project: {
          hour: { $hour: { date: '$startsAt', timezone: 'UTC' } },
          tier: { $ifNull: [{ $first: '$treatment.rph_tier' }, 4] },
        },
      },
      {
        $match: {
          hour: { $in: PRIME_HOURS },
          tier: { $gte: 3 },
        },
      },
      {
        $group: {
          _id: null,
          totalViolations: { $sum: 1 },
          highSeverity: { $sum: { $cond: [{ $eq: ['$tier', 4] }, 1, 0] } },
        },
      },
    ]),
  ]);

  const wf = workflows[0] || { total: 0, active: 0 };
  const ap = apptStats[0] || { total: 0, completed: 0 };
  const vi = violationsCount[0] || { totalViolations: 0, highSeverity: 0 };

  const util = ap.total > 0 ? Math.round((ap.completed / ap.total) * 100) : 0;

  res.json({
    success: true,
    data: {
      totalWorkflows: wf.total,
      activeWorkflows: wf.active,
      totalViolations: vi.totalViolations,
      highSeverityViolations: vi.highSeverity,
      primeHourUtilization: util,
      averageUtilization: util,
    },
  });
}));

/**
 * CRUD for Workflows
 */
router.get('/', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Number(req.query.limit) || 50);
  const status = String(req.query.status || '');
  const filter: Record<string, unknown> = { clinicId };
  if (['draft', 'published', 'archived'].includes(status)) filter.status = status;

  const [data, total] = await Promise.all([
    Workflow.find(filter).skip((page - 1) * limit).limit(limit).lean(),
    Workflow.countDocuments(filter),
  ]);

  res.json({
    success: true,
    data,
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
      hasNextPage: page * limit < total,
      hasPrevPage: page > 1,
    },
  });
}));

router.post('/', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  if (!req.body.name) throw Errors.BadRequest('Workflow name is required');
  const data = await Workflow.create({
    ...req.body,
    clinicId,
    trigger: req.body.trigger || {},
  });
  res.status(201).json({ success: true, data });
}));

router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const data = await Workflow.findOne({ _id: req.params.id, clinicId }).lean();
  if (!data) throw Errors.NotFound('Workflow not found');
  res.json({ success: true, data });
}));

router.put('/:id', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const updates = { ...req.body };
  delete updates.clinicId;
  const data = await Workflow.findOneAndUpdate(
    { _id: req.params.id, clinicId },
    { $set: updates, $inc: { version: 1 } },
    { new: true, runValidators: true }
  ).lean();
  if (!data) throw Errors.NotFound('Workflow not found');
  res.json({ success: true, data });
}));

router.delete('/:id', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const data = await Workflow.findOneAndDelete({ _id: req.params.id, clinicId });
  if (!data) throw Errors.NotFound('Workflow not found');
  res.json({ success: true, data: { deleted: true } });
}));

export default router;
