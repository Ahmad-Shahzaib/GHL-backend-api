import mongoose, { Document, Schema } from 'mongoose';

/**
 * A subscription plan, created and edited by super admins (not tenant-scoped).
 * Money is integer cents. `null` limits mean unlimited. The `stripe` block remembers which Stripe Product/Prices were
 * created for the current amounts, so a price is only re-created when the amount changes.
 */
export interface IPlan extends Document {
  key: string;
  name: string;
  description: string;
  monthlyCents: number;
  includedLocations: number;
  extraLocationCents: number;
  trialDays: number;
  limits: { locations: number | null; users: number | null; aiQuestions: number };
  features: string[];
  selfServe: boolean;
  active: boolean;
  sortOrder: number;
  stripe: { productId: string | null; priceId: string | null; priceCents: number | null; extraPriceId: string | null; extraPriceCents: number | null; syncError: string | null };
}

const schema = new Schema<IPlan>({
  key: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, required: true, trim: true },
  description: { type: String, default: '', trim: true },
  monthlyCents: { type: Number, required: true, min: 0 },
  includedLocations: { type: Number, default: 1, min: 1 },
  extraLocationCents: { type: Number, default: 0, min: 0 },
  trialDays: { type: Number, default: 7, min: 0, max: 365 },
  limits: {
    locations: { type: Number, default: null },
    users: { type: Number, default: null },
    aiQuestions: { type: Number, default: 50, min: 0 },
  },
  features: [{ type: String }],
  selfServe: { type: Boolean, default: true },
  active: { type: Boolean, default: true },
  sortOrder: { type: Number, default: 100 },
  stripe: {
    productId: { type: String, default: null },
    priceId: { type: String, default: null },
    priceCents: { type: Number, default: null },
    extraPriceId: { type: String, default: null },
    extraPriceCents: { type: Number, default: null },
    syncError: { type: String, default: null },
  },
}, { timestamps: true });

export const PlanModel = mongoose.model<IPlan>('Plan', schema);
