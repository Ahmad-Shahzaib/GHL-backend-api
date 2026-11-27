import crypto from 'crypto';
import { Types } from 'mongoose';
import { Errors } from '../middleware/errorHandler';
import { Appointment, Invoice, Patient, Payment, Provider } from '../models';
import { IInvoice, IInvoiceLine, nextInvoiceNumber, FINANCING_PROVIDERS, FINANCING_STATUSES } from '../models/finance/Invoice';
import { Treatment } from '../models/Treatment';
import { MoneyError, assertCents, percentOf, readMoneyInput, sumCents, toCents } from '../utils/money';

const METHODS = ['card', 'cash', 'bank_transfer', 'financing', 'other'];
const MAX_LINES = 100;

// ── Pure calculations (unit-tested) ──────────────────────────────────────────────────────

export interface LineInput {
  treatmentId?: string | null; providerId?: string | null; description?: string; quantity?: number | string;
  unitPriceCents?: number; unitPrice?: number | string; discountCents?: number; discount?: number | string;
  taxCents?: number; tax?: number | string; taxRatePct?: number | string; tipCents?: number; tip?: number | string;
}

/** Price one line. All amounts are integer cents; tax can be given as cents or as a percentage of the discounted amount. */
export function priceLine(input: LineInput): Omit<IInvoiceLine, 'treatmentId' | 'providerId' | 'description'> {
  const quantity = Number(input.quantity ?? 1);
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 10_000) throw Errors.BadRequest('Quantity must be greater than zero');
  const money = (cents: string, dollars: string, label: string) => {
    try { return readMoneyInput(input as Record<string, unknown>, { cents, dollars }, label); } catch (e) { if (e instanceof MoneyError) throw Errors.BadRequest(e.message); throw e; }
  };
  const unitPriceCents = money('unitPriceCents', 'unitPrice', 'Unit price');
  if (unitPriceCents === undefined || unitPriceCents < 0) throw Errors.BadRequest('Unit price is required and cannot be negative');
  const gross = Math.round(quantity * unitPriceCents);
  const discountCents = money('discountCents', 'discount', 'Discount') ?? 0;
  if (discountCents < 0 || discountCents > gross) throw Errors.BadRequest('Discount must be between zero and the line amount');
  const tipCents = money('tipCents', 'tip', 'Tip') ?? 0;
  if (tipCents < 0) throw Errors.BadRequest('Tip cannot be negative');
  let taxCents = money('taxCents', 'tax', 'Tax');
  if (taxCents === undefined) {
    const pct = input.taxRatePct === undefined || input.taxRatePct === '' ? 0 : Number(input.taxRatePct);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) throw Errors.BadRequest('Tax rate must be between 0 and 100');
    taxCents = percentOf(gross - discountCents, Math.round(pct * 100));
  }
  if (taxCents < 0) throw Errors.BadRequest('Tax cannot be negative');
  return { quantity, unitPriceCents, discountCents, taxCents, tipCents, totalCents: gross - discountCents + taxCents + tipCents };
}

export function computeTotals(lines: Array<Pick<IInvoiceLine, 'quantity' | 'unitPriceCents' | 'discountCents' | 'taxCents' | 'tipCents' | 'totalCents'>>) {
  const subtotalCents = sumCents(lines.map(l => Math.round(l.quantity * l.unitPriceCents)));
  const discountCents = sumCents(lines.map(l => l.discountCents));
  const taxCents = sumCents(lines.map(l => l.taxCents));
  const tipCents = sumCents(lines.map(l => l.tipCents));
  return { subtotalCents, discountCents, taxCents, tipCents, totalCents: subtotalCents - discountCents + taxCents + tipCents };
}

/** Invoice status from the money that moved. Refunds do not reopen a balance. */
export function statusFor(inv: { status: string; totalCents: number; paidCents: number; refundedCents: number }): IInvoice['status'] {
  if (inv.status === 'void' || inv.status === 'draft') return inv.status as IInvoice['status'];
  if (inv.paidCents > 0 && inv.refundedCents >= inv.paidCents) return 'refunded';
  if (inv.paidCents >= inv.totalCents) return 'paid';
  return inv.paidCents > 0 ? 'partially_paid' : 'open';
}

