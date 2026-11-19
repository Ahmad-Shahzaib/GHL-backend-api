import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';
export interface IIntegrationMapping extends Document { clinicId: Types.ObjectId; provider: string; entityType: string; internalId: Types.ObjectId; externalId: string }
const schema = new Schema<IIntegrationMapping>({ clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true }, provider: { type: String, required: true }, entityType: { type: String, required: true }, internalId: { type: Schema.Types.ObjectId, required: true }, externalId: { type: String, required: true } }, tenantOptions);
schema.index({ clinicId: 1, provider: 1, entityType: 1, externalId: 1 }, { unique: true }); schema.index({ clinicId: 1, provider: 1, entityType: 1, internalId: 1 }, { unique: true });
schema.plugin(tenantPlugin);
export const IntegrationMapping = mongoose.model<IIntegrationMapping>('IntegrationMapping', schema);
