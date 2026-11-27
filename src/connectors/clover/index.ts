import { Types } from 'mongoose';
import { Payment } from '../../models';
import { createHttpClient } from '../framework/http';
import { Connector, ConnectorContext, HttpClient, SyncError, SyncOptions, SyncResult } from '../framework/types';
import { PaymentFields, upsertPatient, upsertPayment, upsertTreatment, walkInPatientId } from '../framework/upsert';

/**
 * Clover connector (REST v3). Authenticates with a merchant API token.
 *
 * Money: Clover amounts (`amount`, `tipAmount`, item `price`) are integer CENTS. They are used as-is; nothing is multiplied
 * by 100. (Treating them as dollars is the well-known "Clover bug" this module exists to avoid; see tests.)
 *
 * Verified from Clover's documentation: GET /v3/merchants/{mId}/payments with `filter=createdTime>=…` (unix ms), `limit`/`offset`
 * paging, and a 90-day window enforced on payment endpoints — so backfills are cut into windows of at most 85 days.
 * Assumptions to confirm in a Clover sandbox before production: `amount` excludes `tipAmount`; payments carry no customer, so
 * payments land on the "walk-in (unmatched)" patient until orders are linked; no incremental filter is documented for
 * customers, so customers are re-read in full each run (idempotent).
 */

export const CLOVER_BASES = { production: 'https://api.clover.com', eu: 'https://api.eu.clover.com', sandbox: 'https://apisandbox.dev.clover.com' } as const;
const PAGE = 100;
const MAX_PAGES = 200;
const WINDOW_MS = 85 * 86_400_000;

export function cloverHttp(credentials: Record<string, any>, config: Record<string, any>): HttpClient {
  const base = CLOVER_BASES[(config.environment as keyof typeof CLOVER_BASES) in CLOVER_BASES ? (config.environment as keyof typeof CLOVER_BASES) : 'production'];
  return createHttpClient(base, { Authorization: `Bearer ${credentials.accessToken}`, Accept: 'application/json' });
}

// ── Field mapping (pure; unit-tested) ────────────────────────────────────────────────────

export interface CloverCustomer { id: string; firstName?: string; lastName?: string; marketingAllowed?: boolean; emailAddresses?: { elements?: Array<{ emailAddress?: string }> } | Array<{ emailAddress?: string }>; phoneNumbers?: { elements?: Array<{ phoneNumber?: string }> } | Array<{ phoneNumber?: string }> }
const first = <T>(v: { elements?: T[] } | T[] | undefined): T | undefined => (Array.isArray(v) ? v[0] : v?.elements?.[0]);
export function mapCloverCustomer(c: CloverCustomer) {
  const email = first<{ emailAddress?: string }>(c.emailAddresses)?.emailAddress?.trim() || null;
  const phone = first<{ phoneNumber?: string }>(c.phoneNumbers)?.phoneNumber?.trim() || null;
  const f = c.firstName?.trim() || '', l = c.lastName?.trim() || '';
  return { externalId: c.id, firstName: f || (email ? email.split('@')[0] : 'Unknown'), lastName: l || (f ? '' : 'Customer'), email, phone, consentMarketing: c.marketingAllowed === true, leadSource: 'clover' };
}

export const cloverStatus = (result?: string, voided?: boolean): PaymentFields['status'] => (voided || result === 'FAIL' ? 'failed' : result === 'SUCCESS' ? 'succeeded' : 'pending');
export function cloverMethod(label?: string): PaymentFields['method'] {
  const l = (label || '').toLowerCase();
  if (l.includes('cash')) return 'cash';
  if (l.includes('credit') || l.includes('debit') || l.includes('card')) return 'card';
  return 'other';
}

export interface CloverPayment { id: string; amount?: number; tipAmount?: number; createdTime?: number; result?: string; voided?: boolean; tender?: { label?: string } }
export function mapCloverPayment(p: CloverPayment, currency = 'USD') {
  const amount = p.amount ?? 0, tip = p.tipAmount ?? 0;
  if (!Number.isSafeInteger(amount) || !Number.isSafeInteger(tip)) throw new Error(`Payment ${p.id} has a non-integer amount`);
  return { externalId: p.id, amountCents: amount + tip, currency, paidAt: new Date(p.createdTime || Date.now()), method: cloverMethod(p.tender?.label), status: cloverStatus(p.result, p.voided) };
}

export interface CloverRefund { id: string; amount?: number; createdTime?: number; payment?: { id?: string } }
export function mapCloverRefund(r: CloverRefund, currency = 'USD') {
  if (!Number.isSafeInteger(r.amount)) throw new Error(`Refund ${r.id} has a non-integer amount`);
  return { externalId: `refund:${r.id}`, amountCents: -Math.abs(r.amount as number), currency, paidAt: new Date(r.createdTime || Date.now()), paymentId: r.payment?.id || null };
}

export interface CloverItem { id: string; name?: string; price?: number; priceType?: string; hidden?: boolean; deleted?: boolean }
/** Fixed-price, visible items become treatments. */
export function mapCloverItem(i: CloverItem) {
  if (!i.name || i.hidden || i.deleted || (i.priceType && i.priceType !== 'FIXED') || !Number.isSafeInteger(i.price)) return null;
  return { externalId: i.id, name: i.name, priceCents: i.price as number, durationMinutes: 60 };
}

/** Split [from, to] into windows of at most 85 days (Clover rejects payment queries over 90 days). */
export function timeWindows(from: Date, to: Date, windowMs = WINDOW_MS): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let start = +from; start < +to; start += windowMs) out.push([start, Math.min(+to, start + windowMs)]);
  return out;
}

