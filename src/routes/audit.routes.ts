import { Router, Request } from 'express';
import { Types } from 'mongoose';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { AuditEvent } from '../models/audit/AuditEvent';

const router = Router();

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * GET /api/audit-events — who changed what and when (owner / agency admin only, mounted in routes/index.ts).
 * Query: action (prefix, e.g. "user."), entityType, actorUserId, entityId, from, to (ISO dates), page, limit (max 100).
 */
router.get('/', asyncHandler(async (req: Request, res) => {
  const q = req.query;
  const filter: Record<string, unknown> = {};
  if (q.action) filter.action = { $regex: `^${escapeRegex(String(q.action))}` };
  if (q.entityType) filter.entityType = String(q.entityType);
  // Who did it: matches the actor's email recorded with each event.
  if (q.actor) filter['metadata.actorEmail'] = { $regex: escapeRegex(String(q.actor).trim().slice(0, 100)), $options: 'i' };
  for (const key of ['actorUserId', 'entityId'] as const) {
    if (!q[key]) continue;
    if (!Types.ObjectId.isValid(String(q[key]))) throw Errors.BadRequest(`Invalid ${key}`);
    filter[key] = new Types.ObjectId(String(q[key]));
  }
  if (q.from || q.to) {
    const range: Record<string, Date> = {};
    if (q.from) { const d = new Date(String(q.from)); if (isNaN(+d)) throw Errors.BadRequest('Invalid from date'); range.$gte = d; }
    if (q.to) { const d = new Date(String(q.to)); if (isNaN(+d)) throw Errors.BadRequest('Invalid to date'); range.$lte = d; }
    filter.createdAt = range;
  }

  const limit = Math.min(100, Math.max(1, Number(q.limit) || 25));
  const page = Math.max(1, Number(q.page) || 1);
  const [rows, total, actions] = await Promise.all([
    AuditEvent.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    AuditEvent.countDocuments(filter),
    // distinct() is not covered by the tenant plugin, so scope it explicitly.
    AuditEvent.distinct('action', { clinicId: new Types.ObjectId(req.user!.clinicId) }),
  ]);
  const entityTypes = await AuditEvent.distinct('entityType', { clinicId: new Types.ObjectId(req.user!.clinicId) });

  res.json({
    success: true,
    data: {
      events: rows.map(e => ({
        id: String(e._id),
        at: e.createdAt,
        action: e.action,
        entityType: e.entityType,
        entityId: e.entityId ? String(e.entityId) : null,
        actor: { id: e.actorUserId ? String(e.actorUserId) : null, email: (e.metadata as any)?.actorEmail || null, role: (e.metadata as any)?.actorRole || null },
        before: (e.metadata as any)?.before ?? null,
        after: (e.metadata as any)?.after ?? null,
        ip: (e.metadata as any)?.ip || null,
      })),
      meta: { total, page, limit, pages: Math.max(1, Math.ceil(total / limit)), actions: actions.sort(), entityTypes: entityTypes.sort() },
    },
  });
}));

export default router;
