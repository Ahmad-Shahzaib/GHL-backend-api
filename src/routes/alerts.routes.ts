import { searchFilter } from '../utils/listQuery';
import { Router, Request, Response } from 'express';
import { Types } from 'mongoose';
import { Alert } from '../models/Alert';
import { Appointment } from '../models';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { getDateRange } from '../utils/dateRange';
import { Clinic, User } from '../models';
import { requirePermission } from '../middleware/auth';
import { RULES, ruleSettings, runRulesForClinic, RULE_BY_KEY } from '../services/alerts/alertRules';
import { auditLog } from '../services/auditService';
import { tenantContext } from '../tenancy';

const router = Router();

function getClinicId(req: Request): Types.ObjectId {
  if (!req.user?.clinicId) throw Errors.Unauthorized('Clinic context is required');
  return new Types.ObjectId(req.user.clinicId);
}

/**
 * GET /api/alerts
 */
router.get('/', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(500, Number(req.query.limit) || 100);

  const match: Record<string, unknown> = {
    clinicId,
    createdAt: { $gte: range.start, $lte: range.end },
  };

  if (req.query.isResolved !== undefined) {
    match.is_resolved = req.query.isResolved === 'true';
  }
  if (req.query.severity) {
    match.severity = String(req.query.severity);
  }
  if (req.query.alertType) {
    match.alert_type = String(req.query.alertType);
  }
  if (req.query.rule) match.rule_key = String(req.query.rule);
  const search = searchFilter(req.query.q, ['title', 'description', 'affected_resource']); if (search) Object.assign(match, search);
  if (req.query.assignee === 'me') match.assignee_user_id = new Types.ObjectId(req.user!.id);
  else if (req.query.assignee && Types.ObjectId.isValid(String(req.query.assignee))) match.assignee_user_id = new Types.ObjectId(String(req.query.assignee));

  const [result] = await Alert.aggregate([
    { $match: match },
    {
      $facet: {
        alerts: [
          { $sort: { createdAt: -1 } },
          { $skip: (page - 1) * limit },
          { $limit: limit },
          { $set: { id: { $toString: '$_id' } } },
        ],
        totals: [
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              active: { $sum: { $cond: ['$is_resolved', 0, 1] } },
              resolved: { $sum: { $cond: ['$is_resolved', 1, 0] } },
            },
          },
        ],
      },
    },
  ]);

  const totals = result?.totals?.[0] || { total: 0, active: 0, resolved: 0 };

  res.json({
    success: true,
    data: {
      alerts: result?.alerts || [],
      meta: {
        ...totals,
        currentPage: page,
        nextPage: page * limit < totals.total ? page + 1 : undefined,
        prevPage: page > 1 ? page - 1 : undefined,
      },
    },
  });
}));

/** Automated rules (M4.3): definitions with this clinic's settings. */
router.get('/rules', asyncHandler(async (req: Request, res: Response) => {
  const clinic = await tenantContext.bypass(() => Clinic.findById(getClinicId(req)).select('alertRules').lean());
  const settings = ruleSettings(clinic?.alertRules);
  const open = await Alert.aggregate([{ $match: { clinicId: getClinicId(req), is_resolved: false, rule_key: { $ne: null } } }, { $group: { _id: '$rule_key', n: { $sum: 1 } } }]);
  const openBy = new Map(open.map(o => [o._id, o.n]));
  res.json({ success: true, data: RULES.map(r => ({ ...r, ...settings[r.key], defaultThreshold: r.threshold, open: openBy.get(r.key) || 0 })) });
}));

