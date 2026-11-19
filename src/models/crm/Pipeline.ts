import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';
export interface IPipeline extends Document { clinicId: Types.ObjectId; name: string; status: 'active'|'inactive'; stages: { _id: Types.ObjectId; name: string; order: number; outcome: 'open'|'won'|'lost' }[] }
const schema = new Schema<IPipeline>({ clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true }, name: { type: String, required: true, trim: true }, status: { type: String, enum: ['active','inactive'], default: 'active' }, stages: [{ name: { type: String, required: true }, order: { type: Number, required: true, min: 0, validate: Number.isInteger }, outcome: { type: String, enum: ['open','won','lost'], default: 'open' } }] }, tenantOptions);
schema.index({ clinicId: 1, status: 1 }); schema.index({ clinicId: 1, name: 1 }, { unique: true });
schema.plugin(tenantPlugin);
export const Pipeline = mongoose.model<IPipeline>('Pipeline', schema);
