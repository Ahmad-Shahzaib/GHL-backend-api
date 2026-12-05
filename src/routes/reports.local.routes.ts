import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';
import { getKpiData } from '../services/analyticsService';
import { buildReportView, REPORT_VIEWS, ReportViewKey, tableToCsv } from '../services/kpi/reportViews';
import { Errors } from '../middleware/errorHandler';
import { getDateRange } from '../utils/dateRange';
const router = Router(); router.use(authenticate);
const kpiValue = (kpi: { kpis: { key: string; value: number | null }[] }, key: string) => kpi.kpis.find(m => m.key === key)?.value ?? 0;

/** M3.2 report views. `?format=csv&table=<key>` downloads one table. */
router.get('/views/:view', asyncHandler(async (req, res) => {
  const view = String(req.params.view) as ReportViewKey;
  if (!(REPORT_VIEWS as readonly string[]).includes(view)) throw Errors.NotFound('Unknown report');
  const data = await buildReportView(view, { clinicId: req.user!.clinicId, range: getDateRange(req), agencyId: (req.user as { agencyId?: string | null }).agencyId || null });
  if (req.query.format === 'csv') {
    const table = data.tables.find(t => t.key === req.query.table) || data.tables[0];
    if (!table) throw Errors.NotFound('This report has no table to export');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${view}-${table.key}-${data.range.start.slice(0, 10)}_${data.range.end.slice(0, 10)}.csv"`);
    res.send(tableToCsv(table));
    return;
  }
  res.json({ success: true, data });
}));
async function report(req: Parameters<typeof getDateRange>[0]) { const range = getDateRange(req); const kpi = await getKpiData(req.user!.clinicId, range); const months = Math.max(1, (range.end.getTime() - range.start.getTime()) / (30.4375 * 86400000)); return { currentAnnual: kpi.totalRevenue / months * 12, totalRevenue: kpi.totalRevenue, totalAppointments: kpi.totalAppointments, avgUtilization: kpiValue(kpi, 'room_utilization'), primeHourUtilization: kpiValue(kpi, 'prime_hour_high_ticket'), projections: { totalUpside: Math.max(0, kpi.totalPipelineValue - kpi.totalRevenue) }, successMetrics: kpi.metrics, dateRange: kpi.dateRange, uniqueDays: Math.max(1, Math.ceil((range.end.getTime() - range.start.getTime()) / 86400000)) }; }
router.get('/optimization', asyncHandler(async (req, res) => res.json({ success: true, data: await report(req) })));
router.get('/summary', asyncHandler(async (req, res) => { const data = await report(req); res.json({ success: true, data: { currentAnnual: data.currentAnnual, totalRevenue: data.totalRevenue, totalAppointments: data.totalAppointments, avgUtilization: data.avgUtilization, primeHourUtilization: data.primeHourUtilization, totalUpside: data.projections.totalUpside, healthStatus: data.avgUtilization >= 75 ? 'excellent' : data.avgUtilization >= 50 ? 'needs_attention' : 'critical' } }); }));
router.get('/projections', asyncHandler(async (req, res) => { const data = await report(req); res.json({ success: true, data: { currentAnnual: data.currentAnnual, projections: data.projections, dateRange: data.dateRange, uniqueDays: data.uniqueDays } }); }));
router.get('/success-metrics', asyncHandler(async (req, res) => res.json({ success: true, data: (await report(req)).successMetrics })));
export default router;