router.put('/rules', requirePermission('settings'), asyncHandler(async (req: Request, res: Response) => {
  const clinic = await tenantContext.bypass(() => Clinic.findById(getClinicId(req)));
  if (!clinic) throw Errors.NotFound('Clinic not found');
  const before = { ...(clinic.alertRules || {}) };
  const next: Record<string, { enabled?: boolean; threshold?: number }> = { ...(clinic.alertRules || {}) };
  for (const [key, value] of Object.entries((req.body?.rules || {}) as Record<string, { enabled?: unknown; threshold?: unknown }>)) {
    const rule = RULE_BY_KEY.get(key);
    if (!rule) throw Errors.BadRequest(`Unknown rule: ${key}`);
    const entry = { ...(next[key] || {}) };
    if (value.enabled !== undefined) entry.enabled = Boolean(value.enabled);
    if (value.threshold !== undefined) {
      const t = Number(value.threshold);
      if (!Number.isInteger(t) || t < rule.min || t > rule.max) throw Errors.BadRequest(`${rule.label}: threshold must be a whole number from ${rule.min} to ${rule.max} ${rule.thresholdUnit}`);
      entry.threshold = t;
    }
    next[key] = entry;
  }
  clinic.alertRules = next;
  clinic.markModified('alertRules');
  await tenantContext.bypass(() => clinic.save());
  await auditLog(req, 'alert_rules.update', 'Clinic', clinic._id, before, next);
  res.json({ success: true, data: ruleSettings(next) });
}));

/** Evaluate the rules now instead of waiting for the next 5-minute run. */
router.post('/rules/run', asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await runRulesForClinic(req.user!.clinicId) });
}));

/** Give an alert to someone (they get a notification). */
router.put('/:id/assign', asyncHandler(async (req: Request, res: Response) => {
  const raw = req.body?.userId;
  const uid = raw ? (Types.ObjectId.isValid(String(raw)) ? new Types.ObjectId(String(raw)) : null) : null;
  if (raw && !uid) throw Errors.BadRequest('Invalid user');
  if (uid && !(await tenantContext.bypass(() => User.exists({ _id: uid, clinicId: getClinicId(req), isActive: true })))) throw Errors.BadRequest('That user is not active in this clinic');
  const data = await Alert.findOneAndUpdate({ _id: req.params.id, clinicId: getClinicId(req) }, { $set: { assignee_user_id: uid } }, { returnDocument: 'after' }).lean();
  if (!data) throw Errors.NotFound('Alert not found');
  if (uid && String(uid) !== req.user!.id) {
    const { notifyLater } = await import('../services/notifications/notify');
    notifyLater({ clinicId: req.user!.clinicId, kind: 'alert.assigned', severity: data.severity, userIds: [uid], email: data.severity === 'critical', title: `Assigned to you: ${data.title}`, body: data.description || '', link: data.link || '/dashboard/alerts' });
  }
  res.json({ success: true, data: { ...data, id: String(data._id) } });
}));

/**
 * GET /api/alerts/stats/summary
 */
router.get('/stats/summary', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);

  const [result] = await Alert.aggregate([
    {
      $match: {
        clinicId,
        createdAt: { $gte: range.start, $lte: range.end },
      },
    },
    {
      $facet: {
        totals: [
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              active: { $sum: { $cond: ['$is_resolved', 0, 1] } },
              resolved: { $sum: { $cond: ['$is_resolved', 1, 0] } },
              totalRevenueImpact: {
                $sum: { $cond: ['$is_resolved', 0, '$revenue_impact'] },
              },
            },
          },
        ],
        severities: [
          { $match: { is_resolved: false } },
          { $group: { _id: '$severity', count: { $sum: 1 } } },
        ],
        types: [
          { $match: { is_resolved: false } },
          { $group: { _id: '$alert_type', count: { $sum: 1 } } },
        ],
      },
    },
  ]);

  const totals = result?.totals?.[0] || { total: 0, active: 0, resolved: 0, totalRevenueImpact: 0 };

  res.json({
    success: true,
    data: {
      ...totals,
      bySeverity: Object.fromEntries(
        (result?.severities || []).map((item: { _id: string; count: number }) => [item._id, item.count])
      ),
      byType: Object.fromEntries(
        (result?.types || []).map((item: { _id: string; count: number }) => [item._id, item.count])
      ),
    },
  });
}));

