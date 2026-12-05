import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { AdSpend, CapiEvent, Clinic, Opportunity, Patient, Payment, Appointment } from '../../models';
import { intakeLead, LeadInput } from '../../services/leads/leadService';
import { tenantContext } from '../../tenancy';
import { toCents } from '../../utils/money';
import { createHttpClient } from '../framework/http';
import { Connector, ConnectorContext, HttpClient, SyncError, SyncOptions, SyncResult } from '../framework/types';

/**
 * Meta connectors (M4.1 / M4.2). All three talk to the Graph API with a token the clinic pastes in
 * (a System User token from Business Settings is the stable choice: it does not expire every 60 days).
 *
 *  - meta_ads   daily spend, impressions, clicks and platform leads per ad      (scope: ads_read)
 *  - meta_leads Lead Ads form submissions into the leads pipeline                (scopes: leads_retrieval, pages_manage_ads, pages_show_list)
 *  - meta_capi  Conversions API: Lead, Schedule and Purchase events back to Meta (pixel / dataset access token)
 *
 * Written against Meta's documented endpoints but NOT yet exercised against a live Meta account in this repository
 * (no credentials were available). Connect a test ad account / page / pixel (use the CAPI "test event code") first.
 */
export const META_GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v23.0';
export const META_BASE = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
const MAX_PAGES = 200;

export function metaHttp(credentials: Record<string, any>): HttpClient {
  const token = credentials.accessToken || credentials.pageAccessToken;
  return createHttpClient(META_BASE, token ? { Authorization: `Bearer ${token}` } : {});
}

