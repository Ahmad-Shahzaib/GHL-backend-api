import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';

export const ACTIVITY_KINDS = ['note', 'call', 'email', 'sms', 'whatsapp'] as const;

/** Notes and communications logged against a patient; shown in the patient timeline. */
export interface IPatientActivity extends Document {
  clinicId: Types.ObjectId;
  patientId: Types.ObjectId;
  kind: (typeof ACTIVITY_KINDS)[number];
  direction: 'inbound' | 'outbound' | null;
  subject: string | null;
  body: string;
  authorUserId: Types.ObjectId | null;
  occurredAt: Date;
}

const schema = new Schema<IPatientActivity>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true },
  kind: { type: String, enum: ACTIVITY_KINDS, default: 'note' },
  direction: { type: String, enum: ['inbound', 'outbound', null], default: null },
  subject: { type: String, default: null, trim: true },
  body: { type: String, required: true, trim: true, maxlength: 5000 },
  authorUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  occurredAt: { type: Date, default: () => new Date() },
}, tenantOptions);

schema.index({ clinicId: 1, patientId: 1, occurredAt: -1 });
schema.plugin(tenantPlugin);
export const PatientActivity = mongoose.model<IPatientActivity>('PatientActivity', schema);
