import { Types } from 'mongoose';
import { Appointment } from '../models';
import { DateRange } from '../utils/dateRange';
import { ATTENDED_STATUSES, INACTIVE_STATUSES } from './lifecycleService';

export interface ConsultConversion {
  consultsBooked: number;
  consultsAttended: number;
  noShows: number;
  /** Attended consults followed by a treatment appointment (booked or attended). */
  converted: number;
  /** converted ÷ attended consults, 0–100; null when no consult was attended. */
  conversionRate: number | null;
  /** attended ÷ (attended + no-shows), 0–100; null when none were due. */
  showRate: number | null;
  avgDaysToTreatment: number | null;
}

export interface ConsultLike { patientId: unknown; startsAt: Date; status: string }
export interface TreatmentLike { patientId: unknown; startsAt: Date }

/** Pure calculation so it can be unit-tested without a database. */
export function calculateConversion(consults: ConsultLike[], treatments: TreatmentLike[]): ConsultConversion {
  const booked = consults.filter(c => c.status !== 'rescheduled' && c.status !== 'cancelled');
  const attended = booked.filter(c => ATTENDED_STATUSES.includes(c.status));
  const noShows = booked.filter(c => c.status === 'no_show').length;

  const byPatient = new Map<string, Date[]>();
  for (const t of treatments) { const k = String(t.patientId); (byPatient.get(k) || byPatient.set(k, []).get(k)!).push(t.startsAt); }
  for (const list of byPatient.values()) list.sort((a, b) => +a - +b);

  let converted = 0, totalDays = 0;
  for (const c of attended) {
    const next = (byPatient.get(String(c.patientId)) || []).find(d => +d >= +c.startsAt);
    if (next) { converted++; totalDays += (+next - +c.startsAt) / 86_400_000; }
  }
  const due = attended.length + noShows;
  return {
    consultsBooked: booked.length,
    consultsAttended: attended.length,
    noShows,
    converted,
    conversionRate: attended.length ? Math.round((converted / attended.length) * 1000) / 10 : null,
    showRate: due ? Math.round((attended.length / due) * 1000) / 10 : null,
    avgDaysToTreatment: converted ? Math.round((totalDays / converted) * 10) / 10 : null,
  };
}

export async function getConsultConversion(clinicId: string, range: DateRange): Promise<ConsultConversion> {
  const cid = new Types.ObjectId(clinicId);
  const consults = await Appointment.find({ clinicId: cid, deletedAt: null, type: 'consult', startsAt: { $gte: range.start, $lte: range.end } }).select('patientId startsAt status').lean();
  if (!consults.length) return calculateConversion([], []);
  const patientIds = [...new Set(consults.map(c => String(c.patientId)))].map(id => new Types.ObjectId(id));
  const treatments = await Appointment.find({
    clinicId: cid, deletedAt: null, type: { $ne: 'consult' }, patientId: { $in: patientIds },
    status: { $nin: INACTIVE_STATUSES as any[] }, startsAt: { $gte: range.start },
  }).select('patientId startsAt').lean();
  return calculateConversion(consults as ConsultLike[], treatments as TreatmentLike[]);
}
