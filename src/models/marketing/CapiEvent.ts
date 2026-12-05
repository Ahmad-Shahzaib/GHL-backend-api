import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';

/** Conversions API events already sent (or failed), so overlapping syncs never send the same event twice (M4.1). */
export interface ICapiEvent extends Document {
  clinicId: Types.ObjectId;
  eventId: string;
  eventName: 'Lead' | 'Schedule' | 'Purchase';
  status: 'sent' | 'failed' | 'skipped';
  error: string | null;
  sentAt: Date | null;
}
const schema = new Schema<ICapiEvent>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  eventId: { type: String, required: true },
  eventName: { type: String, enum: ['Lead', 'Schedule', 'Purchase'], required: true },
  status: { type: String, enum: ['sent', 'failed', 'skipped'], required: true },
  error: { type: String, default: null },
  sentAt: { type: Date, default: null },
}, tenantOptions);
schema.index({ clinicId: 1, eventId: 1 }, { unique: true });
schema.index({ createdAt: 1 }, { expireAfterSeconds: 400 * 86400 });
schema.plugin(tenantPlugin);
export const CapiEvent = mongoose.model<ICapiEvent>('CapiEvent', schema);
