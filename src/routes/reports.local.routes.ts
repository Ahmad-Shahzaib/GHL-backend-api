import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';
import { getKpiData } from '../services/analyticsService';
import { getDateRange } from '../utils/dateRange';
const router = Router(); router.use(authenticate);
async function report(req: Parameters<typeof getDateRange>[0]) { const range = getDateRange(req); const kpi = await getKpiData(req.user!.clinicId, range); const months = Math.max(1, (range.end.getTime() - range.start.getTime()) / (30.4375 * 86400000)); return { currentAnnual: kpi.totalRevenue / months * 12, totalRevenue: kpi.totalRevenue, totalAppointments: kpi.totalAppointments, avgUtilization: Math.max(0, 100 - kpi.noShowRate), primeHourUtilization: Math.max(0, 100 - kpi.noShowRate), projections: { totalUpside: Math.max(0, kpi.totalPipelineValue - kpi.totalRevenue) }, successMetrics: kpi.metrics, dateRange: kpi.dateRange, uniqueDays: Math.max(1, Math.ceil((range.end.getTime() - range.start.getTime()) / 86400000)) }; }
router.get('/optimization', asyncHandler(async (req, res) => res.json({ success: true, data: await report(req) })));
router.get('/summary', asyncHandler(async (req, res) => { const data = await report(req); res.json({ success: true, data: { currentAnnual: data.currentAnnual, totalRevenue: data.totalRevenue, totalAppointments: data.totalAppointments, avgUtilization: data.avgUtilization, primeHourUtilization: data.primeHourUtilization, totalUpside: data.projections.totalUpside, healthStatus: data.avgUtilization >= 75 ? 'excellent' : data.avgUtilization >= 50 ? 'needs_attention' : 'critical' } }); }));
router.get('/projections', asyncHandler(async (req, res) => { const data = await report(req); res.json({ success: true, data: { currentAnnual: data.currentAnnual, projections: data.projections, dateRange: data.dateRange, uniqueDays: data.uniqueDays } }); }));
router.get('/success-metrics', asyncHandler(async (req, res) => res.json({ success: true, data: (await report(req)).successMetrics })));
export default router;
