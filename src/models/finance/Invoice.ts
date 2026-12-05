import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { tenantOptions } from '../shared';

const cents = { type: Number, default: 0, min: 0, validate: { validator: Number.isSafeInteger, message: 'must be an integer number of cents' } } as const;

export interface IInvoiceLine {
  treatmentId: Types.ObjectId | null;
  providerId: Types.ObjectId | null;
  description: string;
  quantity: number;
  unitPriceCents: number;
  discountCents: number;
  taxCents: number;
  tipCents: number;
  /** quantity × unit price − discount + tax + tip (computed on the server). */
  totalCents: number;
}

export type InvoiceStatus = 'draft' | 'open' | 'partially_paid' | 'paid' | 'refunded' | 'void';
export const FINANCING_PROVIDERS = ['cherry', 'carecredit', 'other'] as const;
export const FINANCING_STATUSES = ['applied', 'approved', 'declined', 'funded'] as const;

/** A bill for a patient (not to be confused with ServiceInvoice, which is the platform's own Stripe subscription invoice). */
export interface IInvoice extends Document {
  clinicId: Types.ObjectId;
  locationId?: Types.ObjectId | null;
  number: string;
  patientId: Types.ObjectId;
  appointmentId: Types.ObjectId | null;
  membershipId: Types.ObjectId | null;
  status: InvoiceStatus;
  currency: string;
  lineItems: IInvoiceLine[];
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  tipCents: number;
  totalCents: number;
  paidCents: number;
  refundedCents: number;
  /** total − (paid − refunded); what the patient still owes. */
  balanceCents: number;
  issuedAt: Date | null;
  dueAt: Date | null;
  notes: string | null;
  financing: { provider: (typeof FINANCING_PROVIDERS)[number] | null; status: (typeof FINANCING_STATUSES)[number] | null; referenceId: string | null; amountCents: number; fundedAt: Date | null };
  createdByUserId: Types.ObjectId | null;
  voidedAt: Date | null;
}

const lineSchema = new Schema<IInvoiceLine>({
  treatmentId: { type: Schema.Types.ObjectId, ref: 'Treatment', default: null },
  providerId: { type: Schema.Types.ObjectId, ref: 'Provider', default: null },
  description: { type: String, required: true, trim: true },
  quantity: { type: Number, required: true, min: 0.01, default: 1 },
  unitPriceCents: { ...cents },
  discountCents: { ...cents },
  taxCents: { ...cents },
  tipCents: { ...cents },
  totalCents: { ...cents },
}, { _id: true });

const schema = new Schema<IInvoice>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  locationId: { type: Schema.Types.ObjectId, ref: 'Location', default: undefined, index: true },
  number: { type: String, required: true },
  patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true },
  appointmentId: { type: Schema.Types.ObjectId, ref: 'Appointment', default: null },
  membershipId: { type: Schema.Types.ObjectId, ref: 'Membership', default: null },
  status: { type: String, enum: ['draft', 'open', 'partially_paid', 'paid', 'refunded', 'void'], default: 'open' },
  currency: { type: String, required: true, uppercase: true, minlength: 3, maxlength: 3, default: 'USD' },
  lineItems: { type: [lineSchema], default: [] },
  subtotalCents: { ...cents },
  discountCents: { ...cents },
  taxCents: { ...cents },
  tipCents: { ...cents },
  totalCents: { ...cents },
  paidCents: { ...cents },
  refundedCents: { ...cents },
  balanceCents: { type: Number, default: 0, validate: Number.isSafeInteger },
  issuedAt: { type: Date, default: null },
  dueAt: { type: Date, default: null },
  notes: { type: String, default: null },
  financing: {
    provider: { type: String, enum: [...FINANCING_PROVIDERS, null], default: null },
    status: { type: String, enum: [...FINANCING_STATUSES, null], default: null },
    referenceId: { type: String, default: null },
    amountCents: { ...cents },
    fundedAt: { type: Date, default: null },
  },
  createdByUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  voidedAt: { type: Date, default: null },
}, tenantOptions);

schema.index({ clinicId: 1, number: 1 }, { unique: true });
schema.index({ clinicId: 1, patientId: 1, createdAt: -1 });
schema.index({ clinicId: 1, status: 1, dueAt: 1 });
schema.index({ clinicId: 1, createdAt: -1 }); // invoice table default sort
schema.index({ clinicId: 1, membershipId: 1, issuedAt: 1 });
schema.plugin(tenantPlugin);
export const Invoice = mongoose.model<IInvoice>('Invoice', schema);

/** Per-clinic invoice counter so numbers are sequential and never reused. */
const counterSchema = new Schema({ clinicId: { type: Schema.Types.ObjectId, required: true }, key: { type: String, required: true }, seq: { type: Number, default: 0 } });
counterSchema.index({ clinicId: 1, key: 1 }, { unique: true });
counterSchema.plugin(tenantPlugin);
export const Counter = mongoose.models.Counter || mongoose.model('Counter', counterSchema);

export async function nextInvoiceNumber(clinicId: string | Types.ObjectId): Promise<string> {
  const row = await Counter.findOneAndUpdate({ clinicId, key: 'invoice' }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
  return `INV-${String(row.seq).padStart(6, '0')}`;
}
