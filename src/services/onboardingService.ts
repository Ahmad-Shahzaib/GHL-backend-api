import { toCents } from '../utils/money';
import { Errors } from '../middleware/errorHandler';
import { Provider } from '../models';
import { Treatment } from '../models/Treatment';
import { Equipment } from '../models/Equipment';
import { ClinicKpiGoal } from '../models/ClinicKpiGoal';
import { Location } from '../models/tenancy';
import { PHASE1_PRESETS, PHASE2_PRESETS } from '../routes/kpiGoals.routes';
import { assignRphTier, calcRph } from '../routes/treatments.routes';
import { ensureDefaultLocation, invalidateLocationCache } from './locationService';

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const CATEGORIES = ['entry', 'mid_ticket', 'high_ticket'];
const MAX_ROWS = 50;

const num = (v: unknown, label: string, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const n = Number(v);
  if (v === '' || v === undefined || v === null) return 0;
  if (!Number.isFinite(n) || n < min || n > max) throw Errors.BadRequest(`${label} must be a number between ${min} and ${max}`);
  return n;
};
const str = (v: unknown, label: string) => {
  const s = String(v ?? '').trim();
  if (!s) throw Errors.BadRequest(`${label} is required`);
  if (s.length > 120) throw Errors.BadRequest(`${label} is too long`);
  return s;
};
const list = (v: unknown, label: string): any[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw Errors.BadRequest(`${label} must be a list`);
  if (v.length > MAX_ROWS) throw Errors.BadRequest(`${label}: at most ${MAX_ROWS} rows`);
  return v;
};

/** Validate the setup-wizard payload (only keys that are present). Throws 400 with a readable message. */
export function validateOnboardingData(data: Record<string, any>): void {
  if (data.hours !== undefined) {
    for (const [day, v] of Object.entries(data.hours as Record<string, any>)) {
      if (!DAYS.includes(day) || !v || typeof v.closed !== 'boolean' || !/^\d{2}:\d{2}$/.test(v.open) || !/^\d{2}:\d{2}$/.test(v.close)) throw Errors.BadRequest(`Invalid business hours for ${day}`);
      if (!v.closed && v.open >= v.close) throw Errors.BadRequest(`Opening time must be before closing time (${day})`);
    }
  }
  list(data.providers, 'Providers').forEach((p, i) => { str(p.name, `Provider ${i + 1} name`); num(p.commissionPct, 'Commission', { max: 100 }); num(p.hourlyCost, 'Hourly cost'); });
  list(data.treatments, 'Treatments').forEach((t, i) => {
    str(t.name, `Treatment ${i + 1} name`);
    if (t.category && !CATEGORIES.includes(t.category)) throw Errors.BadRequest(`Treatment ${i + 1} has an invalid category`);
    num(t.price, 'Price'); num(t.costOfGoods, 'Cost of goods');
    if (num(t.durationMinutes, 'Duration', { min: 0, max: 600 }) <= 0) throw Errors.BadRequest(`Treatment ${i + 1} needs a duration`);
  });
  list(data.equipment, 'Equipment').forEach((e, i) => { str(e.name, `Equipment ${i + 1} name`); num(e.purchaseCost, 'Purchase cost'); num(e.monthlyCost, 'Monthly cost'); });
  if (data.goals !== undefined) {
    if (typeof data.goals !== 'object' || data.goals === null || Array.isArray(data.goals)) throw Errors.BadRequest('Goals must be an object');
    for (const [key, v] of Object.entries(data.goals)) num(v, `Goal ${key}`);
  }
}

/**
 * Turn the wizard answers into real records. Idempotent: rows are matched by name / preset key,
 * so finishing twice (or re-running after edits) updates instead of duplicating.
 */
export async function applyOnboardingSetup(clinicId: string, data: Record<string, any>, clinic: { timezone: string; currency: string }) {
  const result = { providers: 0, treatments: 0, equipment: 0, goals: 0, hours: false };

  // Business hours, timezone and currency go onto the default location.
  const locationId = await ensureDefaultLocation(clinicId);
  const locUpdate: Record<string, unknown> = { timezone: clinic.timezone, currency: clinic.currency };
  if (data.hours) { locUpdate.hours = data.hours; result.hours = true; }
  await Location.updateOne({ _id: locationId, clinicId }, { $set: locUpdate });
  invalidateLocationCache(clinicId);

  for (const p of list(data.providers, 'Providers')) {
    const name = str(p.name, 'Provider name');
    const fields = { commissionPct: num(p.commissionPct, 'Commission', { max: 100 }), hourlyCostCents: toCents(num(p.hourlyCost, 'Hourly cost')) };
    const existing = await Provider.findOne({ clinicId, displayName: name, deletedAt: null });
    if (existing) { existing.set(fields); await existing.save(); }
    else await Provider.create({ clinicId, displayName: name, status: 'active', ...fields });
    result.providers++;
  }

  for (const t of list(data.treatments, 'Treatments')) {
    const name = str(t.name, 'Treatment name');
    const price = num(t.price, 'Price');
    const duration = num(t.durationMinutes, 'Duration', { min: 1, max: 600 });
    const existing = await Treatment.findOne({ clinicId, name });
    const buffer = existing?.buffer_minutes ?? 10;
    const setup = existing?.setup_minutes ?? 0;
    const rph = calcRph(price, duration, buffer, setup);
    const fields = {
      category: CATEGORIES.includes(t.category) ? t.category : 'mid_ticket', price, duration_minutes: duration,
      costOfGoodsCents: toCents(num(t.costOfGoods, 'Cost of goods')), unitsUsed: num(t.unitsUsed, 'Units used'),
      revenue_per_hour: rph, rph_tier: assignRphTier(rph),
    };
    if (existing) { existing.set(fields); await existing.save(); }
    else await Treatment.create({ clinicId, locationId: clinicId, name, isActive: true, ...fields });
    result.treatments++;
  }

  for (const e of list(data.equipment, 'Equipment')) {
    const name = str(e.name, 'Equipment name');
    const monthly = num(e.monthlyCost, 'Monthly cost');
    const fields = { purchaseCostCents: toCents(num(e.purchaseCost, 'Purchase cost')), monthly_cost: monthly, monthlyCostCents: toCents(monthly), is_fully_paid: monthly === 0 };
    const existing = await Equipment.findOne({ clinicId, name });
    if (existing) { existing.set(fields); await existing.save(); }
    else await Equipment.create({ clinicId, name, ...fields });
    result.equipment++;
  }

  // Monthly targets per KPI: only known preset keys; creates the goal row if the clinic has none yet.
  const presets = new Map([...PHASE1_PRESETS, ...PHASE2_PRESETS].map(p => [p.preset_key, p as any]));
  const hasAny = await ClinicKpiGoal.exists({ clinicId });
  if (!hasAny) {
    await ClinicKpiGoal.insertMany(PHASE1_PRESETS.map(p => ({ ...p, clinicId, clinic_id: clinicId })));
  }
  for (const [key, value] of Object.entries(data.goals || {})) {
    const preset = presets.get(key);
    if (!preset) continue;
    await ClinicKpiGoal.updateOne(
      { clinicId, preset_key: key },
      { $set: { target_value: Number(value) }, $setOnInsert: { clinicId, clinic_id: clinicId, preset_name: preset.preset_name, direction: preset.direction, unit: preset.unit, phase: preset.phase ?? 2, display_order: preset.display_order ?? 99, is_active: true } },
      { upsert: true },
    );
    result.goals++;
  }
  return result;
}
