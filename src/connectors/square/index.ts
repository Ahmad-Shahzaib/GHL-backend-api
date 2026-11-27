import crypto from 'crypto';
import { Types } from 'mongoose';
import { Patient, Payment } from '../../models';
import { createHttpClient } from '../framework/http';
import { Connector, ConnectorContext, HttpClient, SyncError, SyncOptions, SyncResult } from '../framework/types';
import { PaymentFields, upsertPatient, upsertPayment, upsertTreatment, walkInPatientId } from '../framework/upsert';

/**
 * Square connector (REST v2). Authenticates with a Square access token (personal access token for your own account).
 * Amounts from Square (`amount_money.amount`, `total_money.amount`) are ALREADY integer cents; they are never multiplied.
 *
 * Verified against Square's documentation: ListPayments `begin_time`/`end_time` (created_at, RFC 3339), cursor pagination
 * (max 100 per page), webhook signature = base64(HMAC-SHA256(key, notificationUrl + rawBody)).
 * Not yet exercised against a live Square account in this repository (no credentials were available) — run a sandbox
 * connect + sync before relying on it.
 */

export const SQUARE_BASES = { production: 'https://connect.squareup.com', sandbox: 'https://connect.squareupsandbox.com' } as const;
export const SQUARE_VERSION = process.env.SQUARE_API_VERSION || '2024-01-18';
const MAX_PAGES = 300;

export function squareHttp(credentials: Record<string, any>, config: Record<string, any>): HttpClient {
  const base = SQUARE_BASES[config.environment === 'sandbox' ? 'sandbox' : 'production'];
  return createHttpClient(base, { Authorization: `Bearer ${credentials.accessToken}`, 'Square-Version': SQUARE_VERSION, 'Content-Type': 'application/json' });
}

// ── Field mapping (pure; unit-tested) ────────────────────────────────────────────────────

export interface SquareCustomer { id: string; given_name?: string; family_name?: string; company_name?: string; email_address?: string; phone_number?: string; birthday?: string }
export function mapSquareCustomer(c: SquareCustomer) {
  const email = c.email_address?.trim() || null;
  const first = c.given_name?.trim() || '';
  const last = c.family_name?.trim() || '';
  const fallback = c.company_name?.trim() || (email ? email.split('@')[0] : 'Unknown');
  // Square uses 0000-MM-DD when the year is unknown; a birthday without a year cannot be used for matching.
  const dob = c.birthday && /^\d{4}-\d{2}-\d{2}$/.test(c.birthday) && !c.birthday.startsWith('0000') ? new Date(`${c.birthday}T00:00:00Z`) : null;
  return { externalId: c.id, firstName: first || fallback, lastName: last || (first ? '' : 'Customer'), email, phone: c.phone_number?.trim() || null, dob: dob && !isNaN(+dob) ? dob : null, leadSource: 'square' };
}

export const squareStatus = (s?: string): PaymentFields['status'] => (s === 'COMPLETED' ? 'succeeded' : s === 'FAILED' || s === 'CANCELED' ? 'failed' : 'pending');
export function squareMethod(sourceType?: string): PaymentFields['method'] {
  switch (sourceType) { case 'CARD': return 'card'; case 'CASH': return 'cash'; case 'BANK_ACCOUNT': return 'bank_transfer'; default: return 'other'; }
}

export interface SquarePayment { id: string; created_at: string; status?: string; source_type?: string; customer_id?: string; amount_money?: { amount: number; currency: string }; total_money?: { amount: number; currency: string } }
export function mapSquarePayment(p: SquarePayment) {
  // total_money includes tips; that is what the clinic actually collected.
  const money = p.total_money || p.amount_money;
  if (!money || !Number.isSafeInteger(money.amount)) throw new Error(`Payment ${p.id} has no integer amount`);
  return { externalId: p.id, amountCents: money.amount, currency: money.currency || 'USD', paidAt: new Date(p.created_at), method: squareMethod(p.source_type), status: squareStatus(p.status), customerId: p.customer_id || null };
}

export interface SquareRefund { id: string; payment_id?: string; status?: string; created_at: string; amount_money: { amount: number; currency: string } }
export function mapSquareRefund(r: SquareRefund) {
  if (!Number.isSafeInteger(r.amount_money?.amount)) throw new Error(`Refund ${r.id} has no integer amount`);
  return { externalId: `refund:${r.id}`, amountCents: -Math.abs(r.amount_money.amount), currency: r.amount_money.currency || 'USD', paidAt: new Date(r.created_at), paymentId: r.payment_id || null, status: r.status === 'COMPLETED' ? 'succeeded' as const : r.status === 'PENDING' ? 'pending' as const : 'failed' as const };
}

