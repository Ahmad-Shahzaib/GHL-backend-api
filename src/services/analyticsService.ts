import { Types } from 'mongoose';
import { Appointment, Opportunity, Patient, Payment, Pipeline } from '../models';
import { DateRange } from '../utils/dateRange';
import { getConsultConversion } from './conversionService';
import { getKpiOverview } from './kpi/engine';

const clinic = (clinicId: string) => new Types.ObjectId(clinicId);

export async function getKpiData(clinicId: string, range: DateRange) {
  const id = clinic(clinicId);
  const [patientsRows, opportunityRows, appointmentRows, paymentRows, revenueTrend, contactsTrend, opportunitiesTrend] = await Promise.all([
    Patient.aggregate([{ $match: { clinicId: id, createdAt: { $gte: range.start, $lte: range.end } } }, { $count: 'total' }]),
    Opportunity.aggregate([{ $match: { clinicId: id, openedAt: { $gte: range.start, $lte: range.end } } }, { $group: { _id: null, total: { $sum: 1 }, valueCents: { $sum: '$estimatedValueCents' }, won: { $sum: { $cond: [{ $eq: ['$status', 'won'] }, 1, 0] } }, closeDays: { $avg: { $cond: [{ $and: ['$closedAt', { $gt: ['$closedAt', '$openedAt'] }] }, { $divide: [{ $subtract: ['$closedAt', '$openedAt'] }, 86400000] }, null] } } } }]),
    Appointment.aggregate([{ $match: { clinicId: id, status: { $ne: 'rescheduled' }, startsAt: { $gte: range.start, $lte: range.end } } }, { $group: { _id: null, total: { $sum: 1 }, completedHours: { $sum: { $cond: [{ $in: ['$status', ['completed', 'showed']] }, { $divide: [{ $subtract: ['$endsAt', '$startsAt'] }, 3600000] }, 0] } }, noShows: { $sum: { $cond: [{ $eq: ['$status', 'no_show'] }, 1, 0] } } } }]),
    Payment.aggregate([{ $match: { clinicId: id, paidAt: { $gte: range.start, $lte: range.end }, status: 'succeeded' } }, { $group: { _id: null, revenueCents: { $sum: '$amountCents' }, count: { $sum: 1 } } }]),
    Payment.aggregate([{ $match: { clinicId: id, paidAt: { $gte: range.start, $lte: range.end }, status: 'succeeded' } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$paidAt', timezone: 'UTC' } }, revenueCents: { $sum: '$amountCents' } } }, { $sort: { _id: 1 } }]),
    Patient.aggregate([{ $match: { clinicId: id, createdAt: { $gte: range.start, $lte: range.end } } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } }, count: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
    Opportunity.aggregate([{ $match: { clinicId: id, openedAt: { $gte: range.start, $lte: range.end } } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$openedAt', timezone: 'UTC' } }, count: { $sum: 1 }, valueCents: { $sum: '$estimatedValueCents' } } }, { $sort: { _id: 1 } }]),
  ]);
  // Health score = share of KPI targets met (KPI engine), not a fixed formula.
  const overview = await getKpiOverview(clinicId, range);
  const systemScore = overview.score ?? 0;
  const patients = patientsRows[0]?.total || 0; const opp = opportunityRows[0] || {}; const appt = appointmentRows[0] || {}; const pay = paymentRows[0] || {};
  const revenue = (pay.revenueCents || 0) / 100; const pipeline = (opp.valueCents || 0) / 100; const conversionRate = patients ? (opp.won || 0) / patients * 100 : 0; const hours = Math.max(0, appt.completedHours || 0); const metric = (k: string) => overview.metrics.find(m => m.key === k)?.value ?? null; const rphCents = metric('revenue_per_hour'); const avgRevenuePerHour = rphCents !== null ? rphCents / 100 : hours ? revenue / hours : 0; const days = Math.max(1, (range.end.getTime() - range.start.getTime()) / 86400000);
  return { conversionRate, avgOpportunityValue: opp.total ? pipeline / opp.total : 0, pipelineGap: Math.max(0, 100 - conversionRate), avgRevenuePerHour, profitDensity: avgRevenuePerHour, totalContacts: patients, totalOpportunities: opp.total || 0, totalPipelineValue: pipeline, totalAppointments: appt.total || 0, totalRevenue: revenue, noShowRate: metric('no_show_rate') ?? 0, metrics: [], pipelineStats: [], contactsTrend: contactsTrend.map(row => ({ date: row._id, count: row.count })), opportunitiesTrend: opportunitiesTrend.map(row => ({ date: row._id, count: row.count, value: row.valueCents / 100 })), revenueTrend: revenueTrend.map(row => ({ date: row._id, revenue: row.revenueCents / 100 })), systemScore, healthStatus: systemScore >= 75 ? 'excellent' : systemScore >= 50 ? 'good' : systemScore >= 25 ? 'needs_attention' : 'critical', kpis: overview.metrics, avgTimeToClose: opp.closeDays || 0, leadVelocity: patients / days, opportunityVelocity: (opp.total || 0) / days, dateRange: { startDate: range.start.toISOString(), endDate: range.end.toISOString() } };
}

export async function getDashboardStats(clinicId: string, range: DateRange) {
  const id = clinic(clinicId);
  const days = Math.max(1, Math.round((range.end.getTime() - range.start.getTime()) / 86400000));

  const patientFilter = { clinicId: id, deletedAt: null, createdAt: { $gte: range.start, $lte: range.end } };

  const [patientTotal, opportunityTotals, appointmentTotal, paymentRows, recentContacts, recentOpportunities, pipelineRows, pipelines] = await Promise.all([
    Patient.countDocuments(patientFilter),
    Opportunity.aggregate([{ $match: { clinicId: id, openedAt: { $gte: range.start, $lte: range.end } } }, { $group: { _id: null, total: { $sum: 1 }, valueCents: { $sum: '$estimatedValueCents' } } }]),
    Appointment.countDocuments({ clinicId: id, deletedAt: null, status: { $nin: ['cancelled', 'rescheduled'] }, startsAt: { $gte: range.start } }),
    Payment.aggregate([{ $match: { clinicId: id, paidAt: { $gte: range.start, $lte: range.end }, status: 'succeeded' } }, { $group: { _id: null, totalCents: { $sum: '$amountCents' } } }]),
    Patient.aggregate([{ $match: patientFilter }, { $sort: { createdAt: -1 } }, { $limit: 50 }, { $project: { id: '$_id', _id: 0, firstName: 1, lastName: 1, email: 1, phone: 1, dateAdded: '$createdAt' } }]),
    Opportunity.aggregate([{ $match: { clinicId: id, openedAt: { $gte: range.start, $lte: range.end } } }, { $sort: { openedAt: -1 } }, { $limit: 50 }, { $project: { id: '$_id', _id: 0, name: '$title', monetaryValue: { $divide: ['$estimatedValueCents', 100] }, status: 1, dateAdded: '$openedAt' } }]),
    Opportunity.aggregate([{ $match: { clinicId: id, openedAt: { $gte: range.start, $lte: range.end } } }, { $group: { _id: { pipelineId: '$pipelineId', stageId: '$stageId' }, count: { $sum: 1 }, valueCents: { $sum: '$estimatedValueCents' } } }]),
    Pipeline.find({ clinicId: id }).lean(),
  ]);

  const consult = await getConsultConversion(clinicId, range);
  const upcomingAppointments = await Appointment.countDocuments({ clinicId: id, deletedAt: null, status: { $in: ['booked', 'confirmed'] }, startsAt: { $gte: new Date() } });
  const totalRevenue = (paymentRows[0]?.totalCents || 0) / 100;
  const oppValue = (opportunityTotals[0]?.valueCents || 0) / 100;
  const totalPipelineValue = oppValue;
  const totalOpportunities = opportunityTotals[0]?.total || 0;
  const avgDailyRevenue = Math.round(totalRevenue / days);
  const avgOpportunityValue = totalOpportunities > 0 ? Math.round(totalPipelineValue / totalOpportunities) : 0;
  const contactConversion = patientTotal > 0 ? Math.min(100, Math.round((totalOpportunities / patientTotal) * 100)) : 0;

  const pipelineSummary = pipelines.map(pipeline => {
    const rows = pipelineRows.filter(row => String(row._id.pipelineId) === String(pipeline._id));
    return {
      pipelineId: pipeline._id.toString(),
      pipelineName: pipeline.name,
      stageCounts: Object.fromEntries((pipeline.stages || []).map(stage => [stage.name, rows.find(row => String(row._id.stageId) === String(stage._id))?.count || 0])),
      totalItems: rows.reduce((sum, row) => sum + row.count, 0),
      totalValue: rows.reduce((sum, row) => sum + row.valueCents, 0) / 100,
    };
  });

  return {
    totalContacts: patientTotal,
    totalOpportunities,
    totalOpportunityValue: oppValue,
    totalAppointments: appointmentTotal,
    upcomingAppointments,
    consultsAttended: consult.consultsAttended,
    consultConversionRate: consult.conversionRate,
    totalRevenue,
    avgDailyRevenue,
    totalPipelineValue,
    avgOpportunityValue,
    contactConversion,
    recentContacts,
    recentOpportunities,
    pipelineSummary,
  };
}
