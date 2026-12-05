import { Types } from 'mongoose';
import { Appointment, Invoice, Patient, Payment } from '../../models';
import { ClinicKpiGoal } from '../../models/ClinicKpiGoal';
import { tenantContext } from '../../tenancy';
import type { DateRange } from '../../utils/dateRange';
import { Errors } from '../../middleware/errorHandler';
import { getConsultConversion } from '../conversionService';
import { calculateHeatmapData } from '../roomHeatmapService';
import { goalTargetInMetricUnit, KPI_BY_KEY, KPI_DEFINITIONS, MetricDefinition } from './definitions';

/** Raw inputs every preset metric is computed from. Nullable fields are "not measurable" (no rooms, no consults…). */
export interface KpiBase {
  revenueCents: number;
  attended: number;
  attendedHours: number;
  noShows: number;
  cancelled: number;
  newPatients: number;
  patientsSeen: number;
  rebooked: number;
  returning: number;
  consultConversion: number | null;
  roomUtil: number | null;
  primeUtil: number | null;
  outstandingCents: number | null;
}

export type KpiValues = Record<string, number | null>;

const ATTENDED = ['showed', 'completed'];
const LIVE = ['booked', 'confirmed', 'showed', 'completed'];
const PRIME_HOURS = [10, 11, 12, 13, 14, 15, 16, 17];
const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (part: number, whole: number) => (whole > 0 ? round1((part / whole) * 100) : null);

/** Pure: turn the raw inputs into the preset metric values. */
export function computeMetrics(b: KpiBase): KpiValues {
  const pastBooked = b.attended + b.noShows + b.cancelled;
  return {
    revenue: b.revenueCents,
    revenue_per_hour: b.attendedHours > 0 ? Math.round(b.revenueCents / b.attendedHours) : null,
    avg_ticket_value: b.attended > 0 ? Math.round(b.revenueCents / b.attended) : null,
    outstanding_balance: b.outstandingCents,
    appointments_attended: b.attended,
    schedule_efficiency: pct(b.attended, pastBooked),
    no_show_rate: pct(b.noShows, pastBooked),
    schedule_gaps: pct(b.cancelled, pastBooked),
    room_utilization: b.roomUtil,
    prime_hour_high_ticket: b.primeUtil,
    idle_time: b.roomUtil === null ? null : round1(100 - b.roomUtil),
    new_patients: b.newPatients,
    consultation_conversion: b.consultConversion,
    rebooking_rate: pct(b.rebooked, b.patientsSeen),
    client_retention: pct(b.returning, b.patientsSeen),
  };
}

/**
 * Collect the raw inputs for one clinic and period. Runs inside the caller's tenant context, so the
 * active location filter (X-Location-Id) applies to every query.
 * `heavy: false` skips rooms, consults, retention and invoices (used for time series).
 */
