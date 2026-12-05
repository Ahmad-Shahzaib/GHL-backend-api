import { randomBytes } from 'node:crypto';
import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';

export const ASSIGNMENT_STRATEGIES = ['round_robin', 'single', 'none'] as const;

/**
 * A lead capture endpoint (M4.2). The public key is safe to put in a website; the secret signs
 * server-to-server posts (Zapier, a custom backend) and never leaves the dashboard.
 */
export interface ILeadForm extends Document {
  clinicId: Types.ObjectId;
  name: string;
  publicKey: string;
  secret: string;
  isActive: boolean;
  leadSource: string | null;
  pipelineId: Types.ObjectId | null;
  stageId: Types.ObjectId | null;
  assignment: (typeof ASSIGNMENT_STRATEGIES)[number];
  assigneeIds: Types.ObjectId[];
  /** Websites allowed to post from a browser. Empty = any (rate limits still apply). */
  allowedOrigins: string[];
  redirectUrl: string | null;
  successMessage: string;
  submissions: number;
  lastSubmissionAt: Date | null;
}

export const newPublicKey = () => `lf_${randomBytes(12).toString('hex')}`;
export const newSecret = () => `lfs_${randomBytes(24).toString('hex')}`;

const schema = new Schema<ILeadForm>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  publicKey: { type: String, required: true, default: newPublicKey },
  secret: { type: String, required: true, default: newSecret, select: false },
  isActive: { type: Boolean, default: true },
  leadSource: { type: String, default: null, trim: true },
  pipelineId: { type: Schema.Types.ObjectId, ref: 'Pipeline', default: null },
  stageId: { type: Schema.Types.ObjectId, default: null },
  assignment: { type: String, enum: ASSIGNMENT_STRATEGIES, default: 'round_robin' },
  assigneeIds: [{ type: Schema.Types.ObjectId, ref: 'User' }],
  allowedOrigins: { type: [String], default: [] },
  redirectUrl: { type: String, default: null },
  successMessage: { type: String, default: 'Thanks! We will be in touch shortly.', maxlength: 300 },
  submissions: { type: Number, default: 0 },
  lastSubmissionAt: { type: Date, default: null },
}, tenantOptions);
schema.index({ publicKey: 1 }, { unique: true });
schema.index({ clinicId: 1, name: 1 });
schema.plugin(tenantPlugin);
export const LeadForm = mongoose.model<ILeadForm>('LeadForm', schema);
