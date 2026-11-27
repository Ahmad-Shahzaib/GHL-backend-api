import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';

export interface ISyncJob extends Document {
  clinicId: Types.ObjectId;
  provider: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  trigger: 'manual' | 'scheduled' | 'webhook' | 'connect' | 'retry';
  full: boolean;
  /** Pulled changes since this moment. */
  since: Date | null;
  counts: Record<string, number>;
  /** More data remains; the next run continues where this one stopped. */
  partial: boolean;
  error: string | null;
  errorKind: string | null;
  retryable: boolean;
  attempts: number;
  maxAttempts: number;
  nextRetryAt: Date | null;
  startedAt: Date | null;
  finishedAt: Date | null;
}

const schema = new Schema<ISyncJob>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  provider: { type: String, required: true, lowercase: true },
  status: { type: String, enum: ['queued', 'running', 'succeeded', 'failed'], default: 'queued' },
  trigger: { type: String, enum: ['manual', 'scheduled', 'webhook', 'connect', 'retry'], default: 'manual' },
  full: { type: Boolean, default: false },
  since: { type: Date, default: null },
  counts: { type: Schema.Types.Mixed, default: {} },
  partial: { type: Boolean, default: false },
  error: { type: String, default: null },
  errorKind: { type: String, default: null },
  retryable: { type: Boolean, default: false },
  attempts: { type: Number, default: 0 },
  maxAttempts: { type: Number, default: 5 },
  nextRetryAt: { type: Date, default: null },
  startedAt: { type: Date, default: null },
  finishedAt: { type: Date, default: null },
}, tenantOptions);

schema.index({ clinicId: 1, provider: 1, createdAt: -1 });
schema.index({ status: 1, nextRetryAt: 1 });
schema.plugin(tenantPlugin);
export const SyncJob = mongoose.model<ISyncJob>('SyncJob', schema);