export interface SquareItem { id: string; is_deleted?: boolean; item_data?: { name?: string; product_type?: string; variations?: Array<{ item_variation_data?: { price_money?: { amount: number }; service_duration?: number } }> } }
/** Only appointment services become treatments (retail products are not bookable). */
export function mapSquareItem(o: SquareItem) {
  const d = o.item_data;
  if (!d?.name || o.is_deleted || d.product_type !== 'APPOINTMENTS_SERVICE') return null;
  const variation = d.variations?.find(v => Number.isSafeInteger(v.item_variation_data?.price_money?.amount))?.item_variation_data;
  if (!variation) return null;
  const durationMs = variation.service_duration;
  return { externalId: o.id, name: d.name, priceCents: variation.price_money!.amount, durationMinutes: durationMs ? Math.max(1, Math.round(durationMs / 60_000)) : 60 };
}

// ── Sync ─────────────────────────────────────────────────────────────────────────────────

async function* pages<T>(http: HttpClient, req: { method?: 'GET' | 'POST'; url: string; params?: Record<string, any>; body?: Record<string, any> }, key: string, maxPages = MAX_PAGES): AsyncGenerator<T[]> {
  let cursor: string | undefined;
  for (let i = 0; i < maxPages; i++) {
    const res = await http.request<any>(req.method === 'POST'
      ? { method: 'POST', url: req.url, data: { ...req.body, ...(cursor ? { cursor } : {}) } }
      : { url: req.url, params: { ...req.params, ...(cursor ? { cursor } : {}) } });
    yield (res.data?.[key] || []) as T[];
    cursor = res.data?.cursor;
    if (!cursor) return;
  }
}

