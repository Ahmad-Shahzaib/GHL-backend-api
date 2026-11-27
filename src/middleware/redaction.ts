import { NextFunction, Request, Response } from 'express';
import { Errors } from './errorHandler';
import { hasPermission, hasView } from '../utils/permissions';

/** Remove these keys, at any depth, from a JSON-able value. */
export function stripKeys(value: unknown, keys: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map(v => stripKeys(v, keys));
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([k]) => !keys.has(k)).map(([k, v]) => [k, stripKeys(v, keys)]));
  }
  return value;
}

/**
 * Hide cost fields from users who may use a screen but should not see the clinic's costs
 * (e.g. Front Desk needs treatments and providers to book, but not cost of goods or hourly pay).
 * Fields are removed from every JSON response unless the user can view one of `visibleTo`.
 * Mount after `authenticate`.
 */
export const redactFields = (fields: string[], visibleTo: string[]) => {
  const keys = new Set(fields);
  return (req: Request, res: Response, next: NextFunction): void => {
    const granted = req.user?.permissions;
    if (visibleTo.some(p => hasView(granted, p))) return next();
    const originalJson = res.json.bind(res);
    // Round-trip through JSON so Mongoose documents are plain objects before keys are removed.
    res.json = (body: unknown) => originalJson(stripKeys(JSON.parse(JSON.stringify(body ?? null)), keys));
    next();
  };
};

/** Deleting a payment or marking it refunded/voided needs the separate "payments.delete" permission. */
export const requirePaymentRemoval = (req: Request, _res: Response, next: NextFunction): void => {
  const removing = req.method === 'DELETE' || (['PUT', 'PATCH'].includes(req.method) && ['refunded', 'canceled', 'cancelled', 'failed', 'voided'].includes(String(req.body?.status || '').toLowerCase()));
  if (removing && !hasPermission(req.user?.permissions, 'payments.delete')) return next(Errors.Forbidden("You don't have permission to delete or refund payments"));
  next();
};
