import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';
export interface IWorkflow extends Document { clinicId: Types.ObjectId; name: string; status: 'draft'|'published'|'archived'; trigger: Record<string, unknown>; actions: Record<string, unknown>[]; version: number }
const actionSchema = new Schema<Record<string, unknown>>({}, { _id: false, strict: false });
const schema = new Schema<IWorkflow>({ clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true }, name: { type: String, required: true, trim: true }, status: { type: String, enum: ['draft','published','archived'], default: 'draft' }, trigger: { type: Schema.Types.Mixed, required: true }, actions: { type: [actionSchema], default: [] }, version: { type: Number, min: 1, validate: Number.isInteger, default: 1 } }, tenantOptions);
schema.index({ clinicId: 1, status: 1 });
schema.plugin(tenantPlugin);
export const Workflow = mongoose.model<IWorkflow>('Workflow', schema);
