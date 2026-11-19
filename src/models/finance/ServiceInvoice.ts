import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';

export interface IServiceInvoice extends Document {
  clinicId: Types.ObjectId;
  createdByUserId: Types.ObjectId;
  stripeCustomerId: string;
  stripeInvoiceId: string;
  number: string | null;
  status: 'draft' | 'open' | 'paid' | 'void' | 'uncollectible' | 'failed';
  currency: string;
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
  amountPaidCents: number;
  hostedInvoiceUrl: string | null;
  invoicePdf: string | null;
  dueAt: Date | null;
  paidAt: Date | null;
  lastError: string | null;
}

const schema = new Schema<IServiceInvoice>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  createdByUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  stripeCustomerId: { type: String, required: true },
  stripeInvoiceId: { type: String, required: true },
  number: { type: String, default: null },
  status: { type: String, enum: ['draft', 'open', 'paid', 'void', 'uncollectible', 'failed'], required: true },
  currency: { type: String, required: true, uppercase: true, minlength: 3, maxlength: 3 },
  subtotalCents: { type: Number, required: true, validate: Number.isInteger },
  taxCents: { type: Number, required: true, validate: Number.isInteger },
  totalCents: { type: Number, required: true, validate: Number.isInteger },
  amountPaidCents: { type: Number, required: true, default: 0, validate: Number.isInteger },
  hostedInvoiceUrl: { type: String, default: null },
  invoicePdf: { type: String, default: null },
  dueAt: { type: Date, default: null },
  paidAt: { type: Date, default: null },
  lastError: { type: String, default: null },
}, tenantOptions);

schema.index({ clinicId: 1, stripeInvoiceId: 1 }, { unique: true });
schema.index({ clinicId: 1, status: 1, dueAt: -1 });
schema.plugin(tenantPlugin);

export const ServiceInvoice = mongoose.model<IServiceInvoice>('ServiceInvoice', schema);