export const balanceFor = (inv: { totalCents: number; paidCents: number }) => Math.max(0, inv.totalCents - inv.paidCents);

// ── Persistence ──────────────────────────────────────────────────────────────────────────

export async function createInvoice(clinicId: string, userId: string | null, body: any): Promise<IInvoice> {
  const patient = await Patient.findOne({ _id: body.patientId, clinicId, deletedAt: null }).select('_id').lean();
  if (!patient) throw Errors.NotFound('Patient not found');
  let appointment: any = null;
  if (body.appointmentId) {
    appointment = await Appointment.findOne({ _id: body.appointmentId, clinicId, patientId: patient._id }).lean();
    if (!appointment) throw Errors.NotFound('Appointment not found for this patient');
  }
  const rawLines: LineInput[] = Array.isArray(body.lineItems) ? body.lineItems : [];
  if (!rawLines.length || rawLines.length > MAX_LINES) throw Errors.BadRequest(`An invoice needs between 1 and ${MAX_LINES} line items`);

  const lines: IInvoiceLine[] = [];
  for (const raw of rawLines) {
    let treatment: any = null;
    if (raw.treatmentId) {
      treatment = await Treatment.findOne({ _id: raw.treatmentId, clinicId }).select('name price').lean();
      if (!treatment) throw Errors.NotFound('Treatment not found');
    }
    if (raw.providerId && !(await Provider.exists({ _id: raw.providerId, clinicId }))) throw Errors.NotFound('Provider not found');
    // A line that names a treatment but no price uses the catalogue price (stored in dollars on the treatment).
    const hasPrice = raw.unitPriceCents !== undefined || (raw.unitPrice !== undefined && raw.unitPrice !== '');
    const priced = priceLine(hasPrice || !treatment ? raw : { ...raw, unitPriceCents: toCents(treatment.price) });
    const description = String(raw.description || treatment?.name || '').trim();
    if (!description) throw Errors.BadRequest('Each line needs a description or a treatment');
    lines.push({ treatmentId: raw.treatmentId ? new Types.ObjectId(raw.treatmentId) : null, providerId: raw.providerId ? new Types.ObjectId(raw.providerId) : (appointment?.providerId ?? null), description, ...priced } as IInvoiceLine);
  }

  const totals = computeTotals(lines);
  if (totals.totalCents < 0) throw Errors.BadRequest('Invoice total cannot be negative');
  const draft = body.status === 'draft';
  const invoice = await Invoice.create({
    clinicId, number: await nextInvoiceNumber(clinicId), patientId: patient._id, appointmentId: appointment?._id ?? null,
    membershipId: body.membershipId ?? null, status: draft ? 'draft' : 'open', currency: String(body.currency || 'USD').toUpperCase(),
    lineItems: lines, ...totals, paidCents: 0, refundedCents: 0, balanceCents: totals.totalCents,
    issuedAt: draft ? null : new Date(), dueAt: body.dueAt ? new Date(body.dueAt) : null, notes: body.notes || null, createdByUserId: userId,
  });
  if (!draft && totals.totalCents === 0) { invoice.status = 'paid'; await invoice.save(); }
  return invoice;
}

export async function issueInvoice(invoice: IInvoice): Promise<IInvoice> {
  if (invoice.status !== 'draft') throw Errors.BadRequest('Only draft invoices can be issued');
  invoice.status = 'open'; invoice.issuedAt = new Date();
  invoice.status = statusFor(invoice);
  await invoice.save();
  return invoice;
}

interface PaymentInput { amountCents: number; method: string; paidAt?: Date; processor?: string; processorPaymentId?: string; reason?: string | null }