const filterQuery = (field: string, from: number, to: number) => `filter=${encodeURIComponent(`${field}>=${from}`)}&filter=${encodeURIComponent(`${field}<=${to}`)}`;

async function* offsetPages<T>(http: HttpClient, base: string, query: string): AsyncGenerator<T[]> {
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await http.request<{ elements?: T[] }>({ url: `${base}?${query}${query ? '&' : ''}limit=${PAGE}&offset=${page * PAGE}` });
    const rows = res.data?.elements || [];
    yield rows;
    if (rows.length < PAGE) return;
  }
}

export const cloverConnector: Connector = {
  key: 'clover',
  label: 'Clover',
  description: 'Payments, customers and items from Clover POS.',
  auth: 'api_key',
  syncIntervalMinutes: 180,
  fields: [
    { name: 'accessToken', label: 'Merchant API token', secret: true, required: true, help: 'Clover dashboard → Setup → API Tokens (or your app’s merchant token).' },
    { name: 'merchantId', label: 'Merchant ID', required: true },
    { name: 'environment', label: 'Region / environment', required: true, options: [{ value: 'production', label: 'United States (production)' }, { value: 'eu', label: 'Europe' }, { value: 'sandbox', label: 'Sandbox (testing)' }] },
    { name: 'currency', label: 'Currency (3 letters)', help: 'Clover payments carry no currency; defaults to USD.' },
  ],

  async connect(input) {
    const token = String(input.credentials.accessToken || '').trim();
    const merchantId = String(input.credentials.merchantId || '').trim();
    if (!token || !merchantId) throw new SyncError('Merchant ID and API token are required', 'invalid');
    if (!/^[A-Za-z0-9]{6,20}$/.test(merchantId)) throw new SyncError('That merchant ID does not look right', 'invalid');
    const env = ['eu', 'sandbox'].includes(input.credentials.environment) ? input.credentials.environment : 'production';
    const currency = String(input.credentials.currency || 'USD').toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new SyncError('Currency must be a 3-letter code', 'invalid');
    const http = cloverHttp({ accessToken: token }, { environment: env });
    const res = await http.request<{ id?: string; name?: string }>({ url: `/v3/merchants/${merchantId}` });
    if (!res.data?.id) throw new SyncError('Clover did not recognise that merchant', 'auth');
    return { credentials: { accessToken: token }, config: { environment: env, merchantId, currency }, account: { externalAccountId: res.data.id, externalLocationId: null, name: res.data.name || null } };
  },

  async sync(ctx: ConnectorContext, opts: SyncOptions): Promise<SyncResult> {
    const { http, config, clinicId } = ctx;
    const m = `/v3/merchants/${config.merchantId}`;
    const currency = config.currency || 'USD';
    const started = Date.now();
    const overBudget = () => Date.now() - started > opts.budgetMs;
    const counts = { patients: 0, treatments: 0, payments: 0, refunds: 0, unmatched: 0 };
    let partial = false;
    let nextSince: Date | undefined;

    for await (const batch of offsetPages<CloverItem>(http, `${m}/items`, '')) {
      for (const item of batch) { const t = mapCloverItem(item); if (t && await upsertTreatment(clinicId, 'clover', t.externalId, t)) counts.treatments++; }
    }

    for await (const batch of offsetPages<CloverCustomer>(http, `${m}/customers`, 'expand=emailAddresses,phoneNumbers')) {
      for (const c of batch) { const mapped = mapCloverCustomer(c); if ((await upsertPatient(clinicId, 'clover', mapped.externalId, mapped)).created) counts.patients++; }
      if (overBudget()) { partial = true; break; }
    }

    const walkIn = await walkInPatientId(clinicId);
    for (const [from, to] of partial ? [] : timeWindows(opts.since, ctx.now)) {
      for await (const batch of offsetPages<CloverPayment>(http, `${m}/payments`, `${filterQuery('createdTime', from, to)}&expand=tender`)) {
        for (const p of batch) {
          let mapped; try { mapped = mapCloverPayment(p, currency); } catch (error) { ctx.log('Skipped a payment', { id: p.id, reason: (error as Error).message }); continue; }
          if (await upsertPayment(clinicId, 'clover', mapped.externalId, { patientId: walkIn, amountCents: mapped.amountCents, currency: mapped.currency, paidAt: mapped.paidAt, method: mapped.method, status: mapped.status, unmatched: true })) { counts.payments++; counts.unmatched++; }
        }
      }
      for await (const batch of offsetPages<CloverRefund>(http, `${m}/refunds`, filterQuery('createdTime', from, to))) {
        for (const r of batch) {
          let mapped; try { mapped = mapCloverRefund(r, currency); } catch { continue; }
          const original = mapped.paymentId ? await Payment.findOne({ clinicId, processor: 'clover', processorPaymentId: mapped.paymentId }).select('_id patientId method').lean() : null;
          if (await upsertPayment(clinicId, 'clover', mapped.externalId, { patientId: (original?.patientId as Types.ObjectId) ?? walkIn, amountCents: mapped.amountCents, currency: mapped.currency, paidAt: mapped.paidAt, method: (original?.method as PaymentFields['method']) || 'card', status: 'succeeded', kind: 'refund', refundOfPaymentId: original?._id ?? null, unmatched: !original })) counts.refunds++;
        }
      }
      // Finished this window: if time is up, resume from here next run.
      if (overBudget() && to < +ctx.now) { partial = true; nextSince = new Date(to); break; }
    }
    return { counts, partial, nextSince };
  },
};
