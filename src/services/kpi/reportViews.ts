import { Types } from 'mongoose';
import { AdSpend, Appointment, Clinic, Location, Patient, Payment, Provider, Treatment } from '../../models';
import { tenantContext } from '../../tenancy';
import type { DateRange } from '../../utils/dateRange';
import { Errors } from '../../middleware/errorHandler';
import { getEquipmentRoi } from '../equipmentRoiService';
import { KPI_BY_KEY } from './definitions';
import { getKpiOverview, KpiOverview } from './engine';

/** Report building blocks (M3.2). Every view returns generic tables so one UI and one CSV exporter serve them all. */
export type ColumnUnit = 'text' | 'cents' | 'cents_per_hour' | 'percent' | 'count' | 'hours' | 'number';
export interface ReportColumn { key: string; label: string; unit: ColumnUnit }
export type ReportRow = Record<string, string | number | null>;
export interface ReportTable { key: string; title: string; note?: string; columns: ReportColumn[]; rows: ReportRow[] }
export interface SummaryItem { label: string; value: number | null; unit: ColumnUnit }
export interface Heatmap { days: string[]; hours: number[]; bookings: number[][]; revenueCents: number[][]; timezone: string }
export interface ReportView {
  view: ReportViewKey;
  title: string;
  range: { start: string; end: string };
  summary: SummaryItem[];
  tables: ReportTable[];
  heatmap?: Heatmap;
}

export const REPORT_VIEWS = ['executive', 'revenue', 'marketing', 'campaigns', 'providers', 'treatments', 'equipment', 'heatmap', 'locations', 'clinics'] as const;
export type ReportViewKey = (typeof REPORT_VIEWS)[number];

const ATTENDED = ['showed', 'completed'];
const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (part: number, whole: number) => (whole > 0 ? round1((part / whole) * 100) : null);
const col = (key: string, label: string, unit: ColumnUnit = 'text'): ReportColumn => ({ key, label, unit });
const iso = (r: DateRange) => ({ start: r.start.toISOString(), end: r.end.toISOString() });
const oid = (id: string) => new Types.ObjectId(id);

export interface ViewContext { clinicId: string; range: DateRange; agencyId?: string | null }

/** The time zone reports bucket by: the active location's, else the clinic's. */
async function reportTimezone(clinicId: string): Promise<string> {
  const locationId = tenantContext.get()?.locationId;
  if (locationId) {
    const loc = await Location.findById(locationId).select('timezone').lean();
    if (loc?.timezone) return loc.timezone;
  }
  const clinic = await tenantContext.bypass(() => Clinic.findById(clinicId).select('timezone').lean());
  return validTimezone(clinic?.timezone) ? clinic!.timezone : 'UTC';
}

