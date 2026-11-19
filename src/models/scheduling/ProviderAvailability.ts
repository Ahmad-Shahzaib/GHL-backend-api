import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';

export interface IAvailabilityWindow {
  dayOfWeek: number;
  startMinute: number;
  endMinute: number;
}

export interface IProviderAvailability extends Document {
  clinicId: Types.ObjectId;
  providerId: Types.ObjectId;
  timezone: string;
  slotIntervalMinutes: number;
  windows: IAvailabilityWindow[];
  blockedDates: Date[];
}

const windowSchema = new Schema<IAvailabilityWindow>({
  dayOfWeek: { type: Number, min: 0, max: 6, required: true },
  startMinute: { type: Number, min: 0, max: 1439, required: true },
  endMinute: { type: Number, min: 1, max: 1440, required: true },
}, { _id: false });

const schema = new Schema<IProviderAvailability>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  providerId: { type: Schema.Types.ObjectId, ref: 'Provider', required: true },
  timezone: { type: String, required: true, default: 'UTC' },
  slotIntervalMinutes: { type: Number, min: 5, max: 240, default: 15 },
  windows: { type: [windowSchema], default: [] },
  blockedDates: { type: [Date], default: [] },
}, tenantOptions);

schema.path('windows').validate(
  (windows: IAvailabilityWindow[]) => windows.every((window) => window.endMinute > window.startMinute),
  'Every availability window must end after it starts'
);
schema.index({ clinicId: 1, providerId: 1 }, { unique: true });
schema.plugin(tenantPlugin);

export const ProviderAvailability = mongoose.model<IProviderAvailability>('ProviderAvailability', schema);