export async function collectBase(clinicId: string, range: DateRange, heavy = true): Promise<KpiBase> {
  const id = new Types.ObjectId(clinicId);
  const inRange = { $gte: range.start, $lte: range.end };
  const now = new Date();
  const pastEnd = range.end < now ? range.end : now;

  const [pay, appt, newPatients] = await Promise.all([
    Payment.aggregate([{ $match: { clinicId: id, paidAt: inRange, status: 'succeeded' } }, { $group: { _id: null, cents: { $sum: '$amountCents' } } }]),
    Appointment.aggregate([
      { $match: { clinicId: id, deletedAt: null, startsAt: inRange, status: { $ne: 'rescheduled' } } },
      { $group: {
        _id: null,
        attended: { $sum: { $cond: [{ $in: ['$status', ATTENDED] }, 1, 0] } },
        attendedHours: { $sum: { $cond: [{ $in: ['$status', ATTENDED] }, { $max: [0, { $divide: [{ $subtract: ['$endsAt', '$startsAt'] }, 3600000] }] }, 0] } },
        noShows: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'no_show'] }, { $lte: ['$startsAt', pastEnd] }] }, 1, 0] } },
        cancelled: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'cancelled'] }, { $lte: ['$startsAt', pastEnd] }] }, 1, 0] } },
      } },
    ]),
    Patient.countDocuments({ clinicId: id, deletedAt: null, mergedIntoId: null, createdAt: inRange }),
  ]);
  const a = appt[0] || {};
  const base: KpiBase = {
    revenueCents: pay[0]?.cents || 0,
    attended: a.attended || 0,
    attendedHours: a.attendedHours || 0,
    noShows: a.noShows || 0,
    cancelled: a.cancelled || 0,
    newPatients,
    patientsSeen: 0, rebooked: 0, returning: 0,
    consultConversion: null, roomUtil: null, primeUtil: null, outstandingCents: null,
  };
  if (!heavy) return base;

  const [seen, conversion, heatmap, outstanding] = await Promise.all([
    Appointment.aggregate([
      { $match: { clinicId: id, deletedAt: null, startsAt: inRange, status: { $in: ATTENDED } } },
      { $group: { _id: '$patientId', lastSeen: { $max: '$startsAt' } } },
    ]),
    getConsultConversion(clinicId, range),
    calculateHeatmapData(id, range.start, range.end, false),
    Invoice.aggregate([{ $match: { clinicId: id, status: { $in: ['open', 'partially_paid'] } } }, { $group: { _id: null, cents: { $sum: '$balanceCents' } } }]),
  ]);

  base.patientsSeen = seen.length;
  if (seen.length) {
    const ids = seen.map(s => s._id);
    const lastSeen = new Map(seen.map(s => [String(s._id), new Date(s.lastSeen).getTime()]));
    const [latest, before] = await Promise.all([
      Appointment.aggregate([{ $match: { clinicId: id, deletedAt: null, patientId: { $in: ids }, status: { $in: LIVE } } }, { $group: { _id: '$patientId', latest: { $max: '$startsAt' } } }]),
      Appointment.aggregate([{ $match: { clinicId: id, deletedAt: null, patientId: { $in: ids }, status: { $in: ATTENDED }, startsAt: { $lt: range.start } } }, { $group: { _id: '$patientId' } }]),
    ]);
    base.rebooked = latest.filter(l => new Date(l.latest).getTime() > (lastSeen.get(String(l._id)) || Infinity)).length;
    base.returning = before.length;
  }

  base.consultConversion = conversion.conversionRate;
  const rooms = heatmap.data;
  if (rooms.length) {
    base.roomUtil = round1(rooms.reduce((s, r) => s + r.utilPct, 0) / rooms.length);
    const primeBooked = rooms.reduce((s, r) => s + PRIME_HOURS.reduce((c, h) => c + (r.hours[h]?.booked ?? 0), 0), 0);
    const primeSlots = rooms.length * PRIME_HOURS.length * heatmap.uniqueDays;
    base.primeUtil = primeSlots ? round1(Math.min(100, (primeBooked / primeSlots) * 100)) : null;
  }
  base.outstandingCents = outstanding[0]?.cents || 0;
  return base;
}

export function previousPeriod(range: DateRange): DateRange {
  const len = range.end.getTime() - range.start.getTime();
  return { start: new Date(range.start.getTime() - len - 1), end: new Date(range.start.getTime() - 1) };
}

export function sameRangeLastYear(range: DateRange): DateRange {
  const shift = (d: Date) => { const x = new Date(d); x.setUTCFullYear(x.getUTCFullYear() - 1); return x; };
  return { start: shift(range.start), end: shift(range.end) };
}

export type GoalStatus = 'met' | 'near' | 'off' | 'no_target' | 'no_data';

/** Compare a value with its target. "near" = within 10% of the target on the wrong side. */
export function goalStatus(def: Pick<MetricDefinition, 'direction'>, value: number | null, target: number | null): GoalStatus {
  if (value === null) return 'no_data';
  if (target === null || target === undefined) return 'no_target';
  const better = def.direction === 'higher_better' ? value >= target : value <= target;
  if (better) return 'met';
  const gap = Math.abs(value - target) / Math.max(Math.abs(target), 1);
  return gap <= 0.1 ? 'near' : 'off';
}

/** % change from `from` to `to`; null when there is nothing to compare against. */
export function changePct(to: number | null, from: number | null): number | null {
  if (to === null || from === null) return null;
  if (from === 0) return to === 0 ? 0 : null;
  return round1(((to - from) / Math.abs(from)) * 100);
}

export interface KpiResult extends MetricDefinition {
  value: number | null;
  previous: number | null;
  lastYear: number | null;
  momPct: number | null;
  yoyPct: number | null;
  /** 'good' when the movement since the previous period is in the metric's preferred direction. */
  trend: 'up' | 'down' | 'flat' | null;
  trendIsGood: boolean | null;
  target: number | null;
  targetSource: 'clinic' | 'default' | null;
  status: GoalStatus;
}

