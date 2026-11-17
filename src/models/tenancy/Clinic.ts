import mongoose, { Document, Schema } from 'mongoose';
import { tenantOptions } from '../shared';

export interface IClinic extends Document { name: string; slug: string; timezone: string; currency: string; plan: 'trial'|'basic'|'pro'|'agency'; subscriptionStatus: 'trialing'|'active'|'past_due'|'canceled'|'unpaid'; trialEndsAt: Date|null; stripeCustomerId: string|null; stripeSubscriptionId: string|null; deletedAt: Date|null }
const schema = new Schema<IClinic>({
  name: { type: String, required: true, trim: true }, slug: { type: String, required: true, lowercase: true, trim: true },
  timezone: { type: String, required: true }, currency: { type: String, required: true, uppercase: true, minlength: 3, maxlength: 3 },
  plan: { type: String, enum: ['trial','basic','pro','agency'], default: 'trial' }, subscriptionStatus: { type: String, enum: ['trialing','active','past_due','canceled','unpaid'], default: 'trialing' },
  trialEndsAt: { type: Date, default: null }, stripeCustomerId: { type: String, default: null }, stripeSubscriptionId: { type: String, default: null }, deletedAt: { type: Date, default: null },
}, tenantOptions);
schema.index({ slug: 1 }, { unique: true }); schema.index({ stripeCustomerId: 1 }, { unique: true, sparse: true }); schema.index({ stripeSubscriptionId: 1 }, { unique: true, sparse: true });
export const Clinic = mongoose.model<IClinic>('Clinic', schema);