function validTimezone(tz?: string | null): boolean {
  if (!tz) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** Successful payments in range, joined to their appointment for provider/treatment attribution. */
async function paymentFacets(clinicId: string, range: DateRange, tz: string) {
  const [res] = await Payment.aggregate([
    { $match: { clinicId: oid(clinicId), paidAt: { $gte: range.start, $lte: range.end }, status: 'succeeded' } },
    { $lookup: { from: Appointment.collection.name, localField: 'appointmentId', foreignField: '_id', as: 'appt' } },
    { $addFields: { providerRef: { $first: '$appt.providerId' }, treatmentRef: { $ifNull: ['$treatmentId', { $first: '$appt.treatmentId' }] } } },
    { $facet: {
      totals: [{ $group: { _id: null, gross: { $sum: { $cond: [{ $gt: ['$amountCents', 0] }, '$amountCents', 0] } }, refunds: { $sum: { $cond: [{ $lt: ['$amountCents', 0] }, '$amountCents', 0] } }, payments: { $sum: { $cond: [{ $gt: ['$amountCents', 0] }, 1, 0] } } } }],
      byDay: [{ $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$paidAt', timezone: tz } }, cents: { $sum: '$amountCents' }, count: { $sum: 1 } } }, { $sort: { _id: 1 } }],
      byMethod: [{ $group: { _id: '$method', cents: { $sum: '$amountCents' }, count: { $sum: 1 } } }, { $sort: { cents: -1 } }],
      byProvider: [{ $group: { _id: '$providerRef', cents: { $sum: '$amountCents' } } }],
      byTreatment: [{ $group: { _id: '$treatmentRef', cents: { $sum: '$amountCents' } } }],
    } },
  ]);
  return res as {
    totals: { gross: number; refunds: number; payments: number }[];
    byDay: { _id: string; cents: number; count: number }[];
    byMethod: { _id: string; cents: number; count: number }[];
    byProvider: { _id: Types.ObjectId | null; cents: number }[];
    byTreatment: { _id: Types.ObjectId | null; cents: number }[];
  };
}

async function names<T extends { _id: unknown }>(model: { find: (f: object) => { select: (s: string) => { lean: () => Promise<T[]> } } }, ids: unknown[], field: string): Promise<Map<string, T>> {
  const valid = ids.filter(Boolean);
  if (!valid.length) return new Map();
  const docs = await model.find({ _id: { $in: valid } }).select(`${field} hourlyCostCents commissionPct costOfGoodsCents`).lean();
  return new Map(docs.map(d => [String(d._id), d]));
}

async function executive({ clinicId, range }: ViewContext): Promise<ReportView> {
  const o = await getKpiOverview(clinicId, range);
  const pick = (k: string) => o.metrics.find(m => m.key === k)!;
  const unit = (u: string): ColumnUnit => (u === 'cents' || u === 'cents_per_hour' || u === 'percent' || u === 'count' ? u : 'number');
  return {
    view: 'executive', title: 'Executive summary', range: o.range,
    summary: ['revenue', 'revenue_per_hour', 'appointments_attended', 'new_patients', 'schedule_efficiency', 'room_utilization'].map(k => ({ label: pick(k).name, value: pick(k).value, unit: unit(pick(k).unit) })),
    tables: [{
      key: 'kpis', title: 'All KPIs', note: `Previous period: ${o.previousRange.start.slice(0, 10)} to ${o.previousRange.end.slice(0, 10)}.`,
      columns: [col('name', 'KPI'), col('value', 'Value', 'number'), col('previous', 'Previous period', 'number'), col('momPct', 'vs previous', 'percent'), col('lastYear', 'Same period last year', 'number'), col('yoyPct', 'vs last year', 'percent'), col('target', 'Target', 'number'), col('status', 'Status')],
      rows: o.metrics.map(m => ({ key: m.key, unit: m.unit, name: m.name, value: m.value, previous: m.previous, momPct: m.momPct, lastYear: m.lastYear, yoyPct: m.yoyPct, target: m.target, status: m.status })),
    }],
  };
}

async function revenue({ clinicId, range }: ViewContext): Promise<ReportView> {
  const tz = await reportTimezone(clinicId);
  const f = await paymentFacets(clinicId, range, tz);
  const t = f.totals[0] || { gross: 0, refunds: 0, payments: 0 };
  const [providers, treatments] = await Promise.all([
    names<{ _id: unknown; displayName: string }>(Provider as never, f.byProvider.map(r => r._id), 'displayName'),
    names<{ _id: unknown; name: string }>(Treatment as never, f.byTreatment.map(r => r._id), 'name'),
  ]);
  const net = t.gross + t.refunds;
  return {
    view: 'revenue', title: 'Revenue', range: iso(range),
    summary: [
      { label: 'Net revenue', value: net, unit: 'cents' },
      { label: 'Gross payments', value: t.gross, unit: 'cents' },
      { label: 'Refunds', value: -t.refunds, unit: 'cents' },
      { label: 'Payments', value: t.payments, unit: 'count' },
    ],
    tables: [
      { key: 'by_day', title: `Net revenue by day (${tz})`, columns: [col('date', 'Date'), col('revenue', 'Net revenue', 'cents'), col('transactions', 'Transactions', 'count')], rows: f.byDay.map(r => ({ date: r._id, revenue: r.cents, transactions: r.count })) },
      { key: 'by_method', title: 'By payment method', columns: [col('method', 'Method'), col('revenue', 'Net revenue', 'cents'), col('share', 'Share', 'percent'), col('transactions', 'Transactions', 'count')], rows: f.byMethod.map(r => ({ method: r._id.replace('_', ' '), revenue: r.cents, share: pct(r.cents, net), transactions: r.count })) },
      { key: 'by_provider', title: 'By provider', note: 'Attributed through the appointment a payment is linked to.', columns: [col('provider', 'Provider'), col('revenue', 'Net revenue', 'cents'), col('share', 'Share', 'percent')], rows: f.byProvider.sort((a, b) => b.cents - a.cents).map(r => ({ provider: r._id ? providers.get(String(r._id))?.displayName || 'Removed provider' : 'Not linked to an appointment', revenue: r.cents, share: pct(r.cents, net) })) },
      { key: 'by_treatment', title: 'By treatment', columns: [col('treatment', 'Treatment'), col('revenue', 'Net revenue', 'cents'), col('share', 'Share', 'percent')], rows: f.byTreatment.sort((a, b) => b.cents - a.cents).map(r => ({ treatment: r._id ? treatments.get(String(r._id))?.name || 'Removed treatment' : 'No treatment recorded', revenue: r.cents, share: pct(r.cents, net) })) },
    ],
  };
}

async function providersView({ clinicId, range }: ViewContext): Promise<ReportView> {
  const tz = await reportTimezone(clinicId);
  const [appts, f] = await Promise.all([
    Appointment.aggregate([
      { $match: { clinicId: oid(clinicId), deletedAt: null, startsAt: { $gte: range.start, $lte: range.end }, status: { $ne: 'rescheduled' } } },
      { $group: {
        _id: '$providerId',
        booked: { $sum: 1 },
        attended: { $sum: { $cond: [{ $in: ['$status', ATTENDED] }, 1, 0] } },
        noShows: { $sum: { $cond: [{ $eq: ['$status', 'no_show'] }, 1, 0] } },
        cancelled: { $sum: { $cond: [{ $eq: ['$status', 'cancelled'] }, 1, 0] } },
        hours: { $sum: { $cond: [{ $in: ['$status', ATTENDED] }, { $max: [0, { $divide: [{ $subtract: ['$endsAt', '$startsAt'] }, 3600000] }] }, 0] } },
      } },
    ]),
    paymentFacets(clinicId, range, tz),
  ]);
  const revenueBy = new Map(f.byProvider.map(r => [String(r._id), r.cents]));
  const ids = [...new Set([...appts.map(a => String(a._id)), ...f.byProvider.filter(r => r._id).map(r => String(r._id))])];
  const providers = await names<{ _id: unknown; displayName: string; hourlyCostCents?: number; commissionPct?: number }>(Provider as never, ids.map(oid), 'displayName');
  const apptBy = new Map(appts.map(a => [String(a._id), a]));
  const rows = ids.map(id => {
    const a = apptBy.get(id) || { booked: 0, attended: 0, noShows: 0, cancelled: 0, hours: 0 };
    const p = providers.get(id);
    const rev = revenueBy.get(id) || 0;
    const labour = Math.round((p?.hourlyCostCents || 0) * a.hours);
    const commission = Math.round((rev * (p?.commissionPct || 0)) / 100);
    return {
      provider: p?.displayName || 'Removed provider', attended: a.attended, hours: round1(a.hours), showRate: pct(a.attended, a.attended + a.noShows + a.cancelled),
      revenue: rev, revenuePerHour: a.hours > 0 ? Math.round(rev / a.hours) : null, labourCost: labour, commission, contribution: rev - labour - commission,
    };
  }).sort((x, y) => y.revenue - x.revenue);
  return {
    view: 'providers', title: 'Provider performance', range: iso(range),
    summary: [
      { label: 'Providers with activity', value: rows.length, unit: 'count' },
      { label: 'Attended hours', value: round1(rows.reduce((s, r) => s + r.hours, 0)), unit: 'hours' },
      { label: 'Attributed revenue', value: rows.reduce((s, r) => s + r.revenue, 0), unit: 'cents' },
      { label: 'Contribution', value: rows.reduce((s, r) => s + r.contribution, 0), unit: 'cents' },
    ],
    tables: [{
      key: 'providers', title: 'By provider', note: 'Contribution = attributed revenue − hourly cost × attended hours − commission.',
      columns: [col('provider', 'Provider'), col('attended', 'Attended', 'count'), col('hours', 'Hours', 'hours'), col('showRate', 'Show rate', 'percent'), col('revenue', 'Revenue', 'cents'), col('revenuePerHour', 'Revenue / hour', 'cents_per_hour'), col('labourCost', 'Labour cost', 'cents'), col('commission', 'Commission', 'cents'), col('contribution', 'Contribution', 'cents')],
      rows,
    }],
  };
}

async function treatmentsView({ clinicId, range }: ViewContext): Promise<ReportView> {
  const tz = await reportTimezone(clinicId);
  const [appts, f] = await Promise.all([
    Appointment.aggregate([
      { $match: { clinicId: oid(clinicId), deletedAt: null, startsAt: { $gte: range.start, $lte: range.end }, status: { $in: ATTENDED } } },
      { $group: { _id: '$treatmentId', attended: { $sum: 1 }, listCents: { $sum: '$priceCents' } } },
    ]),
    paymentFacets(clinicId, range, tz),
  ]);
  const revenueBy = new Map(f.byTreatment.map(r => [String(r._id), r.cents]));
  const ids = [...new Set([...appts.map(a => String(a._id)), ...f.byTreatment.filter(r => r._id).map(r => String(r._id))])];
  const treatments = await names<{ _id: unknown; name: string; costOfGoodsCents?: number }>(Treatment as never, ids.map(oid), 'name');
  const apptBy = new Map(appts.map(a => [String(a._id), a]));
  const rows = ids.map(id => {
    const a = apptBy.get(id) || { attended: 0, listCents: 0 };
    const rev = revenueBy.get(id) || 0;
    const cogs = (treatments.get(id)?.costOfGoodsCents || 0) * a.attended;
    return { treatment: treatments.get(id)?.name || 'Removed treatment', attended: a.attended, revenue: rev, avgRevenue: a.attended ? Math.round(rev / a.attended) : null, productCost: cogs, grossProfit: rev - cogs, margin: rev > 0 ? round1(((rev - cogs) / rev) * 100) : null };
  }).sort((x, y) => y.grossProfit - x.grossProfit);
  return {
    view: 'treatments', title: 'Treatment profitability', range: iso(range),
    summary: [
      { label: 'Treatments delivered', value: rows.reduce((s, r) => s + r.attended, 0), unit: 'count' },
      { label: 'Revenue', value: rows.reduce((s, r) => s + r.revenue, 0), unit: 'cents' },
      { label: 'Product cost', value: rows.reduce((s, r) => s + r.productCost, 0), unit: 'cents' },
      { label: 'Gross profit', value: rows.reduce((s, r) => s + r.grossProfit, 0), unit: 'cents' },
    ],
    tables: [{
      key: 'treatments', title: 'By treatment', note: 'Product cost = cost of goods per treatment × treatments delivered. Set costs on the Treatments page.',
      columns: [col('treatment', 'Treatment'), col('attended', 'Delivered', 'count'), col('revenue', 'Revenue', 'cents'), col('avgRevenue', 'Avg revenue', 'cents'), col('productCost', 'Product cost', 'cents'), col('grossProfit', 'Gross profit', 'cents'), col('margin', 'Margin', 'percent')],
      rows,
    }],
  };
}

async function marketing({ clinicId, range }: ViewContext): Promise<ReportView> {
  const id = oid(clinicId);
  const cohort = await Patient.aggregate([
    { $match: { clinicId: id, deletedAt: null, mergedIntoId: null, createdAt: { $gte: range.start, $lte: range.end } } },
    { $project: { source: { $ifNull: ['$leadSource', { $ifNull: ['$utm.source', { $ifNull: ['$source', 'Unknown'] }] }] } } },
  ]);
  const ids = cohort.map(p => p._id);
  const [attended, paid] = ids.length
    ? await Promise.all([
        Appointment.aggregate([{ $match: { clinicId: id, deletedAt: null, patientId: { $in: ids }, status: { $in: ATTENDED } } }, { $group: { _id: '$patientId' } }]),
        Payment.aggregate([{ $match: { clinicId: id, patientId: { $in: ids }, status: 'succeeded' } }, { $group: { _id: '$patientId', cents: { $sum: '$amountCents' } } }]),
      ])
    : [[], []];
  const attendedSet = new Set(attended.map((a: { _id: unknown }) => String(a._id)));
  const paidBy = new Map(paid.map((p: { _id: unknown; cents: number }) => [String(p._id), p.cents]));
  const bySource = new Map<string, { leads: number; converted: number; revenue: number }>();
  for (const p of cohort) {
    const key = String(p.source || 'Unknown').trim() || 'Unknown';
    const row = bySource.get(key) || { leads: 0, converted: 0, revenue: 0 };
    row.leads += 1;
    if (attendedSet.has(String(p._id))) row.converted += 1;
    row.revenue += paidBy.get(String(p._id)) || 0;
    bySource.set(key, row);
  }
  const rows = [...bySource.entries()].map(([source, r]) => ({ source, leads: r.leads, converted: r.converted, conversion: pct(r.converted, r.leads), revenue: r.revenue, revenuePerLead: r.leads ? Math.round(r.revenue / r.leads) : null })).sort((a, b) => b.revenue - a.revenue || b.leads - a.leads);
  const total = rows.reduce((s, r) => ({ leads: s.leads + r.leads, converted: s.converted + r.converted, revenue: s.revenue + r.revenue }), { leads: 0, converted: 0, revenue: 0 });
  return {
    view: 'marketing', title: 'Marketing', range: iso(range),
    summary: [
      { label: 'New leads and patients', value: total.leads, unit: 'count' },
      { label: 'Attended a visit', value: total.converted, unit: 'count' },
      { label: 'Lead to patient', value: pct(total.converted, total.leads), unit: 'percent' },
      { label: 'Revenue from this cohort', value: total.revenue, unit: 'cents' },
    ],
    tables: [{
      key: 'sources', title: 'By lead source', note: 'Everyone created in the period, followed to today: did they attend a visit and what have they paid. Ad cost, cost per lead and ROAS are on the Ad campaigns tab.',
      columns: [col('source', 'Lead source'), col('leads', 'New', 'count'), col('converted', 'Attended', 'count'), col('conversion', 'Conversion', 'percent'), col('revenue', 'Revenue', 'cents'), col('revenuePerLead', 'Revenue / lead', 'cents')],
      rows,
    }],
  };
}

export interface CampaignTotals { spendCents: number; leads: number; booked: number; patients: number; revenueCents: number }
/** Pure: the standard paid-acquisition ratios. null when the input needed is zero. */
export function acquisitionMetrics(t: CampaignTotals) {
  const div = (a: number, b: number) => (b > 0 ? Math.round(a / b) : null);
  const cac = div(t.spendCents, t.patients);
  const ltv = div(t.revenueCents, t.patients);
  return {
    cpl: div(t.spendCents, t.leads),
    costPerBooking: div(t.spendCents, t.booked),
    cac,
    roas: t.spendCents > 0 ? Math.round((t.revenueCents / t.spendCents) * 100) / 100 : null,
    ltvToCac: cac && ltv !== null ? Math.round((ltv / cac) * 10) / 10 : null,
  };
}

const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();

/**
 * Paid acquisition by campaign (M4.1). A lead belongs to a campaign when its Meta campaign id (Lead Ads, or utm_id)
 * or its utm_campaign matches the campaign's id or name. Leads are people created in the period; each is followed
 * to today (booked a visit, became a patient, what they have paid).
 */
async function campaigns({ clinicId, range }: ViewContext): Promise<ReportView> {
  const id = oid(clinicId);
  const startDay = range.start.toISOString().slice(0, 10), endDay = range.end.toISOString().slice(0, 10);
  const [spend, cohort] = await Promise.all([
    AdSpend.aggregate([
      { $match: { clinicId: id, date: { $gte: startDay, $lte: endDay } } },
      { $group: { _id: { platform: '$platform', campaignId: '$campaignId', campaignName: '$campaignName' }, spendCents: { $sum: '$spendCents' }, impressions: { $sum: '$impressions' }, clicks: { $sum: '$clicks' }, platformLeads: { $sum: '$platformLeads' } } },
    ]),
    Patient.find({ clinicId: id, deletedAt: null, mergedIntoId: null, createdAt: { $gte: range.start, $lte: range.end } }).select('utm adRef leadSource').lean(),
  ]);
  const ids = cohort.map(p => p._id);
  const [booked, attended, paid] = ids.length ? await Promise.all([
    Appointment.distinct('patientId', { clinicId: id, deletedAt: null, patientId: { $in: ids }, status: { $ne: 'rescheduled' } }),
    Appointment.distinct('patientId', { clinicId: id, deletedAt: null, patientId: { $in: ids }, status: { $in: ATTENDED } } as Record<string, unknown>),
    Payment.aggregate([{ $match: { clinicId: id, patientId: { $in: ids }, status: 'succeeded' } }, { $group: { _id: '$patientId', cents: { $sum: '$amountCents' } } }]),
  ]) : [[], [], []];
  const bookedSet = new Set((booked as unknown[]).map(String)), attendedSet = new Set((attended as unknown[]).map(String));
  const paidBy = new Map((paid as Array<{ _id: unknown; cents: number }>).map(p => [String(p._id), p.cents]));

  type Row = { platform: string; campaign: string; campaignId: string | null; spendCents: number; impressions: number; clicks: number; platformLeads: number; leads: number; booked: number; patients: number; revenueCents: number };
  const rows = new Map<string, Row>();
  const byId = new Map<string, string>(), byName = new Map<string, string>();
  for (const s of spend) {
    const key = `${s._id.platform}|${s._id.campaignId || norm(s._id.campaignName)}`;
    const r = rows.get(key) || { platform: s._id.platform, campaign: s._id.campaignName || s._id.campaignId || 'Unnamed campaign', campaignId: s._id.campaignId || null, spendCents: 0, impressions: 0, clicks: 0, platformLeads: 0, leads: 0, booked: 0, patients: 0, revenueCents: 0 };
    r.spendCents += s.spendCents; r.impressions += s.impressions; r.clicks += s.clicks; r.platformLeads += s.platformLeads;
    rows.set(key, r);
    if (s._id.campaignId) byId.set(String(s._id.campaignId), key);
    if (s._id.campaignName) byName.set(norm(s._id.campaignName), key);
  }
  let unattributedPaid = 0;
  for (const p of cohort) {
    const cId = p.adRef?.campaignId ? String(p.adRef.campaignId) : null;
    const cName = norm(p.utm?.campaign);
    let key = (cId && byId.get(cId)) || (cName && byName.get(cName)) || null;
    if (!key && (cId || cName)) {
      // A tagged lead whose campaign had no spend in the period (organic boost, or spend not imported yet).
      key = `tagged|${cId || cName}`;
      if (!rows.has(key)) rows.set(key, { platform: p.adRef?.platform || p.utm?.source || 'other', campaign: p.utm?.campaign || cId || 'Unknown', campaignId: cId, spendCents: 0, impressions: 0, clicks: 0, platformLeads: 0, leads: 0, booked: 0, patients: 0, revenueCents: 0 });
    }
    if (!key) { if (paidBy.get(String(p._id))) unattributedPaid += 1; continue; }
    const r = rows.get(key)!;
    r.leads += 1;
    if (bookedSet.has(String(p._id))) r.booked += 1;
    if (attendedSet.has(String(p._id))) r.patients += 1;
    r.revenueCents += paidBy.get(String(p._id)) || 0;
  }
  const list = [...rows.values()].sort((a, b) => b.spendCents - a.spendCents || b.revenueCents - a.revenueCents);
  const total = list.reduce((t, r) => ({ spendCents: t.spendCents + r.spendCents, leads: t.leads + r.leads, booked: t.booked + r.booked, patients: t.patients + r.patients, revenueCents: t.revenueCents + r.revenueCents }), { spendCents: 0, leads: 0, booked: 0, patients: 0, revenueCents: 0 });
  const tm = acquisitionMetrics(total);
  return {
    view: 'campaigns', title: 'Ad campaigns', range: iso(range),
    summary: [
      { label: 'Ad spend', value: total.spendCents, unit: 'cents' },
      { label: 'Cost per lead', value: tm.cpl, unit: 'cents' },
      { label: 'Cost to acquire a patient', value: tm.cac, unit: 'cents' },
      { label: 'Return on ad spend', value: tm.roas, unit: 'number' },
    ],
    tables: [{
      key: 'campaigns', title: 'By campaign',
      note: `Leads are matched to campaigns by Meta campaign id or utm_campaign. ROAS = revenue from those patients ÷ spend (2.5 = $2.50 back per $1). ${unattributedPaid ? `${unattributedPaid} paying new patient(s) had no campaign tag.` : ''}`.trim(),
      columns: [col('campaign', 'Campaign'), col('platform', 'Platform'), col('spend', 'Spend', 'cents'), col('clicks', 'Clicks', 'count'), col('leads', 'Leads', 'count'), col('cpl', 'Cost / lead', 'cents'), col('booked', 'Booked', 'count'), col('costPerBooking', 'Cost / booking', 'cents'), col('patients', 'Patients', 'count'), col('cac', 'CAC', 'cents'), col('revenue', 'Revenue', 'cents'), col('roas', 'ROAS', 'number'), col('ltvToCac', 'LTV : CAC', 'number')],
      rows: list.map(r => { const m = acquisitionMetrics(r); return { campaign: r.campaign, platform: r.platform, spend: r.spendCents, clicks: r.clicks, leads: r.leads, cpl: m.cpl, booked: r.booked, costPerBooking: m.costPerBooking, patients: r.patients, cac: m.cac, revenue: r.revenueCents, roas: m.roas, ltvToCac: m.ltvToCac }; }),
    }],
  };
}

async function equipment({ clinicId, range }: ViewContext): Promise<ReportView> {
  const rows = await getEquipmentRoi(clinicId, range);
  return {
    view: 'equipment', title: 'Equipment ROI', range: iso(range),
    summary: [
      { label: 'Equipment revenue', value: rows.reduce((s, r) => s + r.revenueCents, 0), unit: 'cents' },
      { label: 'Running cost', value: rows.reduce((s, r) => s + r.runningCostCents, 0), unit: 'cents' },
      { label: 'Net', value: rows.reduce((s, r) => s + r.netCents, 0), unit: 'cents' },
    ],
    tables: [{
      key: 'equipment', title: 'By device', note: 'Revenue comes from attended treatments that need the device; a treatment needing several devices is split between them.',
      columns: [col('name', 'Equipment'), col('appointments', 'Treatments', 'count'), col('revenue', 'Revenue', 'cents'), col('runningCost', 'Running cost', 'cents'), col('net', 'Net', 'cents'), col('roi', 'ROI', 'percent'), col('payback', 'Payback (months)', 'number')],
      rows: rows.map(r => ({ name: r.name, appointments: r.appointments, revenue: r.revenueCents, runningCost: r.runningCostCents, net: r.netCents, roi: r.roiPct, payback: r.paybackMonths })),
    }],
  };
}

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

async function heatmap({ clinicId, range }: ViewContext): Promise<ReportView> {
  const tz = await reportTimezone(clinicId);
  const rows = await Appointment.aggregate([
    { $match: { clinicId: oid(clinicId), deletedAt: null, startsAt: { $gte: range.start, $lte: range.end }, status: { $nin: ['cancelled', 'no_show', 'rescheduled'] } } },
    { $group: {
      _id: { d: { $isoDayOfWeek: { date: '$startsAt', timezone: tz } }, h: { $hour: { date: '$startsAt', timezone: tz } } },
      bookings: { $sum: 1 },
      revenue: { $sum: { $cond: [{ $in: ['$status', ATTENDED] }, '$priceCents', 0] } },
    } },
  ]);
  const bookings = DAY_NAMES.map(() => Array(24).fill(0));
  const revenueCents = DAY_NAMES.map(() => Array(24).fill(0));
  for (const r of rows) { bookings[r._id.d - 1][r._id.h] = r.bookings; revenueCents[r._id.d - 1][r._id.h] = r.revenue; }
  const used = rows.map(r => r._id.h);
  const first = Math.min(8, ...used);
  const last = Math.max(19, ...used);
  const hours = Array.from({ length: last - first + 1 }, (_, i) => first + i);
  const busiest = [...rows].sort((a, b) => b.bookings - a.bookings)[0];
  return {
    view: 'heatmap', title: 'Bookings and revenue by day and hour', range: iso(range),
    summary: [
      { label: 'Bookings', value: rows.reduce((s, r) => s + r.bookings, 0), unit: 'count' },
      { label: 'Attended revenue (list price)', value: rows.reduce((s, r) => s + r.revenue, 0), unit: 'cents' },
      { label: `Busiest slot: ${busiest ? `${DAY_NAMES[busiest._id.d - 1]} ${String(busiest._id.h).padStart(2, '0')}:00` : '—'}`, value: busiest?.bookings ?? null, unit: 'count' },
    ],
    heatmap: { days: DAY_NAMES, hours, bookings, revenueCents, timezone: tz },
    tables: [{
      key: 'slots', title: `Slots (${tz})`, columns: [col('day', 'Day'), col('hour', 'Hour'), col('bookings', 'Bookings', 'count'), col('revenue', 'Attended revenue', 'cents')],
      rows: rows.sort((a, b) => a._id.d - b._id.d || a._id.h - b._id.h).map(r => ({ day: DAY_NAMES[r._id.d - 1], hour: `${String(r._id.h).padStart(2, '0')}:00`, bookings: r.bookings, revenue: r.revenue })),
    }],
  };
}

const ROLLUP_KEYS = ['revenue', 'revenue_per_hour', 'appointments_attended', 'new_patients', 'schedule_efficiency', 'room_utilization', 'outstanding_balance'];
const rollupColumns = (first: ReportColumn) => [first, ...ROLLUP_KEYS.map(k => { const d = KPI_BY_KEY.get(k)!; return col(k, d.name, d.unit as ColumnUnit); }), col('score', 'Targets met', 'percent')];
const rollupRow = (o: KpiOverview): ReportRow => ({ ...Object.fromEntries(ROLLUP_KEYS.map(k => [k, o.metrics.find(m => m.key === k)?.value ?? null])), score: o.score });

async function locations({ clinicId, range }: ViewContext): Promise<ReportView> {
  const store = tenantContext.get();
  if (!store) throw Errors.BadRequest('Tenant context is required');
  const locs = await tenantContext.run({ ...store, locationId: undefined }, () => Location.find({ deletedAt: null }).sort({ isDefault: -1, name: 1 }).lean());
  const rows: ReportRow[] = [];
  for (const loc of locs) {
    const o = await tenantContext.run({ ...store, locationId: String(loc._id) }, () => getKpiOverview(clinicId, range));
    rows.push({ location: loc.name, ...rollupRow(o) });
  }
  const all = await tenantContext.run({ ...store, locationId: undefined }, () => getKpiOverview(clinicId, range));
  return {
    view: 'locations', title: 'Locations compared', range: iso(range),
    summary: [{ label: 'Locations', value: locs.length, unit: 'count' }, { label: 'Clinic net revenue', value: all.metrics.find(m => m.key === 'revenue')?.value ?? null, unit: 'cents' }],
    tables: [{ key: 'locations', title: 'By location', note: 'Room utilization and outstanding balance cover records assigned to each location.', columns: rollupColumns(col('location', 'Location')), rows: [...rows, { location: 'All locations', ...rollupRow(all) }] }],
  };
}

async function clinics({ range, agencyId }: ViewContext): Promise<ReportView> {
  const store = tenantContext.get();
  if (!agencyId || !store) throw Errors.Forbidden('The clinic roll-up is for agency accounts');
  const list = await tenantContext.bypass(() => Clinic.find({ agencyId: oid(agencyId), deletedAt: null }).sort({ name: 1 }).select('name').lean());
  const rows: ReportRow[] = [];
  for (const c of list) {
    const o = await tenantContext.run({ ...store, clinicId: String(c._id), locationId: undefined, defaultLocationId: undefined }, () => getKpiOverview(String(c._id), range));
    rows.push({ clinic: c.name, ...rollupRow(o) });
  }
  return {
    view: 'clinics', title: 'Clinics compared', range: iso(range),
    summary: [{ label: 'Clinics', value: list.length, unit: 'count' }, { label: 'Agency net revenue', value: rows.reduce((s, r) => s + (Number(r.revenue) || 0), 0), unit: 'cents' }],
    tables: [{ key: 'clinics', title: 'By clinic', columns: rollupColumns(col('clinic', 'Clinic')), rows }],
  };
}

const BUILDERS: Record<ReportViewKey, (ctx: ViewContext) => Promise<ReportView>> = {
  executive, revenue, marketing, campaigns, providers: providersView, treatments: treatmentsView, equipment, heatmap, locations, clinics,
};

export function buildReportView(view: ReportViewKey, ctx: ViewContext): Promise<ReportView> {
  return BUILDERS[view](ctx);
}

/** CSV for one table. Money is written in dollars with two decimals; percentages as numbers. */
export function tableToCsv(table: ReportTable): string {
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s; // spreadsheet formula injection guard
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const fmt = (v: unknown, unit: ColumnUnit, row: ReportRow) => {
    if (v === null || v === undefined || v === '') return '';
    // Executive table mixes units per row: the row carries its own unit.
    const u = unit === 'number' && typeof row.unit === 'string' ? (row.unit as ColumnUnit) : unit;
    return (u === 'cents' || u === 'cents_per_hour') && typeof v === 'number' ? (v / 100).toFixed(2) : v;
  };
  const header = table.columns.map(c => esc(c.unit === 'cents' || c.unit === 'cents_per_hour' ? `${c.label} ($)` : c.unit === 'percent' ? `${c.label} (%)` : c.label)).join(',');
  const lines = table.rows.map(r => table.columns.map(c => esc(fmt(r[c.key], c.unit, r))).join(','));
  return [header, ...lines].join('\n') + '\n';
}
