import { Request } from 'express';
import { Types } from 'mongoose';
import { AuditEvent } from '../models/audit/AuditEvent';
import { logger } from '../utils/logger';

const SENSITIVE = new Set(['passwordHash', 'passwordSetToken', 'passwordResetToken', 'totpSecretEnc', 'magicLinkToken', 'recoveryCodes', 'stripeCustomerId', 'stripeSubscriptionId']);

function clean(value: any): any {
  if (value === null || value === undefined) return value ?? null;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Types.ObjectId) return String(value);
  if (Array.isArray(value)) return value.map(clean);
  if (typeof value === 'object') {
    if (typeof value.toObject === 'function') return clean(value.toObject());
    return Object.fromEntries(Object.entries(value).filter(([k]) => !SENSITIVE.has(k) && k !== '__v').map(([k, v]) => [k, clean(v)]));
  }
  return value;
}

/** Only the fields whose value differs, so the log stays readable. */
function diff(before: any, after: any) {
  if (!before || !after) return { before: before ?? null, after: after ?? null };
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  // Keys that exist only in `after` are derived response fields (id, effectivePermissions...), not stored changes.
  for (const key of Object.keys(before)) {
    if (['updatedAt', 'createdAt'].includes(key)) continue;
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) { b[key] = before[key]; a[key] = after[key]; }
  }
  return { before: b, after: a };
}

/**
 * Record who changed what. Never throws: an audit failure must not break the user's action.
 * `action` like "user.update", `entityType` like "User".
 */
export async function auditLog(req: Request, action: string, entityType: string, entityId: unknown, before?: unknown, after?: unknown): Promise<void> {
  try {
    if (!req.user?.clinicId) return;
    const { before: b, after: a } = diff(clean(before), clean(after));
    await AuditEvent.create({
      clinicId: req.user.clinicId,
      actorUserId: req.user.id,
      action,
      entityType,
      entityId: entityId && Types.ObjectId.isValid(String(entityId)) ? new Types.ObjectId(String(entityId)) : null,
      metadata: { before: b, after: a, actorEmail: req.user.email, actorRole: req.user.role, ip: req.ip, userAgent: req.get('user-agent') || '', locationId: req.user.activeLocationId || null, ...(req.user.impersonatorId ? { impersonatedBy: req.user.impersonatorEmail || req.user.impersonatorId } : {}) },
    });
  } catch (error) {
    logger.error('Audit log write failed', { error: error instanceof Error ? error.message : String(error), action });
  }
}

// ── Automatic auditing of mutating requests ──────────────────────────────────────────────

const OBJECT_ID = /^[a-f0-9]{24}$/i;
const singular = (word: string) => word.replace(/ies$/, 'y').replace(/s$/, '').replace(/-/g, '_');

type Loadable = { findOne(filter: any): { lean(): Promise<unknown> } };

/**
 * Express middleware (mount after `authenticate`): for every successful POST/PUT/PATCH/DELETE it
 * stores an AuditEvent with the entity's before/after state. `models` maps the URL segment that
 * precedes an id (e.g. "appointments") to the Mongoose model used to snapshot the "before" state;
 * `loadBefore` covers id-less updates such as PUT /clinic-settings.
 */
export function auditMutations(mount: string, models: Record<string, Loadable> = {}, loadBefore?: (req: Request) => Promise<unknown>) {
  return async (req: Request, res: any, next: (err?: unknown) => void) => {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
    try {
      const segments = req.path.split('/').filter(Boolean);
      const idIndex = segments.findIndex(s => OBJECT_ID.test(s));
      const resource = idIndex > 0 ? segments[idIndex - 1] : (segments[0] && !OBJECT_ID.test(segments[0]) ? segments[0] : mount);
      const id = idIndex >= 0 ? segments[idIndex] : null;
      const verbSegment = idIndex >= 0 ? segments[idIndex + 1] : (segments[0] && segments.length > 1 ? segments[1] : undefined);
      const verb = verbSegment || (req.method === 'POST' && !id ? 'create' : req.method === 'DELETE' ? 'delete' : req.method === 'POST' ? 'action' : 'update');

      let before: unknown = null;
      try {
        if (id && models[resource]) before = await models[resource].findOne({ _id: id }).lean();
        else if (!id && req.method !== 'POST' && loadBefore) before = await loadBefore(req);
      } catch { /* snapshot is best effort */ }

      let payload: any;
      const originalJson = res.json.bind(res);
      res.json = (body: unknown) => { payload = body; return originalJson(body); };
      res.on('finish', () => {
        if (res.statusCode >= 400) return;
        const data = payload?.data;
        const entityId = id || data?.id || data?._id || null;
        const after = req.method === 'DELETE' ? null : (data && typeof data === 'object' ? data : null);
        void auditLog(req, `${singular(resource)}.${verb}`, singular(resource).replace(/^./, c => c.toUpperCase()), entityId, before, after);
      });
    } catch { /* auditing must never block the request */ }
    next();
  };
}