/**
 * POST /api/alerts/trigger-analysis
 * Scans DB appointments and generates alerts for prime-hour violations
 */
router.post('/trigger-analysis', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);

  const PRIME_HOURS = [10, 11, 12, 13, 14];

  // Find Tier 3/4 appointments in prime hours
  const candidates = await Appointment.aggregate([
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
    { $unwind: { path: '$treatment', preserveNullAndEmptyArrays: true } },
    {
      $project: {
        startsAt: 1,
        hour: { $hour: { date: '$startsAt', timezone: 'UTC' } },
        tier: { $ifNull: ['$treatment.rph_tier', 4] },
        treatmentName: { $ifNull: ['$treatment.name', 'Treatment'] },
      },
    },
    {
      $match: {
        hour: { $in: PRIME_HOURS },
        tier: { $gte: 3 },
      },
    },
    { $limit: 20 },
  ]);

  const createdAlerts = [];
  for (const c of candidates) {
    const existing = await Alert.findOne({
      clinicId,
      'metadata.appointmentId': String(c._id),
    });

    if (!existing) {
      const alert = await Alert.create({
        clinicId,
        locationId: req.user?.locationId || String(clinicId),
        alert_type: c.tier === 4 ? 'tier4_in_prime' : 'low_ticket_in_prime',
        severity: c.tier === 4 ? 'critical' : 'warning',
        title: `Prime Hour Violation: ${c.treatmentName}`,
        description: `Tier ${c.tier} service booked at ${c.hour}:00 UTC during protected prime hours.`,
        affected_resource: c.treatmentName,
        recommended_action: 'Reschedule to off-peak hours (after 2 PM or before 10 AM) to protect peak capacity.',
        revenue_impact: c.tier === 4 ? 350 : 150,
        is_resolved: false,
        triggered_by: 'automated_analysis',
        metadata: { appointmentId: String(c._id) },
      });
      createdAlerts.push(alert);
    }
  }

  res.json({
    success: true,
    data: {
      created: createdAlerts.length,
      alerts: createdAlerts,
    },
  });
}));

/**
 * GET /api/alerts/:id
 */
router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const data = await Alert.findOne({ _id: req.params.id, clinicId }).lean();
  if (!data) throw Errors.NotFound('Alert not found');
  res.json({ success: true, data: { ...data, id: data._id.toString() } });
}));

/**
 * POST /api/alerts
 */
router.post('/', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const { alert_type, severity, title } = req.body;
  if (!alert_type || !severity || !title) {
    throw Errors.BadRequest('alert_type, severity and title are required');
  }
  const data = await Alert.create({
    ...req.body,
    clinicId,
    locationId: req.user?.locationId || String(clinicId),
  });
  res.status(201).json({ success: true, data });
}));

/**
 * PUT /api/alerts/:id/resolve
 */
router.put('/:id/resolve', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const data = await Alert.findOneAndUpdate(
    { _id: req.params.id, clinicId },
    { is_resolved: true, resolved_at: new Date(), resolved_by: 'user' },
    { new: true }
  ).lean();
  if (!data) throw Errors.NotFound('Alert not found');
  res.json({ success: true, data });
}));

/**
 * PUT /api/alerts/:id
 */
router.put('/:id', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const update = { ...req.body };
  delete update.clinicId;
  delete update.locationId;
  if (update.is_resolved === true) update.resolved_at = new Date();
  const data = await Alert.findOneAndUpdate(
    { _id: req.params.id, clinicId },
    update,
    { new: true, runValidators: true }
  ).lean();
  if (!data) throw Errors.NotFound('Alert not found');
  res.json({ success: true, data });
}));

/**
 * DELETE /api/alerts/:id
 */
router.delete('/:id', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const data = await Alert.findOneAndDelete({ _id: req.params.id, clinicId });
  if (!data) throw Errors.NotFound('Alert not found');
  res.json({ success: true, data: { message: 'Alert deleted successfully' } });
}));

export default router;
