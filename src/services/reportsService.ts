import { Types } from 'mongoose';
import { Appointment, Opportunity, Payment } from '../models';
import type { ReportsData } from '../types/gohighlevel.types';
import type { DateRange } from '../utils/dateRange';
import { calculateHeatmapData } from './roomHeatmapService';

const primeHours = [10, 11, 12, 13, 14, 15, 16, 17];

export async function getReportsData(clinicId: string, { start, end }: DateRange): Promise<ReportsData & { totalOpportunityValue: number }> {
  const id = new Types.ObjectId(clinicId);
  const dates = { $gte: start, $lte: end };
  const completed = { $in: ['$status', ['completed', 'showed']] };
  const [appointments, payments, opportunities, heatmap] = await Promise.all([
    Appointment.aggregate([
      { $match: { clinicId: id, startsAt: dates, deletedAt: null, status: { $ne: 'rescheduled' } } },
      { $group: {
        _id: null,
        total: { $sum: 1 },
        completed: { $sum: { $cond: [completed, 1, 0] } },
        cancelled: { $sum: { $cond: [{ $in: ['$status', ['cancelled', 'canceled', 'no_show']] }, 1, 0] } },
        completedHours: { $sum: { $cond: [completed, { $max: [0, { $divide: [{ $subtract: ['$endsAt', '$startsAt'] }, 3600000] }] }, 0] } },
      } },
    ]),
    Payment.aggregate([
      { $match: { clinicId: id, paidAt: dates, status: 'succeeded' } },
      { $group: { _id: null, cents: { $sum: '$amountCents' } } },
    ]),
    Opportunity.aggregate([
      { $match: { clinicId: id, openedAt: dates, deletedAt: null } },
      { $group: { _id: null, cents: { $sum: '$estimatedValueCents' } } },
    ]),
    calculateHeatmapData(id, start, end, false),
  ]);

  const totalRevenue = (payments[0]?.cents ?? 0) / 100;
  const totalOpportunityValue = (opportunities[0]?.cents ?? 0) / 100;
  const { total = 0, completed: completedCount = 0, cancelled = 0, completedHours = 0 } = appointments[0] ?? {};
  const { data: rooms, uniqueDays } = heatmap;
  const avgUtilization = rooms.length ? Math.round(rooms.reduce((sum, room) => sum + room.utilPct, 0) / rooms.length) : 0;
  const primeBookings = rooms.reduce((sum, room) => sum + primeHours.reduce((count, hour) => count + (room.hours[hour]?.booked ?? 0), 0), 0);
  const primeSlots = rooms.length * primeHours.length * uniqueDays;
  const primeHourUtilization = primeSlots ? Math.min(100, Math.round(primeBookings / primeSlots * 100)) : 0;
  const idleTimePercentage = rooms.length ? 100 - avgUtilization : 0;
  const avgRevenuePerHour = completedHours ? Math.round(totalRevenue / completedHours) : 0;
  const dailyRevenue = totalRevenue / uniqueDays;
  const currentAnnual = Math.round(dailyRevenue * 250);
  const canProject = completedCount >= 5 && uniqueDays >= 2 && totalRevenue > 0;
  const combinedLift = canProject ? Math.round(currentAnnual * 0.35) : 0;

  return {
    currentAnnual,
    totalRevenue,
    totalOpportunityValue,
    totalAppointments: total,
    completedAppointments: completedCount,
    cancelledAppointments: cancelled,
    avgUtilization,
    primeHourUtilization,
    idleTimePercentage,
    avgRevenuePerAppointment: completedCount ? Math.round(totalRevenue / completedCount) : 0,
    avgRevenuePerHour,
    avgRevenuePerDay: Math.round(dailyRevenue),
    projections: {
      utilIncrease: canProject ? Math.round(currentAnnual * 0.22) : 0,
      primeIncrease: canProject ? Math.round(currentAnnual * 0.18) : 0,
      combinedLift,
      capacityIncrease: canProject ? 22 : 0,
      idleReduction: canProject ? 28 : 0,
      primeHQIncrease: canProject ? 20 : 0,
      totalUpside: combinedLift,
    },
    successMetrics: [
      { metric: 'Room Utilization', target: '+15–30% increase', current: rooms.length ? `${avgUtilization}% current` : 'No active rooms', status: avgUtilization >= 65 ? 'on_track' : avgUtilization >= 45 ? 'needs_attention' : 'critical' },
      { metric: 'Prime-Hour High-Ticket', target: '+20% occupancy', current: rooms.length ? `${primeHourUtilization}% current` : 'No active rooms', status: primeHourUtilization >= 60 ? 'on_track' : primeHourUtilization >= 40 ? 'needs_attention' : 'critical' },
      { metric: 'Idle Room Time', target: '-25% reduction', current: rooms.length ? `${idleTimePercentage}% current` : 'No active rooms', status: !rooms.length ? 'needs_attention' : idleTimePercentage <= 25 ? 'on_track' : idleTimePercentage <= 40 ? 'needs_attention' : 'critical' },
      { metric: 'Revenue per Provider Hour', target: 'Measurable increase', current: completedHours ? `$${avgRevenuePerHour}/hr current` : 'No completed provider hours', status: avgRevenuePerHour >= 200 ? 'on_track' : avgRevenuePerHour >= 100 ? 'needs_attention' : 'critical' },
    ],
    dateRange: { startDate: start.toISOString(), endDate: end.toISOString() },
    uniqueDays,
  };
}
