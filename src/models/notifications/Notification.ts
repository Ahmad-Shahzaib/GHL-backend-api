import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';

/** In-app notification for one user (the bell). Kept 90 days. */
export interface INotification extends Document {
  clinicId: Types.ObjectId;
  userId: Types.ObjectId;
  kind: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  body: string;
  link: string | null;
  readAt: Date | null;
  emailedAt: Date | null;
  createdAt: Date;
}

const schema = new Schema<INotification>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  kind: { type: String, required: true },
  severity: { type: String, enum: ['critical', 'warning', 'info'], default: 'info' },
  title: { type: String, required: true, trim: true, maxlength: 200 },
  body: { type: String, default: '', maxlength: 2000 },
  link: { type: String, default: null },
  readAt: { type: Date, default: null },
  emailedAt: { type: Date, default: null },
}, tenantOptions);
schema.index({ clinicId: 1, userId: 1, readAt: 1, createdAt: -1 });
schema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 86400 });
schema.plugin(tenantPlugin);
export const Notification = mongoose.model<INotification>('Notification', schema);
