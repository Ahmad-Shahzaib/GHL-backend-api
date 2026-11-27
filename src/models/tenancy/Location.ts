import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';

export const WEEK_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type DayHours = { open: string; close: string; closed: boolean };
export type BusinessHours = Record<(typeof WEEK_DAYS)[number], DayHours>;

export const defaultHours = (): BusinessHours =>
  Object.fromEntries(WEEK_DAYS.map(d => [d, { open: '09:00', close: '17:00', closed: d === 'sat' || d === 'sun' }])) as BusinessHours;

export interface ILocation extends Document {
  clinicId: Types.ObjectId;
  name: string;
  address: string | null; city: string | null; state: string | null; postalCode: string | null; country: string | null;
  phone: string | null;
  timezone: string;
  currency: string;
  hours: BusinessHours;
  isDefault: boolean;
  status: 'active' | 'inactive';
  deletedAt: Date | null;
}

const schema = new Schema<ILocation>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  name: { type: String, required: true, trim: true },
  address: { type: String, default: null, trim: true },
  city: { type: String, default: null, trim: true },
  state: { type: String, default: null, trim: true },
  postalCode: { type: String, default: null, trim: true },
  country: { type: String, default: null, trim: true },
  phone: { type: String, default: null, trim: true },
  timezone: { type: String, required: true, default: 'UTC' },
  currency: { type: String, required: true, default: 'USD', uppercase: true, minlength: 3, maxlength: 3 },
  hours: { type: Schema.Types.Mixed, default: defaultHours },
  isDefault: { type: Boolean, default: false },
  status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  deletedAt: { type: Date, default: null },
}, { timestamps: true });

schema.index({ clinicId: 1, name: 1 }, { unique: true, partialFilterExpression: { deletedAt: null } });
schema.plugin(tenantPlugin);
export const Location = mongoose.model<ILocation>('Location', schema);
