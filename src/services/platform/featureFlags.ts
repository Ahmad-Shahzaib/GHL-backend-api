import { Types } from 'mongoose';
import { Errors } from '../../middleware/errorHandler';
import { FeatureFlag } from '../../models';
import { tenantContext } from '../../tenancy';

/**
 * Feature flags (M5.2). Defined in code (so a typo cannot create a flag), stored overrides in the database.
 * A clinic's value: explicitly disabled for it → off; explicitly enabled for it → on; else the global value.
 */
export const FLAGS = [
  { key: 'ask_ai', label: 'Ask AI and weekly insights', description: 'Claude answers on clinic data; weekly insight cards.', default: true },
  { key: 'meta_integrations', label: 'Meta Ads, Lead Ads and Conversions API', description: 'Show the Meta connectors on the Integrations page.', default: true },
  { key: 'lead_forms', label: 'Public lead forms', description: 'Website lead capture endpoints. Turning off rejects submissions.', default: true },
  { key: 'white_label', label: 'Agency white-label', description: 'Agency logo, colours and custom domain.', default: true },
] as const;
export type FlagKey = (typeof FLAGS)[number]['key'];
const FLAG_KEYS = new Set<string>(FLAGS.map(f => f.key));

type Stored = { key: string; enabled: boolean; enabledClinicIds?: Types.ObjectId[]; disabledClinicIds?: Types.ObjectId[] };
let cache: { at: number; rows: Map<string, Stored> } | null = null;
const TTL = 30_000;

async function stored(): Promise<Map<string, Stored>> {
  if (cache && Date.now() - cache.at < TTL) return cache.rows;
  const rows = await tenantContext.bypass(() => FeatureFlag.find({}).lean());
  cache = { at: Date.now(), rows: new Map(rows.map(r => [r.key, r as unknown as Stored])) };
  return cache.rows;
}
export function clearFlagCache(): void { cache = null; }

/** Pure evaluation, exported for tests. */
export function evaluateFlag(def: { default: boolean }, row: Stored | undefined, clinicId: string | null): boolean {
  if (clinicId && row?.disabledClinicIds?.some(id => String(id) === clinicId)) return false;
  if (clinicId && row?.enabledClinicIds?.some(id => String(id) === clinicId)) return true;
  return row ? row.enabled : def.default;
}

export async function isFeatureEnabled(key: FlagKey, clinicId: string | null): Promise<boolean> {
  const def = FLAGS.find(f => f.key === key)!;
  return evaluateFlag(def, (await stored()).get(key), clinicId);
}

export async function flagsForClinic(clinicId: string | null): Promise<Record<string, boolean>> {
  const rows = await stored();
  return Object.fromEntries(FLAGS.map(f => [f.key, evaluateFlag(f, rows.get(f.key), clinicId)]));
}

export async function listFlags() {
  const rows = await stored();
  return FLAGS.map(f => { const r = rows.get(f.key); return { ...f, enabled: r ? r.enabled : f.default, enabledClinicIds: (r?.enabledClinicIds || []).map(String), disabledClinicIds: (r?.disabledClinicIds || []).map(String) }; });
}

export async function updateFlag(key: string, input: { enabled?: unknown; enabledClinicIds?: unknown; disabledClinicIds?: unknown }, actorId: string) {
  if (!FLAG_KEYS.has(key)) throw Errors.NotFound('Unknown feature flag');
  const ids = (v: unknown) => {
    if (!Array.isArray(v)) throw Errors.BadRequest('Clinic lists must be arrays of ids');
    return v.map(String).filter(id => { if (!Types.ObjectId.isValid(id)) throw Errors.BadRequest(`Invalid clinic id: ${id}`); return true; }).map(id => new Types.ObjectId(id));
  };
  const set: Record<string, unknown> = { updatedBy: Types.ObjectId.isValid(actorId) ? new Types.ObjectId(actorId) : null };
  if (input.enabled !== undefined) set.enabled = Boolean(input.enabled);
  if (input.enabledClinicIds !== undefined) set.enabledClinicIds = ids(input.enabledClinicIds);
  if (input.disabledClinicIds !== undefined) set.disabledClinicIds = ids(input.disabledClinicIds);
  const def = FLAGS.find(f => f.key === key)!;
  await tenantContext.bypass(() => FeatureFlag.updateOne({ key }, { $set: set, $setOnInsert: { key, ...(set.enabled === undefined ? { enabled: def.default } : {}) } }, { upsert: true }));
  clearFlagCache();
  return (await listFlags()).find(f => f.key === key)!;
}

/** Express guard: 403 when the feature is off for the caller's clinic. */
export const requireFeature = (key: FlagKey) => async (req: { user?: { clinicId?: string } }, _res: unknown, next: (e?: unknown) => void) => {
  try { if (await isFeatureEnabled(key, req.user?.clinicId || null)) return next(); next(Errors.Forbidden('This feature is not enabled for your account.')); } catch (e) { next(e); }
};
