import { Router, Request } from 'express';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { getReportsData } from '../services/reportsService';
import { getDateRange } from '../utils/dateRange';

const router = Router();

function loadReport(req: Request) {
  if (!req.user?.clinicId) throw Errors.Unauthorized('Clinic context is required');
  const days = Number(req.query.days ?? 30);
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw Errors.BadRequest('days must be an integer between 1 and 3650');
  return getReportsData(req.user.clinicId, getDateRange(req, days));
}

router.get('/optimization', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await loadReport(req) });
}));

router.get('/summary', asyncHandler(async (req, res) => {
  const report = await loadReport(req);
  const healthStatus = report.successMetrics.filter(metric => metric.status === 'on_track').length >= 3
    ? 'excellent'
    : report.successMetrics.filter(metric => metric.status === 'critical').length >= 2 ? 'critical' : 'needs_attention';
  res.json({ success: true, data: {
    currentAnnual: report.currentAnnual,
    totalRevenue: report.totalRevenue,
    totalOpportunityValue: report.totalOpportunityValue,
    totalAppointments: report.totalAppointments,
    avgUtilization: report.avgUtilization,
    primeHourUtilization: report.primeHourUtilization,
    totalUpside: report.projections.totalUpside,
    healthStatus,
  } });
}));

router.get('/projections', asyncHandler(async (req, res) => {
  const { currentAnnual, projections, dateRange, uniqueDays } = await loadReport(req);
  res.json({ success: true, data: { currentAnnual, projections, dateRange, uniqueDays } });
}));

router.get('/success-metrics', asyncHandler(async (req, res) => {
  const { successMetrics } = await loadReport(req);
  res.json({ success: true, data: successMetrics });
}));

export default router;
