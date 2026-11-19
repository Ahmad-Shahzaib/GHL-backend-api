import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';
export interface IReport extends Document { clinicId: Types.ObjectId; type: string; periodStart: Date; periodEnd: Date; timezone: string; status: 'generating'|'ready'|'failed'; metrics: Record<string, unknown>; schemaVersion: number; generatedAt: Date }
const schema = new Schema<IReport>({ clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true }, type: { type: String, required: true }, periodStart: { type: Date, required: true }, periodEnd: { type: Date, required: true }, timezone: { type: String, required: true }, status: { type: String, enum: ['generating','ready','failed'], default: 'generating' }, metrics: { type: Schema.Types.Mixed, default: {} }, schemaVersion: { type: Number, min: 1, validate: Number.isInteger, default: 1 }, generatedAt: { type: Date, required: true } }, tenantOptions);
schema.index({ clinicId: 1, type: 1, periodStart: -1, periodEnd: -1 }); schema.index({ clinicId: 1, generatedAt: -1 });
schema.plugin(tenantPlugin);
export const Report = mongoose.model<IReport>('Report', schema);