export interface KpiOverview {
  range: { start: string; end: string };
  previousRange: { start: string; end: string };
  lastYearRange: { start: string; end: string };
  metrics: KpiResult[];
  /** Share of metrics with a target that meet it (0–100), null when none can be judged. */
  score: number | null;
}

const cache = new Map<string, { at: number; value: KpiOverview }>();
const CACHE_MS = 60_000;

export function clearKpiCache(): void { cache.clear(); }

function iso(r: DateRange) { return { start: r.start.toISOString(), end: r.end.toISOString() }; }

/** Evaluate every preset KPI for a period, with previous-period and year-ago comparisons and targets. */
export async function getKpiOverview(clinicId: string, range: DateRange): Promise<KpiOverview> {
  const loc = tenantContext.get()?.locationId || 'all';
  const key = `${clinicId}|${loc}|${range.start.getTime()}|${range.end.getTime()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  const prevRange = previousPeriod(range);
  const yearRange = sameRangeLastYear(range);
  const [cur, prev, year, goals] = await Promise.all([
    collectBase(clinicId, range),
    collectBase(clinicId, prevRange),
    collectBase(clinicId, yearRange),
    ClinicKpiGoal.find({ clinicId: new Types.ObjectId(clinicId) }).lean(),
  ]);
  const [v, p, y] = [computeMetrics(cur), computeMetrics(prev), computeMetrics(year)];
  const goalByKey = new Map(goals.map(g => [g.preset_key, g]));

  const metrics: KpiResult[] = KPI_DEFINITIONS.map(def => {
    const value = v[def.key] ?? null;
    const previous = def.pointInTime ? null : p[def.key] ?? null;
    const lastYear = def.pointInTime ? null : y[def.key] ?? null;
    const goal = goalByKey.get(def.key);
    const target = goal ? (goal.is_active === false ? null : goalTargetInMetricUnit(def, goal)) : def.defaultTarget;
    const momPct = changePct(value, previous);
    const trend = value === null || previous === null ? null : value > previous ? 'up' : value < previous ? 'down' : 'flat';
    const trendIsGood = trend === null || trend === 'flat' ? null : (trend === 'up') === (def.direction === 'higher_better');
    return {
      ...def, value, previous, lastYear, momPct, yoyPct: changePct(value, lastYear), trend, trendIsGood,
      target, targetSource: goal ? (goal.is_active === false ? null : 'clinic') : def.defaultTarget === null ? null : 'default',
      status: goalStatus(def, value, target),
    };
  });

  const judged = metrics.filter(m => m.status === 'met' || m.status === 'near' || m.status === 'off');
  const score = judged.length ? Math.round((judged.filter(m => m.status === 'met').length / judged.length) * 100) : null;
  const value: KpiOverview = { range: iso(range), previousRange: iso(prevRange), lastYearRange: iso(yearRange), metrics, score };
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return value;
}

export type SeriesInterval = 'day' | 'week' | 'month';

/** Split a range into consecutive buckets (UTC boundaries). */
export function buckets(range: DateRange, interval: SeriesInterval, max = 62): DateRange[] {
  const out: DateRange[] = [];
  let start = new Date(range.start);
  while (start <= range.end && out.length < max) {
    const next = new Date(start);
    if (interval === 'day') next.setUTCDate(next.getUTCDate() + 1);
    else if (interval === 'week') next.setUTCDate(next.getUTCDate() + 7);
    else next.setUTCMonth(next.getUTCMonth() + 1);
    const end = new Date(Math.min(next.getTime() - 1, range.end.getTime()));
    out.push({ start, end });
    start = next;
  }
  return out;
}

/** One metric over time. Only "light" metrics (no rooms / consult / retention inputs) are supported. */
export async function getKpiSeries(clinicId: string, range: DateRange, metricKey: string, interval: SeriesInterval) {
  const def = KPI_BY_KEY.get(metricKey);
  if (!def) throw Errors.NotFound(`Unknown metric: ${metricKey}`);
  if (def.heavy) throw Errors.BadRequest(`${def.name} is not available as a time series`);
  const parts = buckets(range, interval);
  const values = await Promise.all(parts.map(async r => computeMetrics(await collectBase(clinicId, r, false))[metricKey] ?? null));
  return { metric: def, interval, points: parts.map((r, i) => ({ start: r.start.toISOString(), end: r.end.toISOString(), value: values[i] })) };
}
