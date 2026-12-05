import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';

export const AD_PLATFORMS = ['meta', 'google', 'tiktok', 'other'] as const;

/** Daily ad spend per ad (M4.1). From the Meta Ads connector or a CSV upload. Money in cents. */
export interface IAdSpend extends Document {
  clinicId: Types.ObjectId;
  platform: (typeof AD_PLATFORMS)[number];
  date: string; // yyyy-mm-dd in the ad account's time zone
  campaignId: string | null; campaignName: string | null;
  adSetId: string | null; adSetName: string | null;
  adId: string | null; adName: string | null;
  spendCents: number; impressions: number; clicks: number; platformLeads: number;
  currency: string;
  source: 'meta_api' | 'csv' | 'manual';
}

const schema = new Schema<IAdSpend>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  platform: { type: String, enum: AD_PLATFORMS, required: true },
  date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  campaignId: { type: String, default: null }, campaignName: { type: String, default: null, trim: true },
  adSetId: { type: String, default: null }, adSetName: { type: String, default: null, trim: true },
  adId: { type: String, default: null }, adName: { type: String, default: null, trim: true },
  spendCents: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  impressions: { type: Number, default: 0, min: 0 }, clicks: { type: Number, default: 0, min: 0 }, platformLeads: { type: Number, default: 0, min: 0 },
  currency: { type: String, default: 'USD', uppercase: true },
  source: { type: String, enum: ['meta_api', 'csv', 'manual'], required: true },
}, tenantOptions);
// One row per ad per day; campaign-level rows (no ad id) are keyed by campaign name.
schema.index({ clinicId: 1, platform: 1, date: 1, campaignId: 1, campaignName: 1, adSetId: 1, adId: 1 }, { unique: true });
schema.index({ clinicId: 1, date: 1 });
schema.plugin(tenantPlugin);
export const AdSpend = mongoose.model<IAdSpend>('AdSpend', schema);
