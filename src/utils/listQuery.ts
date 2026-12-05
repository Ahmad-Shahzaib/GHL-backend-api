import { Request } from 'express';
import { Types } from 'mongoose';
import { Errors } from '../middleware/errorHandler';
import { toCents } from './money';

/**
 * Shared list helpers: every list endpoint pages, sorts and filters the same way, so the UI can use one table
 * component. Query string:  page, limit, sort=<field> or sort=-<field>, q (search), from / to (ISO dates).
 * Responses keep `data` as the array (backwards compatible) and add `meta: { page, limit, total, pages }`.
 */
export interface ListOptions { page: number; limit: number; skip: number; sort: Record<string, 1 | -1> }

export function parseList(req: Request, opts: { sortable: Record<string, string>; defaultSort: string; defaultLimit?: number; maxLimit?: number }): ListOptions {
  const max = opts.maxLimit ?? 100;
  const limit = Math.min(max, Math.max(1, Number(req.query.limit) || opts.defaultLimit || 25));
  const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
  // Unknown sort keys fall back to the default instead of erroring (old links keep working).
  const requested = String(req.query.sort || '');
  const chosen = opts.sortable[requested.replace(/^-/, '')] ? requested : opts.defaultSort;
  const field = opts.sortable[chosen.replace(/^-/, '')];
  const dir: 1 | -1 = chosen.startsWith('-') ? -1 : 1;
  // Always add _id so pages are stable when many rows share the sort value.
  return { page, limit, skip: (page - 1) * limit, sort: { [field]: dir, _id: dir } };
}

export function listMeta(total: number, o: Pick<ListOptions, 'page' | 'limit'>) {
  return { page: o.page, limit: o.limit, total, pages: Math.max(1, Math.ceil(total / o.limit)) };
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Case-insensitive "contains" across fields. Returns null for an empty search. */
export function searchFilter(q: unknown, fields: string[]): Record<string, unknown> | null {
  const text = String(q ?? '').trim().slice(0, 100);
  if (!text) return null;
  const pattern = new RegExp(escapeRegex(text), 'i');
  return { $or: fields.map(f => ({ [f]: pattern })) };
}

/** from/to as a Mongo range on one field. `to` given as a date only includes that whole day. */
export function dateRange(from: unknown, to: unknown): { $gte?: Date; $lte?: Date } | null {
  const out: { $gte?: Date; $lte?: Date } = {};
  if (from) { const d = new Date(String(from)); if (isNaN(+d)) throw Errors.BadRequest('Invalid from date'); out.$gte = d; }
  if (to) {
    const s = String(to);
    const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T23:59:59.999Z` : s);
    if (isNaN(+d)) throw Errors.BadRequest('Invalid to date');
    out.$lte = d;
  }
  return Object.keys(out).length ? out : null;
}

/** Money range from dollars typed by a person ("50", "1,200.50") into a cents range. */
export function centsRange(min: unknown, max: unknown): { $gte?: number; $lte?: number } | null {
  const out: { $gte?: number; $lte?: number } = {};
  const read = (v: unknown, label: string) => { try { return toCents(String(v).replace(/[$,\s]/g, '')); } catch { throw Errors.BadRequest(`Invalid ${label} amount`); } };
  if (min !== undefined && min !== '') out.$gte = read(min, 'minimum');
  if (max !== undefined && max !== '') out.$lte = read(max, 'maximum');
  return Object.keys(out).length ? out : null;
}

/** One value or a comma list, each checked against an allowed set: `status=paid,open`. */
export function oneOf(value: unknown, allowed: readonly string[], label: string): string[] | null {
  if (value === undefined || value === null || value === '') return null;
  const list = String(value).split(',').map(v => v.trim()).filter(Boolean);
  for (const v of list) if (!allowed.includes(v)) throw Errors.BadRequest(`Unknown ${label}: ${v}`);
  return list.length ? list : null;
}

export function objectIdParam(value: unknown, label: string): Types.ObjectId | null {
  if (value === undefined || value === null || value === '') return null;
  if (!Types.ObjectId.isValid(String(value))) throw Errors.BadRequest(`Invalid ${label}`);
  return new Types.ObjectId(String(value));
}
