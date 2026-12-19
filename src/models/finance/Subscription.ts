import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';
export interface ISubscription extends Document { clinicId: Types.ObjectId; stripeCustomerId: string; stripeSubscriptionId: string; plan: string; status: string; trialStartsAt: Date|null; trialEndsAt: Date|null; currentPeriodStartsAt: Date|null; currentPeriodEndsAt: Date|null; canceledAt: Date|null; cancelAtPeriodEnd: boolean; latestEventCreatedAt: Date|null }
const schema = new Schema<ISubscription>({ clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true }, stripeCustomerId: { type: String, required: true }, stripeSubscriptionId: { type: String, required: true }, plan: { type: String, required: true }, status: { type: String, required: true }, trialStartsAt: { type: Date, default: null }, trialEndsAt: { type: Date, default: null }, currentPeriodStartsAt: { type: Date, default: null }, currentPeriodEndsAt: { type: Date, default: null }, canceledAt: { type: Date, default: null }, cancelAtPeriodEnd: { type: Boolean, default: false }, latestEventCreatedAt: { type: Date, default: null } }, tenantOptions);
schema.index({ clinicId: 1 }, { unique: true }); schema.index({ stripeCustomerId: 1 }, { unique: true }); schema.index({ stripeSubscriptionId: 1 }, { unique: true });
schema.plugin(tenantPlugin);
export const Subscription = mongoose.model<ISubscription>('Subscription', schema);
