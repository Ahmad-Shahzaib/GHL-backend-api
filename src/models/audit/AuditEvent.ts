import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';
export interface IAuditEvent extends Document { clinicId: Types.ObjectId; actorUserId: Types.ObjectId|null; action: string; entityType: string; entityId: Types.ObjectId|null; metadata: Record<string, unknown>; createdAt: Date }
const schema = new Schema<IAuditEvent>({ clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true }, actorUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null }, action: { type: String, required: true }, entityType: { type: String, required: true }, entityId: { type: Schema.Types.ObjectId, default: null }, metadata: { type: Schema.Types.Mixed, default: {} } }, tenantOptions);
schema.index({ clinicId: 1, createdAt: -1 }); schema.index({ clinicId: 1, entityType: 1, entityId: 1 });
schema.plugin(tenantPlugin);
export const AuditEvent = mongoose.model<IAuditEvent>('AuditEvent', schema);