export const squareConnector: Connector = {
  key: 'square',
  label: 'Square',
  description: 'Payments, customers and your service catalogue from Square POS.',
  auth: 'api_key',
  syncIntervalMinutes: 180,
  fields: [
    { name: 'accessToken', label: 'Access token', secret: true, required: true, help: 'Square Developer Dashboard → your application → Credentials → Access token.' },
    { name: 'environment', label: 'Environment', required: true, options: [{ value: 'production', label: 'Production' }, { value: 'sandbox', label: 'Sandbox (testing)' }] },
    { name: 'locationId', label: 'Location ID (optional)', help: 'Leave empty to use your first active location.' },
    { name: 'webhookSignatureKey', label: 'Webhook signature key (optional)', secret: true, help: 'Needed only for instant updates via webhooks.' },
  ],

  async connect(input, _http) {
    const token = String(input.credentials.accessToken || '').trim();
    if (!token) throw new SyncError('An access token is required', 'invalid');
    const environment = input.credentials.environment === 'sandbox' ? 'sandbox' : 'production';
    const http = squareHttp({ accessToken: token }, { environment });
    const res = await http.request<{ locations?: Array<{ id: string; name?: string; merchant_id?: string; status?: string; currency?: string }> }>({ url: '/v2/locations' });
    const locations = (res.data.locations || []).filter(l => l.status === 'ACTIVE');
    const wanted = input.credentials.locationId?.trim();
    const location = wanted ? locations.find(l => l.id === wanted) : locations[0];
    if (!location) throw new SyncError(wanted ? `Location ${wanted} was not found in this Square account` : 'This Square account has no active locations', 'invalid');
    return {
      credentials: { accessToken: token, ...(input.credentials.webhookSignatureKey ? { webhookSignatureKey: input.credentials.webhookSignatureKey.trim() } : {}) },
      config: { environment, locationId: location.id, locationName: location.name || null, currency: location.currency || 'USD' },
      account: { externalAccountId: location.merchant_id || location.id, externalLocationId: location.id, name: location.name || null },
    };
  },

  async sync(ctx: ConnectorContext, opts: SyncOptions): Promise<SyncResult> {
    const { http, config, clinicId } = ctx;
    const started = Date.now();
    const overBudget = () => Date.now() - started > opts.budgetMs;
    const counts = { patients: 0, treatments: 0, payments: 0, refunds: 0, unmatched: 0 };
    const customerCache = new Map<string, Types.ObjectId>();
    let partial = false;
    let nextSince: Date | undefined;

    // 1. Catalogue → treatments (small, always read in full)
    for await (const batch of pages<SquareItem>(http, { method: 'POST', url: '/v2/catalog/search', body: { object_types: ['ITEM'], limit: 100 } }, 'objects', 50)) {
      for (const obj of batch) { const m = mapSquareItem(obj); if (m && await upsertTreatment(clinicId, 'square', m.externalId, m)) counts.treatments++; }
    }

    // 2. Customers changed since `since` → patients (matched to existing patients by email/phone before creating)
    for await (const batch of pages<SquareCustomer>(http, { method: 'POST', url: '/v2/customers/search', body: { limit: 100, query: { filter: { updated_at: { start_at: opts.since.toISOString() } }, sort: { field: 'CREATED_AT', order: 'ASC' } } } }, 'customers')) {
      for (const c of batch) {
        const m = mapSquareCustomer(c);
        const r = await upsertPatient(clinicId, 'square', m.externalId, m);
        customerCache.set(m.externalId, r.id);
        if (r.created) counts.patients++;
      }
      if (overBudget()) { partial = true; break; }
    }

    const patientFor = async (customerId: string | null): Promise<{ id: Types.ObjectId; matched: boolean }> => {
      if (customerId) {
        const hit = customerCache.get(customerId) || (await Patient.findOne({ clinicId, externalRefs: { $elemMatch: { source: 'square', externalId: customerId } } }).select('_id').lean())?._id;
        if (hit) { customerCache.set(customerId, hit); return { id: hit, matched: true }; }
      }
      return { id: await walkInPatientId(clinicId), matched: false };
    };

    // 3. Payments created in the window
    if (!partial) {
      let lastCreated: Date | null = null;
      let pageCount = 0;
      for await (const batch of pages<SquarePayment>(http, { url: '/v2/payments', params: { begin_time: opts.since.toISOString(), end_time: ctx.now.toISOString(), location_id: config.locationId, sort_order: 'ASC', limit: 100 } }, 'payments')) {
        for (const p of batch) {
          let m; try { m = mapSquarePayment(p); } catch (error) { ctx.log('Skipped a payment', { id: p.id, reason: (error as Error).message }); continue; }
          const who = await patientFor(m.customerId);
          if (await upsertPayment(clinicId, 'square', m.externalId, { patientId: who.id, amountCents: m.amountCents, currency: m.currency, paidAt: m.paidAt, method: m.method, status: m.status, unmatched: !who.matched })) {
            counts.payments++; if (!who.matched) counts.unmatched++;
          }
          lastCreated = m.paidAt;
        }
        pageCount++;
        if (overBudget() || pageCount >= MAX_PAGES) { partial = true; nextSince = lastCreated ?? undefined; break; }
      }
    }

    // 4. Refunds → negative payments linked to the original
    if (!partial) {
      for await (const batch of pages<SquareRefund>(http, { url: '/v2/refunds', params: { begin_time: opts.since.toISOString(), end_time: ctx.now.toISOString(), location_id: config.locationId, sort_order: 'ASC', limit: 100 } }, 'refunds')) {
        for (const r of batch) {
          let m; try { m = mapSquareRefund(r); } catch { continue; }
          if (m.status !== 'succeeded') continue;
          const original = m.paymentId ? await Payment.findOne({ clinicId, processor: 'square', processorPaymentId: m.paymentId }).select('_id patientId method').lean() : null;
          const patientId = original?.patientId ?? await walkInPatientId(clinicId);
          if (await upsertPayment(clinicId, 'square', m.externalId, { patientId, amountCents: m.amountCents, currency: m.currency, paidAt: m.paidAt, method: (original?.method as PaymentFields['method']) || 'card', status: 'succeeded', kind: 'refund', refundOfPaymentId: original?._id ?? null, unmatched: !original })) counts.refunds++;
        }
        if (overBudget()) { partial = true; nextSince = nextSince ?? opts.since; break; }
      }
    }

    // 5. Payments that were still pending last time may have completed since
    const pending = await Payment.find({ clinicId, processor: 'square', status: 'pending', kind: 'payment' }).limit(50).select('processorPaymentId').lean();
    for (const row of pending) {
      try {
        const res = await http.request<{ payment?: SquarePayment }>({ url: `/v2/payments/${row.processorPaymentId}` });
        if (res.data.payment) await Payment.updateOne({ _id: row._id }, { $set: { status: squareStatus(res.data.payment.status) } });
      } catch (error) { if (error instanceof SyncError && error.needsReconnect) throw error; }
    }
    return { counts, partial, nextSince };
  },

  webhook(ctx, req) {
    const key = ctx.credentials.webhookSignatureKey;
    const given = req.headers['x-square-hmacsha256-signature'];
    if (!key || !given) return { valid: false, triggerSync: false };
    const expected = crypto.createHmac('sha256', key).update(req.url + req.rawBody).digest('base64');
    const a = Buffer.from(expected), b = Buffer.from(given);
    const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
    let type = '';
    try { type = String(JSON.parse(req.rawBody).type || ''); } catch { /* not JSON */ }
    return { valid, triggerSync: valid && /^(payment|refund|customer|catalog)\./.test(type) };
  },
};
