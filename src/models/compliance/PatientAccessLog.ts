import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';

/** Who looked at which patient record, when (M5.4). Kept 6 years, the HIPAA documentation retention period. */
export const ACCESS_LOG_RETENTION_DAYS = 6 * 365;
export interface IPatientAccessLog extends Document {
  clinicId: Types.ObjectId; userId: Types.ObjectId | null; userEmail: string | null; patientId: Types.ObjectId | null;
  action: 'view' | 'timeline' | 'list' | 'export' | 'erase'; count: number; path: string; ip: string | null; impersonatedBy: string | null; createdAt: Date;
}
const schema = new Schema<IPatientAccessLog>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  userEmail: { type: String, default: null },
  patientId: { type: Schema.Types.ObjectId, ref: 'Patient', default: null },
  action: { type: String, enum: ['view', 'timeline', 'list', 'export', 'erase'], required: true },
  count: { type: Number, default: 1 },
  path: { type: String, default: '' },
  ip: { type: String, default: null },
  impersonatedBy: { type: String, default: null },
}, tenantOptions);
schema.index({ clinicId: 1, patientId: 1, createdAt: -1 });
schema.index({ clinicId: 1, userId: 1, createdAt: -1 });
schema.index({ createdAt: 1 }, { expireAfterSeconds: ACCESS_LOG_RETENTION_DAYS * 86400 });
schema.plugin(tenantPlugin);
export const PatientAccessLog = mongoose.model<IPatientAccessLog>('PatientAccessLog', schema);
