import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';

/** Ask AI usage per clinic per calendar month (M4.4), for plan limits. */
export interface IAiUsage extends Document { clinicId: Types.ObjectId; month: string; questions: number; inputTokens: number; outputTokens: number }
const schema = new Schema<IAiUsage>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  month: { type: String, required: true, match: /^\d{4}-\d{2}$/ },
  questions: { type: Number, default: 0 },
  inputTokens: { type: Number, default: 0 },
  outputTokens: { type: Number, default: 0 },
}, tenantOptions);
schema.index({ clinicId: 1, month: 1 }, { unique: true });
schema.plugin(tenantPlugin);
export const AiUsage = mongoose.model<IAiUsage>('AiUsage', schema);