/** Record a payment against an invoice. The invoice row is updated atomically so two payments can never overpay it. */
export async function recordPayment(invoice: IInvoice, input: PaymentInput, userId: string | null) {
  assertCents(input.amountCents, 'Payment amount');
  if (input.amountCents <= 0) throw Errors.BadRequest('Payment amount must be greater than zero');
  if (!METHODS.includes(input.method)) throw Errors.BadRequest(`Payment method must be one of: ${METHODS.join(', ')}`);
  if (invoice.status === 'void' || invoice.status === 'draft') throw Errors.BadRequest(`A ${invoice.status} invoice cannot take payments`);

  // Reserve the amount first; the condition fails if it would exceed the invoice total.
  const reserved = await Invoice.findOneAndUpdate(
    { _id: invoice._id, status: { $nin: ['void', 'draft'] }, $expr: { $lte: [{ $add: ['$paidCents', input.amountCents] }, '$totalCents'] } },
    { $inc: { paidCents: input.amountCents } },
    { returnDocument: 'after' },
  );
  if (!reserved) throw Errors.BadRequest('That payment is more than the remaining balance');

  try {
    const payment = await Payment.create({
      clinicId: invoice.clinicId, locationId: invoice.locationId, patientId: invoice.patientId, appointmentId: invoice.appointmentId, invoiceId: invoice._id, kind: 'payment',
      amountCents: input.amountCents, currency: invoice.currency, paidAt: input.paidAt || new Date(), method: input.method as any, status: 'succeeded',
      processor: (input.processor || 'manual') as any, processorPaymentId: input.processorPaymentId || `manual:${crypto.randomUUID()}`, createdByUserId: userId, reason: input.reason ?? null,
    });
    await syncInvoice(reserved._id);
    return { payment, invoice: (await Invoice.findById(invoice._id))! };
  } catch (error) {
    await Invoice.updateOne({ _id: invoice._id }, { $inc: { paidCents: -input.amountCents } }); // undo the reservation
    throw error;
  }
}

/** Recalculate status and balance from the stored money fields. */
export async function syncInvoice(id: Types.ObjectId | string): Promise<IInvoice> {
  const inv = await Invoice.findById(id);
  if (!inv) throw Errors.NotFound('Invoice not found');
  inv.balanceCents = balanceFor(inv);
  inv.status = statusFor(inv);
  await inv.save();
  return inv;
}

/**
 * Refund part or all of what was paid, as negative payments (the revenue figures sum payments, so they drop automatically).
 * Without `paymentId`, refunds are taken from the newest payments first. The original payments stay "succeeded":
 * flipping them to "refunded" as well would subtract the money twice.
 */
export async function refundInvoice(invoice: IInvoice, input: { amountCents: number; paymentId?: string; reason?: string | null }, userId: string | null) {
  assertCents(input.amountCents, 'Refund amount');
  if (input.amountCents <= 0) throw Errors.BadRequest('Refund amount must be greater than zero');
  if (invoice.status === 'void' || invoice.status === 'draft') throw Errors.BadRequest(`A ${invoice.status} invoice has nothing to refund`);

  const payments = await Payment.find({ invoiceId: invoice._id, kind: 'payment', status: 'succeeded', ...(input.paymentId ? { _id: input.paymentId } : {}) }).sort({ paidAt: -1 });
  if (input.paymentId && !payments.length) throw Errors.NotFound('Payment not found on this invoice');
  const refunds = await Payment.find({ invoiceId: invoice._id, kind: 'refund' }).select('refundOfPaymentId amountCents').lean();
  const refunded = new Map<string, number>();
  for (const r of refunds) refunded.set(String(r.refundOfPaymentId), (refunded.get(String(r.refundOfPaymentId)) || 0) + Math.abs(r.amountCents));

  let left = input.amountCents;
  const plan: Array<{ payment: any; amount: number }> = [];
  for (const p of payments) {
    const refundable = p.amountCents - (refunded.get(String(p._id)) || 0);
    if (refundable <= 0 || left <= 0) continue;
    const take = Math.min(refundable, left);
    plan.push({ payment: p, amount: take }); left -= take;
  }
  if (left > 0) throw Errors.BadRequest('That is more than has been paid and not yet refunded');

  const reserved = await Invoice.findOneAndUpdate({ _id: invoice._id, $expr: { $lte: [{ $add: ['$refundedCents', input.amountCents] }, '$paidCents'] } }, { $inc: { refundedCents: input.amountCents } }, { returnDocument: 'after' });
  if (!reserved) throw Errors.BadRequest('That is more than has been paid and not yet refunded');

  const created: any[] = [];
  try {
    for (const { payment, amount } of plan) {
      created.push(await Payment.create({
        clinicId: invoice.clinicId, locationId: invoice.locationId, patientId: invoice.patientId, appointmentId: invoice.appointmentId, invoiceId: invoice._id, kind: 'refund',
        amountCents: -amount, currency: invoice.currency, paidAt: new Date(), method: payment.method as any, status: 'succeeded', processor: 'manual',
        processorPaymentId: `refund:${crypto.randomUUID()}`, refundOfPaymentId: payment._id, reason: input.reason ?? null, createdByUserId: userId,
      }));
    }
  } catch (error) {
    await Payment.deleteMany({ _id: { $in: created.map(c => c._id) } });
    await Invoice.updateOne({ _id: invoice._id }, { $inc: { refundedCents: -input.amountCents } });
    throw error;
  }
  return { refunds: created, invoice: await syncInvoice(invoice._id) };
}

