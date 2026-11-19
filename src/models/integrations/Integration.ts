import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';
export interface IIntegration extends Document { clinicId: Types.ObjectId; provider: string; status: 'disconnected'|'connected'|'error'; externalAccountId: string|null; externalLocationId: string|null; encryptedCredentials: string|null; credentialsExpireAt: Date|null; scopes: string[]; cursor: string|null; lastSyncedAt: Date|null; lastError: string|null }
const schema = new Schema<IIntegration>({ clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true }, provider: { type: String, required: true, lowercase: true }, status: { type: String, enum: ['disconnected','connected','error'], default: 'disconnected' }, externalAccountId: { type: String, default: null }, externalLocationId: { type: String, default: null }, encryptedCredentials: { type: String, default: null, select: false }, credentialsExpireAt: { type: Date, default: null }, scopes: { type: [String], default: [] }, cursor: { type: String, default: null }, lastSyncedAt: { type: Date, default: null }, lastError: { type: String, default: null } }, tenantOptions);
schema.index({ clinicId: 1, provider: 1 }, { unique: true }); schema.index({ provider: 1, externalLocationId: 1 }, { unique: true, sparse: true });
schema.plugin(tenantPlugin);
export const Integration = mongoose.model<IIntegration>('Integration', schema);
