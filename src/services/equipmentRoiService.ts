import { Types } from 'mongoose';
import { Appointment } from '../models';
import { Equipment } from '../models/Equipment';
import { Treatment } from '../models/Treatment';
import { DateRange } from '../utils/dateRange';
import { toCents } from '../utils/money';

const DAYS_PER_MONTH = 30.4375;
const COUNTED_STATUSES = ['completed', 'showed'];

export interface EquipmentRoi {
  equipmentId: string;
  name: string;
  purchaseCostCents: number;
  monthlyCostCents: number;
  appointments: number;
  revenueCents: number;
  runningCostCents: number;
  netCents: number;
  /** (revenue − running cost) ÷ (purchase cost + running cost) × 100; null when nothing was invested. */
  roiPct: number | null;
  /** Months of this period's monthly net needed to earn back the purchase cost; null if net ≤ 0 or no purchase cost. */
  paybackMonths: number | null;
}

/**
 * Equipment ROI for a period.
 * - Revenue: price of completed appointments whose treatment lists the equipment in `required_equipment`
 *   (matched by equipment name or id). A treatment needing several machines splits its revenue equally,
 *   so the totals never double-count.
 * - Running cost: monthly cost × months in the period.
 */
export async function getEquipmentRoi(clinicId: string, range: DateRange): Promise<EquipmentRoi[]> {
  const [equipment, treatments] = await Promise.all([
    Equipment.find({}).sort({ createdAt: 1 }).lean(),
    Treatment.find({ required_equipment: { $exists: true, $ne: [] } }).select('required_equipment').lean(),
  ]);
  if (!equipment.length) return [];

  const keyToEquipment = new Map<string, string>();
  for (const e of equipment) { keyToEquipment.set(String(e._id), String(e._id)); keyToEquipment.set(e.name.trim().toLowerCase(), String(e._id)); }

  // treatmentId -> distinct equipment ids it needs
  const needs = new Map<string, string[]>();
  for (const t of treatments) {
    const ids = new Set<string>();
    for (const ref of t.required_equipment || []) {
      const id = keyToEquipment.get(String(ref)) || keyToEquipment.get(String(ref).trim().toLowerCase());
      if (id) ids.add(id);
    }
    if (ids.size) needs.set(String(t._id), [...ids]);
  }

  const rows = needs.size
    ? await Appointment.aggregate([
        { $match: { clinicId: new Types.ObjectId(clinicId), deletedAt: null, status: { $in: COUNTED_STATUSES }, startsAt: { $gte: range.start, $lte: range.end }, treatmentId: { $in: [...needs.keys()].map(id => new Types.ObjectId(id)) } } },
        { $group: { _id: '$treatmentId', revenueCents: { $sum: '$priceCents' }, count: { $sum: 1 } } },
      ])
    : [];

  const revenue = new Map<string, { cents: number; count: number }>();
  for (const row of rows) {
    const ids = needs.get(String(row._id)) || [];
    for (const id of ids) {
      const cur = revenue.get(id) || { cents: 0, count: 0 };
      cur.cents += Math.round(row.revenueCents / ids.length);
      cur.count += row.count;
      revenue.set(id, cur);
    }
  }

  const months = Math.max(0, (range.end.getTime() - range.start.getTime()) / 86_400_000 / DAYS_PER_MONTH);
  return equipment.map(e => {
    const id = String(e._id);
    const monthly = e.monthlyCostCents ?? toCents(e.monthly_cost || 0);
    const purchase = e.purchaseCostCents || 0;
    const rev = revenue.get(id) || { cents: 0, count: 0 };
    const running = Math.round(monthly * months);
    const net = rev.cents - running;
    const invested = purchase + running;
    const monthlyNet = months > 0 ? net / months : 0;
    return {
      equipmentId: id, name: e.name, purchaseCostCents: purchase, monthlyCostCents: monthly,
      appointments: rev.count, revenueCents: rev.cents, runningCostCents: running, netCents: net,
      roiPct: invested > 0 ? Math.round((net / invested) * 1000) / 10 : null,
      paybackMonths: purchase > 0 && monthlyNet > 0 ? Math.round((purchase / monthlyNet) * 10) / 10 : null,
    };
  });
}
