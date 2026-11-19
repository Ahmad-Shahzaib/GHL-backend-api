import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { ExternalRef, externalRefSchema, tenantOptions } from '../shared';
export interface IPatient extends Document { clinicId: Types.ObjectId; firstName: string; lastName: string; email: string|null; phone: string|null; status: 'lead'|'active'|'inactive'; source: string|null; notes: string|null; externalRefs: ExternalRef[]; deletedAt: Date|null; createdAt: Date; updatedAt: Date }
const schema = new Schema<IPatient>({ clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true }, firstName: { type: String, required: true, trim: true }, lastName: { type: String, required: true, trim: true }, email: { type: String, default: null, lowercase: true, trim: true }, phone: { type: String, default: null }, status: { type: String, enum: ['lead','active','inactive'], default: 'active' }, source: { type: String, default: null }, notes: { type: String, default: null }, externalRefs: { type: [externalRefSchema], default: [] }, deletedAt: { type: Date, default: null } }, tenantOptions);
schema.index({ clinicId: 1, lastName: 1, firstName: 1 }); schema.index({ clinicId: 1, email: 1 }); schema.index({ clinicId: 1, phone: 1 }); schema.index({ clinicId: 1, 'externalRefs.source': 1, 'externalRefs.externalId': 1 });
schema.plugin(tenantPlugin);
export const Patient = mongoose.model<IPatient>('Patient', schema);