export async function voidInvoice(invoice: IInvoice): Promise<IInvoice> {
  if (invoice.status === 'void') throw Errors.BadRequest('Invoice is already void');
  if (invoice.paidCents > invoice.refundedCents) throw Errors.BadRequest('Refund the payments before voiding this invoice');
  invoice.status = 'void'; invoice.voidedAt = new Date(); invoice.balanceCents = 0;
  await invoice.save();
  return invoice;
}

/** Cherry / CareCredit tracking. When financing is funded, the funded amount is booked as a payment exactly once. */
export async function setFinancing(invoice: IInvoice, body: any, userId: string | null): Promise<IInvoice> {
  const provider = body.provider === null ? null : String(body.provider || '');
  const status = body.status === null ? null : String(body.status || '');
  if (provider && !(FINANCING_PROVIDERS as readonly string[]).includes(provider)) throw Errors.BadRequest(`Financing provider must be one of: ${FINANCING_PROVIDERS.join(', ')}`);
  if (status && !(FINANCING_STATUSES as readonly string[]).includes(status)) throw Errors.BadRequest(`Financing status must be one of: ${FINANCING_STATUSES.join(', ')}`);
  const amountCents = readMoneyInput(body, { cents: 'amountCents', dollars: 'amount' }, 'Financed amount');
  if (amountCents !== undefined && (amountCents < 0 || amountCents > invoice.totalCents)) throw Errors.BadRequest('Financed amount must be between zero and the invoice total');

  if (provider !== undefined) invoice.financing.provider = (provider || null) as any;
  if (status !== undefined) invoice.financing.status = (status || null) as any;
  if (body.referenceId !== undefined) invoice.financing.referenceId = body.referenceId || null;
  if (amountCents !== undefined) invoice.financing.amountCents = amountCents;
  await invoice.save();

  if (invoice.financing.status === 'funded' && invoice.financing.amountCents > 0 && !invoice.financing.fundedAt) {
    const already = await Payment.exists({ invoiceId: invoice._id, processorPaymentId: `financing:${invoice._id}` });
    if (!already) {
      const amount = Math.min(invoice.financing.amountCents, balanceFor(invoice));
      if (amount > 0) await recordPayment(invoice, { amountCents: amount, method: 'financing', processor: 'other', processorPaymentId: `financing:${invoice._id}`, reason: `Funded by ${invoice.financing.provider || 'lender'}` }, userId);
    }
    await Invoice.updateOne({ _id: invoice._id }, { $set: { 'financing.fundedAt': new Date() } });
  }
  return (await Invoice.findById(invoice._id))!;
}
