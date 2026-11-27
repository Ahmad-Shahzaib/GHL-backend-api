import { Errors } from '../middleware/errorHandler';
import { normalizePhone } from './dedupeService';

const MAX_TAGS = 20;

/** Clean a tag list: trimmed, lower-case, unique, short. */
export function normalizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) throw Errors.BadRequest('tags must be a list');
  const tags = [...new Set(value.map(t => String(t).trim().toLowerCase().replace(/\s+/g, '-')).filter(Boolean))];
  if (tags.length > MAX_TAGS) throw Errors.BadRequest(`At most ${MAX_TAGS} tags`);
  if (tags.some(t => t.length > 40)) throw Errors.BadRequest('Tags must be 40 characters or fewer');
  return tags;
}

/**
 * Validate and pick writable patient fields from a request body or a CSV row. Shared by the API and the importer so both
 * enforce the same rules. `lifecycleStage` is intentionally not writable: it is computed from appointments.
 * Nested fields come back as dotted keys (`utm.source`, `consent.sms`) ready for a MongoDB $set / $setOnInsert.
 */
export function readPatientInput(body: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ['firstName', 'lastName', 'email', 'phone', 'source', 'notes']) if (body[key] !== undefined) out[key] = body[key] === '' ? null : body[key];
  if ('phone' in out) out.phoneKey = normalizePhone(out.phone as string | null);
  if (body.status !== undefined) {
    if (!['lead', 'active', 'inactive'].includes(body.status)) throw Errors.BadRequest('Invalid status');
    out.status = body.status;
  }
  if (body.leadSource !== undefined) {
    const v = body.leadSource === null ? null : String(body.leadSource).trim();
    if (v && v.length > 80) throw Errors.BadRequest('Lead source is too long');
    out.leadSource = v || null;
  }
  if (body.dob !== undefined) {
    if (!body.dob) out.dob = null;
    else {
      const d = new Date(body.dob);
      if (isNaN(+d) || d > new Date() || d.getFullYear() < 1900) throw Errors.BadRequest('Date of birth is not valid');
      out.dob = d;
    }
  }
  if (body.tags !== undefined) out.tags = normalizeTags(body.tags);
  if (body.utm !== undefined) {
    if (typeof body.utm !== 'object' || body.utm === null) throw Errors.BadRequest('utm must be an object');
    for (const key of ['source', 'medium', 'campaign', 'content', 'term']) {
      if (body.utm[key] === undefined) continue;
      const v = body.utm[key] === null ? null : String(body.utm[key]).trim();
      if (v && v.length > 200) throw Errors.BadRequest(`utm.${key} is too long`);
      out[`utm.${key}`] = v || null;
    }
  }
  if (body.consent !== undefined) {
    if (typeof body.consent !== 'object' || body.consent === null) throw Errors.BadRequest('consent must be an object');
    let touched = false;
    for (const key of ['marketing', 'sms', 'email']) {
      if (body.consent[key] === undefined) continue;
      if (typeof body.consent[key] !== 'boolean') throw Errors.BadRequest(`consent.${key} must be true or false`);
      out[`consent.${key}`] = body.consent[key]; touched = true;
    }
    if (touched) out['consent.updatedAt'] = new Date();
  }
  return out;
}

/** CSV cell → boolean. Empty means "not given". */
export function parseBool(value: string | undefined, field: string): boolean | undefined {
  const v = (value ?? '').trim().toLowerCase();
  if (!v) return undefined;
  if (['true', 'yes', 'y', '1'].includes(v)) return true;
  if (['false', 'no', 'n', '0'].includes(v)) return false;
  throw new Error(`${field} must be true or false`);
}
