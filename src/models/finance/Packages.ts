import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';

const cents = { type: Number, required: true, min: 0, validate: { validator: Number.isSafeInteger, message: 'must be an integer number of cents' } } as const;

// ── Session packages (e.g. "6 laser sessions") ───────────────────────────────────────────
export interface IPackagePlan extends Document {
  clinicId: Types.ObjectId;
  name: string;
  treatmentId: Types.ObjectId | null;
  sessions: number;
  priceCents: number;
  /** Days after purchase before unused sessions expire; null = never. */
  validDays: number | null;
  active: boolean;
}
const planSchema = new Schema<IPackagePlan>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  name: { type: String, required: true, trim: true },
  treatmentId: { type: Schema.Types.ObjectId, ref: 'Treatment', default: null },
  sessions: { type: Number, required: true, min: 1, validate: Number.isInteger },
  priceCents: cents,
  validDays: { type: Number, default: null, min: 1 },
  active: { type: Boolean, default: true },
}, tenantOptions);
planSchema.index({ clinicId: 1, name: 1 }, { unique: true });
planSchema.plugin(tenantPlugin);
export const PackagePlan = mongoose.model<IPackagePlan>('PackagePlan', planSchema);

export interface IRedemption { at: Date; appointmentId: Types.ObjectId | null; byUserId: Types.ObjectId | null; note: string | null }
export interface IPatientPackage extends Document {
  clinicId: Types.ObjectId;
  patientId: Types.ObjectId;
  planId: Types.ObjectId;
  name: string;
  treatmentId: Types.ObjectId | null;
  sessionsTotal: number;
  sessionsUsed: number;
  priceCents: number;
  invoiceId: Types.ObjectId | null;
  purchasedAt: Date;
  expiresAt: Date | null;
  status: 'active' | 'exhausted' | 'expired' | 'cancelled';
  redemptions: IRedemption[];
}
const redemptionSchema = new Schema<IRedemption>({
  at: { type: Date, default: () => new Date() },
  appointmentId: { type: Schema.Types.ObjectId, ref: 'Appointment', default: null },
  byUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  note: { type: String, default: null },
}, { _id: false });
const packageSchema = new Schema<IPatientPackage>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true },
  planId: { type: Schema.Types.ObjectId, ref: 'PackagePlan', required: true },
  name: { type: String, required: true },
  treatmentId: { type: Schema.Types.ObjectId, ref: 'Treatment', default: null },
  sessionsTotal: { type: Number, required: true, min: 1 },
  sessionsUsed: { type: Number, default: 0, min: 0 },
  priceCents: cents,
  invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice', default: null },
  purchasedAt: { type: Date, default: () => new Date() },
  expiresAt: { type: Date, default: null },
  status: { type: String, enum: ['active', 'exhausted', 'expired', 'cancelled'], default: 'active' },
  redemptions: { type: [redemptionSchema], default: [] },
}, tenantOptions);
packageSchema.index({ clinicId: 1, patientId: 1, status: 1 });
packageSchema.plugin(tenantPlugin);
export const PatientPackage = mongoose.model<IPatientPackage>('PatientPackage', packageSchema);

// ── Memberships (recurring) ──────────────────────────────────────────────────────────────
export interface IMembershipPlan extends Document {
  clinicId: Types.ObjectId;
  name: string;
  priceCents: number;
  interval: 'month' | 'year';
  /** Benefits shown on the invoice description, e.g. "1 HydraFacial / month". */
  description: string | null;
  active: boolean;
}
const membershipPlanSchema = new Schema<IMembershipPlan>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  name: { type: String, required: true, trim: true },
  priceCents: cents,
  interval: { type: String, enum: ['month', 'year'], default: 'month' },
  description: { type: String, default: null },
  active: { type: Boolean, default: true },
}, tenantOptions);
membershipPlanSchema.index({ clinicId: 1, name: 1 }, { unique: true });
membershipPlanSchema.plugin(tenantPlugin);
export const MembershipPlan = mongoose.model<IMembershipPlan>('MembershipPlan', membershipPlanSchema);

export interface IMembership extends Document {
  clinicId: Types.ObjectId;
  patientId: Types.ObjectId;
  planId: Types.ObjectId;
  name: string;
  priceCents: number;
  interval: 'month' | 'year';
  status: 'active' | 'paused' | 'cancelled' | 'past_due';
  startedAt: Date;
  /** Next date an invoice is generated. */
  nextBillingAt: Date;
  lastBilledAt: Date | null;
  cancelledAt: Date | null;
}
const membershipSchema = new Schema<IMembership>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true },
  planId: { type: Schema.Types.ObjectId, ref: 'MembershipPlan', required: true },
  name: { type: String, required: true },
  priceCents: cents,
  interval: { type: String, enum: ['month', 'year'], default: 'month' },
  status: { type: String, enum: ['active', 'paused', 'cancelled', 'past_due'], default: 'active' },
  startedAt: { type: Date, default: () => new Date() },
  nextBillingAt: { type: Date, required: true },
  lastBilledAt: { type: Date, default: null },
  cancelledAt: { type: Date, default: null },
}, tenantOptions);
membershipSchema.index({ clinicId: 1, patientId: 1 });
membershipSchema.index({ status: 1, nextBillingAt: 1 });
membershipSchema.plugin(tenantPlugin);
export const Membership = mongoose.model<IMembership>('Membership', membershipSchema);
