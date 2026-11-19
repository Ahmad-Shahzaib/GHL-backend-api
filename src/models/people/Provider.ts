import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { ExternalRef, externalRefSchema, tenantOptions } from '../shared';
export interface IProvider extends Document { clinicId: Types.ObjectId; userId: Types.ObjectId|null; displayName: string; email: string|null; phone: string|null; status: 'active'|'inactive'; qualifications: string[]; availability: Record<string, unknown>; externalRefs: ExternalRef[]; deletedAt: Date|null }
const schema = new Schema<IProvider>({ clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true }, userId: { type: Schema.Types.ObjectId, ref: 'User', default: undefined }, displayName: { type: String, required: true, trim: true }, email: { type: String, default: null, lowercase: true, trim: true }, phone: { type: String, default: null }, status: { type: String, enum: ['active','inactive'], default: 'active' }, qualifications: { type: [String], default: [] }, availability: { type: Schema.Types.Mixed, default: {} }, externalRefs: { type: [externalRefSchema], default: [] }, deletedAt: { type: Date, default: null } }, tenantOptions);
schema.index({ clinicId: 1, status: 1 }); schema.index({ clinicId: 1, userId: 1 }); schema.index({ clinicId: 1, 'externalRefs.source': 1, 'externalRefs.externalId': 1 });
schema.plugin(tenantPlugin);
export const Provider = mongoose.model<IProvider>('Provider', schema);
