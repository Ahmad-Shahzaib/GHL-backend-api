import { Router } from 'express';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { KPI_DEFINITIONS } from '../services/kpi/definitions';
import { getKpiOverview, getKpiSeries, SeriesInterval } from '../services/kpi/engine';
import { getCheckQueue, getDataHealth } from '../services/kpi/dataQuality';
import { getDateRange } from '../utils/dateRange';

/** KPI engine (M3.1): preset definitions, evaluated values with comparisons and targets, and time series. */
export const kpisRouter = Router();

kpisRouter.get('/definitions', (_req, res) => { res.json({ success: true, data: KPI_DEFINITIONS }); });

kpisRouter.get('/', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await getKpiOverview(req.user!.clinicId, getDateRange(req)) });
}));

kpisRouter.get('/series', asyncHandler(async (req, res) => {
  const interval = String(req.query.interval || 'day') as SeriesInterval;
  if (!['day', 'week', 'month'].includes(interval)) throw Errors.BadRequest('interval must be day, week or month');
  const metric = String(req.query.metric || '');
  if (!metric) throw Errors.BadRequest('metric is required');
  res.json({ success: true, data: await getKpiSeries(req.user!.clinicId, getDateRange(req), metric, interval) });
}));

/** Data quality (M3.3): health score, checks, and the fix queue for one check. */
export const dataQualityRouter = Router();

dataQualityRouter.get('/', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await getDataHealth(req.user!.clinicId) });
}));

dataQualityRouter.get('/:check', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await getCheckQueue(req.user!.clinicId, String(req.params.check), Number(req.query.limit) || 50) });
}));
