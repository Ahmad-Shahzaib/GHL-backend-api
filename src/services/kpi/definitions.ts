/**
 * Preset KPI definitions (M3.1). Definitions live in code so every clinic computes the same formula;
 * a clinic only stores its own targets (ClinicKpiGoal). Replace or extend this list when the final
 * preset list is agreed: the engine, API and UI all read from it.
 *
 * Units:
 *  - cents           integer cents (money)
 *  - cents_per_hour  integer cents per attended provider hour
 *  - percent         0–100, one decimal
 *  - count           whole number
 */
export type KpiUnit = 'cents' | 'cents_per_hour' | 'percent' | 'count';
export type KpiDirection = 'higher_better' | 'lower_better';
export type KpiCategory = 'revenue' | 'schedule' | 'patients' | 'capacity';

export interface MetricDefinition {
  key: string;
  name: string;
  category: KpiCategory;
  unit: KpiUnit;
  direction: KpiDirection;
  /** Plain-language formula shown to users. */
  formula: string;
  /** Default target in the metric's own unit (cents for money). null = no default. */
  defaultTarget: number | null;
  /** A snapshot of "now" that cannot be recomputed for past periods (no MoM/YoY). */
  pointInTime?: boolean;
  /** Needs the heavier inputs (rooms, consults, retention). Excluded from time series. */
  heavy?: boolean;
}

export const KPI_DEFINITIONS: MetricDefinition[] = [
  { key: 'revenue', name: 'Net revenue', category: 'revenue', unit: 'cents', direction: 'higher_better', formula: 'Successful payments received in the period, minus refunds.', defaultTarget: null },
  { key: 'revenue_per_hour', name: 'Revenue per provider hour', category: 'revenue', unit: 'cents_per_hour', direction: 'higher_better', formula: 'Net revenue ÷ hours of attended appointments.', defaultTarget: 50000 },
  { key: 'avg_ticket_value', name: 'Average ticket', category: 'revenue', unit: 'cents', direction: 'higher_better', formula: 'Net revenue ÷ attended appointments.', defaultTarget: 60000 },
  { key: 'outstanding_balance', name: 'Outstanding balance', category: 'revenue', unit: 'cents', direction: 'lower_better', formula: 'Unpaid balance on open and partly paid invoices today.', defaultTarget: null, pointInTime: true, heavy: true },
  { key: 'appointments_attended', name: 'Appointments attended', category: 'schedule', unit: 'count', direction: 'higher_better', formula: 'Appointments marked showed or completed.', defaultTarget: null },
  { key: 'schedule_efficiency', name: 'Show rate', category: 'schedule', unit: 'percent', direction: 'higher_better', formula: 'Attended ÷ (attended + no-shows + cancellations), for appointments already past.', defaultTarget: 80 },
  { key: 'no_show_rate', name: 'No-show rate', category: 'schedule', unit: 'percent', direction: 'lower_better', formula: 'No-shows ÷ (attended + no-shows + cancellations), for appointments already past.', defaultTarget: 8 },
  { key: 'schedule_gaps', name: 'Cancellation rate', category: 'schedule', unit: 'percent', direction: 'lower_better', formula: 'Cancellations ÷ (attended + no-shows + cancellations), for appointments already past.', defaultTarget: 15 },
  { key: 'room_utilization', name: 'Room utilization', category: 'capacity', unit: 'percent', direction: 'higher_better', formula: 'Booked room-hours ÷ open room-hours (8am–8pm), averaged over active rooms.', defaultTarget: 75, heavy: true },
  { key: 'prime_hour_high_ticket', name: 'Prime-hour utilization', category: 'capacity', unit: 'percent', direction: 'higher_better', formula: 'Booked room-hours ÷ open room-hours between 10am and 6pm.', defaultTarget: 70, heavy: true },
  { key: 'idle_time', name: 'Idle room time', category: 'capacity', unit: 'percent', direction: 'lower_better', formula: '100% − room utilization.', defaultTarget: 20, heavy: true },
  { key: 'new_patients', name: 'New patients', category: 'patients', unit: 'count', direction: 'higher_better', formula: 'Patient records created in the period (merged duplicates excluded).', defaultTarget: null },
  { key: 'consultation_conversion', name: 'Consult conversion', category: 'patients', unit: 'percent', direction: 'higher_better', formula: 'Attended consults followed by a treatment appointment ÷ attended consults.', defaultTarget: 50, heavy: true },
  { key: 'rebooking_rate', name: 'Rebooking rate', category: 'patients', unit: 'percent', direction: 'higher_better', formula: 'Patients seen in the period who have a later appointment booked ÷ patients seen.', defaultTarget: 60, heavy: true },
  { key: 'client_retention', name: 'Returning patients', category: 'patients', unit: 'percent', direction: 'higher_better', formula: 'Patients seen in the period who had also been seen before it ÷ patients seen.', defaultTarget: 45, heavy: true },
];

export const KPI_BY_KEY = new Map(KPI_DEFINITIONS.map(d => [d.key, d]));

/** Goals store money targets in dollars ('$', '$/hr'); the engine works in cents. */
export function goalTargetInMetricUnit(def: MetricDefinition, goal: { target_value: number; unit?: string }): number {
  const isMoney = def.unit === 'cents' || def.unit === 'cents_per_hour';
  const goalInDollars = !goal.unit || goal.unit.startsWith('$');
  return isMoney && goalInDollars ? Math.round(goal.target_value * 100) : goal.target_value;
}
