import mongoose, { Document, Schema, Types } from 'mongoose';

/** Top of the hierarchy: Agency -> Clinic -> Location. Not tenant-scoped (spans clinics). */
export interface IAgency extends Document {
  name: string;
  slug: string;
  ownerUserId: Types.ObjectId | null;
  branding: { logo: string | null; primaryColor: string; secondaryColor: string; customDomain: string | null };
  plan: 'starter' | 'growth' | 'pro';
  status: 'active' | 'suspended';
}

const schema = new Schema<IAgency>({
  name: { type: String, required: true, trim: true },
  slug: { type: String, required: true, lowercase: true, trim: true, unique: true },
  ownerUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  branding: {
    logo: { type: String, default: null },
    primaryColor: { type: String, default: '#c9a96e' },
    secondaryColor: { type: String, default: '#0a0a0f' },
    customDomain: { type: String, default: null, lowercase: true, trim: true },
  },
  plan: { type: String, enum: ['starter', 'growth', 'pro'], default: 'starter' },
  status: { type: String, enum: ['active', 'suspended'], default: 'active' },
}, { timestamps: true });

export const Agency = mongoose.model<IAgency>('Agency', schema);
