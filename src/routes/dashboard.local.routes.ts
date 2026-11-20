import { Router, Request, Response } from 'express';
import { Types } from 'mongoose';
import { authenticate } from '../middleware/auth';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { Payment, Patient } from '../models';
import { getDashboardStats, getKpiData } from '../services/analyticsService';
import { getDateRange } from '../utils/dateRange';

const router = Router();
router.use(authenticate);

function getClinicId(req: Request): Types.ObjectId {
  if (!req.user?.clinicId) throw Errors.Unauthorized('Clinic context is required');
  return new Types.ObjectId(req.user.clinicId);
}

/**
 * GET /api/dashboard/stats
 */
router.get('/stats', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);
  const data = await getDashboardStats(clinicId.toString(), range);
  res.json({ success: true, data });
}));

/**
 * GET /api/dashboard/summary
 */
router.get('/summary', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);
  const data = await getDashboardStats(clinicId.toString(), range);
  res.json({ success: true, data });
}));

/**
 * GET /api/dashboard/recent-contacts
 */
router.get('/recent-contacts', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 10));

  let contacts = await Patient.find({ clinicId })
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();

  const formatted = contacts.map(c => ({
    id: String(c._id),
    firstName: c.firstName || '',
    lastName: c.lastName || '',
    email: c.email || '',
    phone: c.phone || '',
    dateAdded: c.createdAt,
  }));

  const total = await Patient.countDocuments({ clinicId });

  res.json({
    success: true,
    data: formatted,
    meta: { total, limit },
  });
}));

/**
 * GET /api/dashboard/recent-opportunities
 */
router.get('/recent-opportunities', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);
  const data = await getDashboardStats(clinicId.toString(), range);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 10));
  res.json({
    success: true,
    data: data.recentOpportunities.slice(0, limit),
    meta: { total: data.totalOpportunities, limit },
  });
}));

/**
 * GET /api/dashboard/pipeline-summary
 */
router.get('/pipeline-summary', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);
  const data = await getDashboardStats(clinicId.toString(), range);
  res.json({ success: true, data: data.pipelineSummary });
}));

/**
 * GET /api/dashboard/kpi
 */
router.get('/kpi', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);
  const data = await getKpiData(clinicId.toString(), range);
  res.json({ success: true, data });
}));

/**
 * GET /api/dashboard/revenue-by-hour
 */
router.get('/revenue-by-hour', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);

  const rows = await Payment.aggregate([
    {
      $match: {
        clinicId,
        paidAt: { $gte: range.start, $lte: range.end },
        status: 'succeeded',
      },
    },
    {
      $group: {
        _id: { $hour: { date: '$paidAt', timezone: 'UTC' } },
        revenueCents: { $sum: '$amountCents' },
        count: { $sum: 1 },
      },
    },
  ]);

  const lookup = new Map(rows.map(row => [row._id, row]));
  const data = Array.from({ length: 24 }, (_, hour) => {
    const item = lookup.get(hour);
    return {
      hour,
      revenue: (item?.revenueCents || 0) / 100,
      count: item?.count || 0,
      isPrime: hour >= 10 && hour <= 14,
    };
  });

  res.json({ success: true, data });
}));

/**
 * GET /api/dashboard/daily-revenue
 */
router.get('/daily-revenue', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const days = Math.min(Number(req.query.days) || 30, 365);
  const range = getDateRange(req, days);

  const data = await Payment.aggregate([
    {
      $match: {
        clinicId,
        paidAt: { $gte: range.start, $lte: range.end },
        status: 'succeeded',
      },
    },
    {
      $group: {
        _id: {
          $dateToString: { format: '%Y-%m-%d', date: '$paidAt', timezone: 'UTC' },
        },
        revenueCents: { $sum: '$amountCents' },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
    {
      $project: {
        _id: 0,
        date: '$_id',
        revenue: { $divide: ['$revenueCents', 100] },
        count: 1,
      },
    },
  ]);

  res.json({ success: true, data });
}));

/**
 * GET /api/dashboard/contact-conversion-detail
 * GET /api/dashboard/opportunity-value-distribution
 * GET /api/dashboard/revenue-detail
 */
for (const path of ['/contact-conversion-detail', '/opportunity-value-distribution', '/revenue-detail']) {
  router.get(path, asyncHandler(async (req: Request, res: Response) => {
    const clinicId = getClinicId(req);
    const range = getDateRange(req);
    const data = await getKpiData(clinicId.toString(), range);
    res.json({ success: true, data });
  }));
}

/**
 * GET /api/dashboard/pipeline-stages-detail
 */
router.get('/pipeline-stages-detail', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);
  const data = await getDashboardStats(clinicId.toString(), range);
  res.json({
    success: true,
    data: {
      pipelineSummary: data.pipelineSummary,
      pipelineStats: [],
      totalPipelines: data.pipelineSummary.length,
      totalStages: data.pipelineSummary.reduce((sum, item) => sum + Object.keys(item.stageCounts).length, 0),
    },
  });
}));

export default router;