/** Follow Graph `paging.next` links (absolute URLs) until done or out of budget. */
async function* pages<T>(http: HttpClient, url: string, params: Record<string, string | number | undefined>, deadline: number): AsyncGenerator<T[], void, unknown> {
  let next: string | null = url;
  let first = true;
  for (let i = 0; next && i < MAX_PAGES; i += 1) {
    if (Date.now() > deadline) throw Object.assign(new Error('budget'), { budget: true });
    const res: { data: { data?: T[]; paging?: { next?: string } } } = await http.request({ url: next, params: first ? params : undefined });
    first = false;
    yield res.data.data || [];
    next = res.data.paging?.next || null;
  }
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const actId = (raw: string) => { const id = String(raw || '').trim().replace(/^act_/, ''); if (!/^\d{5,25}$/.test(id)) throw new SyncError('Ad account ID should look like act_1234567890', 'invalid'); return `act_${id}`; };

// ── Meta Ads: spend ──────────────────────────────────────────────────────────

export interface MetaInsightRow { date_start: string; campaign_id?: string; campaign_name?: string; adset_id?: string; adset_name?: string; ad_id?: string; ad_name?: string; spend?: string; impressions?: string; clicks?: string; actions?: Array<{ action_type: string; value: string }> }

/** Pure mapping of one insights row (account currency, decimal string) to an AdSpend document. */
export function mapInsight(row: MetaInsightRow, currency: string) {
  const leads = (row.actions || []).filter(a => a.action_type === 'lead' || a.action_type === 'onsite_conversion.lead_grouped').reduce((max, a) => Math.max(max, Math.round(Number(a.value) || 0)), 0);
  return {
    platform: 'meta' as const, date: row.date_start, campaignId: row.campaign_id || null, campaignName: row.campaign_name || null, adSetId: row.adset_id || null, adSetName: row.adset_name || null,
    adId: row.ad_id || null, adName: row.ad_name || null, spendCents: toCents(row.spend || '0'), impressions: Math.round(Number(row.impressions) || 0), clicks: Math.round(Number(row.clicks) || 0),
    platformLeads: leads, currency: (currency || 'USD').toUpperCase(), source: 'meta_api' as const,
  };
}

export const metaAdsConnector: Connector = {
  key: 'meta_ads', label: 'Meta Ads', description: 'Daily ad spend, clicks and leads from Facebook and Instagram ads, for cost per lead, CAC and ROAS.', auth: 'api_key', syncIntervalMinutes: 360,
  fields: [
    { name: 'accessToken', label: 'Access token', secret: true, required: true, help: 'A System User token with ads_read, from Meta Business Settings → System users.' },
    { name: 'adAccountId', label: 'Ad account ID', required: true, help: 'Looks like act_1234567890 (Ads Manager → account dropdown).' },
  ],
  async connect(input, http) {
    const account = actId(input.credentials.adAccountId);
    const res = await http.request<{ id: string; name?: string; currency?: string; timezone_name?: string; account_status?: number }>({ url: `/${account}`, params: { fields: 'id,name,currency,timezone_name,account_status' } });
    return {
      credentials: { accessToken: input.credentials.accessToken },
      config: { adAccountId: account, currency: res.data.currency || 'USD', timezone: res.data.timezone_name || null },
      account: { externalAccountId: account, name: res.data.name || account },
    };
  },
  async sync(ctx: ConnectorContext, opts: SyncOptions): Promise<SyncResult> {
    const account = actId(ctx.config.adAccountId);
    const deadline = Date.now() + opts.budgetMs;
    // Meta keeps adjusting the last few days (late attribution): always re-read 3 days.
    const start = new Date(Math.min(opts.since.getTime(), ctx.now.getTime() - 3 * 86400000));
    const counts = { adSpendRows: 0 };
    for (let from = new Date(start); from <= ctx.now; from = new Date(from.getTime() + 30 * 86400000)) {
      const to = new Date(Math.min(from.getTime() + 29 * 86400000, ctx.now.getTime()));
      try {
        for await (const rows of pages<MetaInsightRow>(ctx.http, `/${account}/insights`, { level: 'ad', time_increment: 1, time_range: JSON.stringify({ since: ymd(from), until: ymd(to) }), fields: 'campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,spend,impressions,clicks,actions,date_start', limit: 500 }, deadline)) {
          for (const row of rows) {
            const doc = mapInsight(row, ctx.config.currency);
            await AdSpend.updateOne({ clinicId: new Types.ObjectId(ctx.clinicId), platform: 'meta', date: doc.date, campaignId: doc.campaignId, campaignName: doc.campaignName, adSetId: doc.adSetId, adId: doc.adId }, { $set: doc }, { upsert: true });
            counts.adSpendRows += 1;
          }
        }
      } catch (error) {
        if ((error as { budget?: boolean }).budget) return { counts, partial: true, nextSince: from };
        throw error;
      }
    }
    return { counts };
  },
};

// ── Meta Lead Ads ────────────────────────────────────────────────────────────

export interface MetaLead { id: string; created_time: string; field_data?: Array<{ name: string; values: string[] }>; ad_id?: string; adset_id?: string; campaign_id?: string; form_id?: string; platform?: string; is_organic?: boolean }

/** Pure mapping of a Lead Ads submission to lead input. Unknown questions go into the message. */
export function mapMetaLead(lead: MetaLead, formName?: string): LeadInput {
  const f = new Map((lead.field_data || []).map(d => [d.name.toLowerCase(), (d.values || []).join(', ')]));
  const known = new Set(['full_name', 'first_name', 'last_name', 'email', 'phone_number', 'phone']);
  const extras = [...f.entries()].filter(([k]) => !known.has(k)).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`);
  const platform = String(lead.platform || '').toLowerCase();
  return {
    fullName: f.get('full_name') || null, firstName: f.get('first_name') || null, lastName: f.get('last_name') || null,
    email: f.get('email') || null, phone: f.get('phone_number') || f.get('phone') || null,
    message: extras.length ? extras.join('\n') : null, interest: formName || null,
    leadSource: platform === 'ig' ? 'Instagram' : 'Facebook',
    adRef: { platform: 'meta', campaignId: lead.campaign_id || null, adSetId: lead.adset_id || null, adId: lead.ad_id || null },
    utm: { source: platform === 'ig' ? 'instagram' : 'facebook', medium: lead.is_organic ? 'organic' : 'paid' },
    externalRef: { source: 'meta_lead', externalId: lead.id },
  };
}

export const metaLeadsConnector: Connector = {
  key: 'meta_leads', label: 'Meta Lead Ads', description: 'New Facebook and Instagram lead form submissions go straight into your leads pipeline.', auth: 'api_key', syncIntervalMinutes: 15,
  fields: [
    { name: 'pageAccessToken', label: 'Page access token', secret: true, required: true, help: 'A Page token (or System User token) with leads_retrieval and pages_manage_ads for the Page that runs the lead ads.' },
    { name: 'pageId', label: 'Facebook Page ID', required: true, help: 'Page → About → Page transparency, or the number in the Page URL.' },
  ],
  async connect(input, http) {
    const pageId = String(input.credentials.pageId || '').trim();
    if (!/^\d{5,25}$/.test(pageId)) throw new SyncError('Page ID should be a number', 'invalid');
    const res = await http.request<{ id: string; name?: string }>({ url: `/${pageId}`, params: { fields: 'id,name' } });
    return { credentials: { pageAccessToken: input.credentials.pageAccessToken }, config: { pageId }, account: { externalAccountId: pageId, externalLocationId: pageId, name: res.data.name || pageId } };
  },
  async sync(ctx, opts) {
    const deadline = Date.now() + opts.budgetMs;
    const since = Math.floor(Math.max(opts.since.getTime(), ctx.now.getTime() - 90 * 86400000) / 1000); // Meta keeps leads 90 days
    const counts = { forms: 0, leads: 0, newLeads: 0 };
    try {
      for await (const forms of pages<{ id: string; name?: string }>(ctx.http, `/${ctx.config.pageId}/leadgen_forms`, { fields: 'id,name,status', limit: 100 }, deadline)) {
        for (const form of forms) {
          counts.forms += 1;
          for await (const leads of pages<MetaLead>(ctx.http, `/${form.id}/leads`, { fields: 'id,created_time,field_data,ad_id,adset_id,campaign_id,form_id,platform,is_organic', filtering: JSON.stringify([{ field: 'time_created', operator: 'GREATER_THAN', value: since }]), limit: 100 }, deadline)) {
            for (const lead of leads) {
              counts.leads += 1;
              const input = mapMetaLead(lead, form.name);
              if (!input.email && !input.phone) continue;
              const r = await intakeLead(ctx.clinicId, input, { channel: 'meta_lead_ads', now: new Date(lead.created_time) });
              if (r.newOpportunity) counts.newLeads += 1;
            }
          }
        }
      }
    } catch (error) {
      if ((error as { budget?: boolean }).budget) return { counts, partial: true, nextSince: opts.since };
      throw error;
    }
    return { counts };
  },
};

// ── Conversions API ──────────────────────────────────────────────────────────

export const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
/** Meta's normalisation: emails lower-case trimmed; phones digits only with country code. */
export function normalisePhoneForMeta(phone: string | null | undefined, defaultCountry = '1'): string | null {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 7) return null;
  return digits.length === 10 ? `${defaultCountry}${digits}` : digits;
}

export interface CapiPatient { _id: unknown; email?: string | null; phone?: string | null; firstName?: string; lastName?: string; clickIds?: { fbc?: string | null; fbp?: string | null; fbclid?: string | null } }

/**
 * Build one server event. Only hashed identifiers, the event name, time and (for Purchase) the amount are sent —
 * never treatment names, notes or anything clinical.
 */
export function buildCapiEvent(name: 'Lead' | 'Schedule' | 'Purchase', eventId: string, at: Date, p: CapiPatient, extra: { valueCents?: number; currency?: string; website?: boolean } = {}) {
  const em = p.email ? sha256(p.email.trim().toLowerCase()) : undefined;
  const ph = normalisePhoneForMeta(p.phone);
  const fn = p.firstName && p.firstName !== 'Unknown' ? sha256(p.firstName.trim().toLowerCase()) : undefined;
  const ln = p.lastName && p.lastName !== '-' ? sha256(p.lastName.trim().toLowerCase()) : undefined;
  const fbc = p.clickIds?.fbc || (p.clickIds?.fbclid ? `fb.1.${at.getTime()}.${p.clickIds.fbclid}` : undefined);
  return {
    event_name: name, event_time: Math.floor(at.getTime() / 1000), event_id: eventId, action_source: extra.website ? 'website' : 'system_generated',
    user_data: { ...(em ? { em: [em] } : {}), ...(ph ? { ph: [sha256(ph)] } : {}), ...(fn ? { fn: [fn] } : {}), ...(ln ? { ln: [ln] } : {}), external_id: [sha256(String(p._id))], ...(fbc ? { fbc } : {}), ...(p.clickIds?.fbp ? { fbp: p.clickIds.fbp } : {}) },
    ...(name === 'Purchase' ? { custom_data: { currency: (extra.currency || 'USD').toUpperCase(), value: (extra.valueCents || 0) / 100 } } : {}),
  };
}

export const metaCapiConnector: Connector = {
  key: 'meta_capi', label: 'Meta Conversions API', description: 'Tell Meta which ads produced leads, bookings and sales, so it can optimise delivery. Off until you switch it on in Clinic Settings.', auth: 'api_key', syncIntervalMinutes: 10,
  fields: [
    { name: 'pixelId', label: 'Pixel / dataset ID', required: true },
    { name: 'accessToken', label: 'Conversions API access token', secret: true, required: true, help: 'Events Manager → your dataset → Settings → Generate access token.' },
    { name: 'testEventCode', label: 'Test event code (optional)', help: 'While testing, events appear in Events Manager → Test events. Remove it to go live.' },
  ],
  async connect(input, http) {
    const pixelId = String(input.credentials.pixelId || '').trim();
    if (!/^\d{5,25}$/.test(pixelId)) throw new SyncError('Pixel ID should be a number', 'invalid');
    const res = await http.request<{ id: string; name?: string }>({ url: `/${pixelId}`, params: { fields: 'id,name' } });
    return { credentials: { accessToken: input.credentials.accessToken }, config: { pixelId, testEventCode: String(input.credentials.testEventCode || '').trim() || null }, account: { externalAccountId: pixelId, name: res.data.name || pixelId } };
  },
  async sync(ctx, opts) {
    const cid = new Types.ObjectId(ctx.clinicId);
    const clinic = await tenantContext.bypass(() => Clinic.findById(cid).select('marketing currency').lean());
    if (!clinic?.marketing?.capiEnabled) return { counts: { skipped: 1 } };
    // Meta rejects events older than 7 days.
    const since = new Date(Math.max(opts.since.getTime() - 3600000, ctx.now.getTime() - 7 * 86400000 + 3600000));
    const consenting = { 'consent.marketing': true, deletedAt: null };
    const [opps, appts, pays] = await Promise.all([
      Opportunity.find({ clinicId: cid, openedAt: { $gte: since } }).select('patientId openedAt source').lean(),
      Appointment.find({ clinicId: cid, deletedAt: null, createdAt: { $gte: since }, status: { $in: ['booked', 'confirmed', 'showed', 'completed'] } } as Record<string, unknown>).select('patientId createdAt').lean() as unknown as Promise<Array<{ _id: Types.ObjectId; patientId: Types.ObjectId; createdAt: Date }>>,
      Payment.find({ clinicId: cid, kind: 'payment', status: 'succeeded', amountCents: { $gt: 0 }, paidAt: { $gte: since } }).select('patientId paidAt amountCents currency').lean(),
    ]);
    const patientIds = [...new Set([...opps, ...appts, ...pays].map(r => String(r.patientId)))].map(id => new Types.ObjectId(id));
    const patients = new Map((await Patient.find({ _id: { $in: patientIds }, ...consenting }).select('email phone firstName lastName clickIds').lean()).map(p => [String(p._id), p as unknown as CapiPatient]));
    const candidates = [
      ...opps.map(o => ({ id: `lead:${o._id}`, name: 'Lead' as const, at: new Date(o.openedAt), pid: String(o.patientId), website: o.source !== 'manual' })),
      ...appts.map(a => ({ id: `schedule:${a._id}`, name: 'Schedule' as const, at: new Date(a.createdAt), pid: String(a.patientId), website: false })),
      ...pays.map(p => ({ id: `purchase:${p._id}`, name: 'Purchase' as const, at: new Date(p.paidAt), pid: String(p.patientId), website: false, valueCents: p.amountCents, currency: p.currency })),
    ].filter(c => patients.has(c.pid));
    const done = new Set((await CapiEvent.find({ clinicId: cid, eventId: { $in: candidates.map(c => c.id) } }).select('eventId').lean()).map(e => e.eventId));
    const todo = candidates.filter(c => !done.has(c.id));
    const counts = { sent: 0, failed: 0 };
    for (let i = 0; i < todo.length; i += 500) {
      const batch = todo.slice(i, i + 500);
      const data = batch.map(c => buildCapiEvent(c.name, c.id, c.at, patients.get(c.pid)!, { valueCents: (c as { valueCents?: number }).valueCents, currency: (c as { currency?: string }).currency || clinic.currency, website: c.website }));
      try {
        await ctx.http.request({ method: 'POST', url: `/${ctx.config.pixelId}/events`, data: { data, ...(ctx.config.testEventCode ? { test_event_code: ctx.config.testEventCode } : {}) } });
        await CapiEvent.insertMany(batch.map(c => ({ clinicId: cid, eventId: c.id, eventName: c.name, status: 'sent', sentAt: new Date() })), { ordered: false }).catch(() => undefined);
        counts.sent += batch.length;
      } catch (error) {
        if (error instanceof SyncError && error.retryable) throw error; // the runner retries the whole step
        await CapiEvent.insertMany(batch.map(c => ({ clinicId: cid, eventId: c.id, eventName: c.name, status: 'failed', error: error instanceof Error ? error.message.slice(0, 300) : 'failed' })), { ordered: false }).catch(() => undefined);
        counts.failed += batch.length;
      }
    }
    return { counts };
  },
};
