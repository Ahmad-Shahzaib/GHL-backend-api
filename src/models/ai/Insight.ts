import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';

/** A weekly set of written insights for a clinic (M4.4). */
export interface IInsight extends Document { clinicId: Types.ObjectId; periodStart: Date; periodEnd: Date; items: Array<{ title: string; body: string; tone: 'good' | 'bad' | 'neutral' }>; source: 'ai' | 'rules'; createdAt: Date }
const schema = new Schema<IInsight>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  periodStart: { type: Date, required: true },
  periodEnd: { type: Date, required: true },
  items: [{ title: { type: String, required: true, maxlength: 160 }, body: { type: String, default: '', maxlength: 1200 }, tone: { type: String, enum: ['good', 'bad', 'neutral'], default: 'neutral' } }],
  source: { type: String, enum: ['ai', 'rules'], required: true },
}, tenantOptions);
schema.index({ clinicId: 1, createdAt: -1 });
schema.plugin(tenantPlugin);
export const Insight = mongoose.model<IInsight>('Insight', schema);
