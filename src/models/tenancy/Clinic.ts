import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantOptions } from '../shared';

export interface IClinic extends Document {
  agencyId: Types.ObjectId | null;
  name: string;
  slug: string;
  timezone: string;
  currency: string;
  plan: 'trial' | 'basic' | 'growth' | 'pro' | 'agency';
  /** First failed renewal of the current dunning cycle; access continues for a grace period (M5.1). */
  paymentFailedAt: Date | null;
  /** Account deletion requested (M5.4): all data is purged on this date unless the request is cancelled. */
  deletionScheduledFor: Date | null;
  deletionRequestedBy: Types.ObjectId | null;
  subscriptionStatus: 'trialing' | 'active' | 'paused' | 'past_due' | 'canceled' | 'unpaid';
  trialEndsAt: Date | null;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  deletedAt: Date | null;
  /** Days without an attended visit before a patient becomes "lapsed". */
  lapsedAfterDays: number;
  /** Per-rule overrides for automated alerts: { [ruleKey]: { enabled, threshold } } (M4.3). */
  alertRules: Record<string, { enabled?: boolean; threshold?: number }>;
  /** Marketing integrations that send data out (M4.1). */
  marketing: { capiEnabled: boolean };
  onboardingCompleted: boolean;
  onboardingStep: number;
  onboardingData: Record<string, any>;
  email: string | null;
  phone: string | null;
  website: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  logo: string | null;
  primaryColor: string;
  secondaryColor: string;
}

const schema = new Schema<IClinic>({
  agencyId: { type: Schema.Types.ObjectId, ref: 'Agency', default: null, index: true },
  name: { type: String, required: true, trim: true },
  slug: { type: String, required: true, lowercase: true, trim: true },
  timezone: { type: String, required: true },
  currency: { type: String, required: true, uppercase: true, minlength: 3, maxlength: 3 },
  plan: { type: String, enum: ['trial', 'basic', 'growth', 'pro', 'agency'], default: 'trial' },
  paymentFailedAt: { type: Date, default: null },
  deletionScheduledFor: { type: Date, default: null },
  deletionRequestedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  subscriptionStatus: { type: String, enum: ['trialing', 'active', 'paused', 'past_due', 'canceled', 'unpaid'], default: 'trialing' },
  trialEndsAt: { type: Date, default: null },
  stripeCustomerId: { type: String, default: undefined },
  stripeSubscriptionId: { type: String, default: undefined },
  deletedAt: { type: Date, default: null },
  lapsedAfterDays: { type: Number, default: 180, min: 30, max: 1095 },
  alertRules: { type: Schema.Types.Mixed, default: {} },
  marketing: { capiEnabled: { type: Boolean, default: false } },
  onboardingCompleted: { type: Boolean, default: false },
  onboardingStep: { type: Number, default: 0 },
  onboardingData: { type: Schema.Types.Mixed, default: {} },
  email: { type: String, default: null, lowercase: true, trim: true },
  phone: { type: String, default: null, trim: true },
  website: { type: String, default: null, trim: true },
  address: { type: String, default: null, trim: true },
  city: { type: String, default: null, trim: true },
  state: { type: String, default: null, trim: true },
  postalCode: { type: String, default: null, trim: true },
  logo: { type: String, default: null },
  primaryColor: { type: String, default: '#c9a96e' },
  secondaryColor: { type: String, default: '#0a0a0f' },
}, tenantOptions);

schema.index({ slug: 1 }, { unique: true });
schema.index(
  { stripeCustomerId: 1 },
  { unique: true, partialFilterExpression: { stripeCustomerId: { $type: 'string' } } }
);
schema.index(
  { stripeSubscriptionId: 1 },
  { unique: true, partialFilterExpression: { stripeSubscriptionId: { $type: 'string' } } }
);

export const Clinic = mongoose.model<IClinic>('Clinic', schema);
