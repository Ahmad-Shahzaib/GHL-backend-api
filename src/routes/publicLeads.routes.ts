import { createHmac, timingSafeEqual } from 'node:crypto';
import { Request, Response, Router } from 'express';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { publicLeadLimiter } from '../middleware/security';
import { Clinic, LeadForm } from '../models';
import { intakeLead, LeadInput, validateLead } from '../services/leads/leadService';
import { tenantContext } from '../tenancy';
import { isFeatureEnabled } from '../services/platform/featureFlags';
import { brandingForHost } from '../services/platform/branding';
import { publicPlans } from '../services/billing/planService';

/**
 * Public lead capture (M4.2), no login.
 *  POST /api/public/leads/:formKey          from a website form (browser). Honeypot + per-IP limit + optional origin allow-list.
 *  POST /api/public/leads/:formKey/signed   server-to-server, HMAC-SHA256 over "<timestamp>.<raw body>" with the form secret.
 * Both answer the same way whether the lead is new or already known, so the endpoint cannot be used to look up patients.
 */
const router = Router();
const SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000;

const str = (v: unknown) => (typeof v === 'string' ? v : Array.isArray(v) ? String(v[0] ?? '') : v === undefined || v === null ? '' : String(v));
const bool = (v: unknown) => v === true || ['true', 'on', 'yes', '1'].includes(str(v).toLowerCase());

/** Accept common field spellings from website builders. */
export function readLeadBody(b: Record<string, unknown>): LeadInput {
  const pick = (...keys: string[]) => { for (const k of keys) { const v = str(b[k]).trim(); if (v) return v; } return null; };
  return {
    firstName: pick('firstName', 'first_name', 'fname', 'first'),
    lastName: pick('lastName', 'last_name', 'lname', 'last'),
    fullName: pick('name', 'fullName', 'full_name'),
    email: pick('email', 'email_address'),
    phone: pick('phone', 'phone_number', 'tel', 'mobile'),
    message: pick('message', 'comments', 'notes', 'enquiry', 'inquiry'),
    interest: pick('interest', 'treatment', 'service'),
    leadSource: pick('leadSource', 'lead_source', 'source'),
    utm: { source: pick('utm_source'), medium: pick('utm_medium'), campaign: pick('utm_campaign'), content: pick('utm_content'), term: pick('utm_term') },
    clickIds: { fbclid: pick('fbclid'), fbc: pick('fbc', '_fbc'), fbp: pick('fbp', '_fbp'), gclid: pick('gclid') },
    adRef: { platform: pick('ad_platform'), campaignId: pick('campaign_id', 'utm_id'), adSetId: pick('adset_id'), adId: pick('ad_id') },
    consent: { marketing: bool(b.consent_marketing ?? b.marketing_consent ?? b.consent), sms: bool(b.consent_sms), email: bool(b.consent_email ?? b.consent_marketing ?? b.consent) },
  };
}

export function signLeadBody(secret: string, timestamp: string, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
}

export function verifyLeadSignature(secret: string, timestamp: string, rawBody: string, signature: string, now = Date.now()): boolean {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts * 1000) > SIGNATURE_TOLERANCE_MS) return false;
  const expected = Buffer.from(signLeadBody(secret, timestamp, rawBody));
  const given = Buffer.from(signature || '');
  return expected.length === given.length && timingSafeEqual(expected, given);
}

async function loadForm(formKey: string, withSecret = false) {
  if (!/^lf_[a-f0-9]{24}$/.test(formKey)) throw Errors.NotFound('Form not found');
  const form = await tenantContext.bypass(() => (withSecret ? LeadForm.findOne({ publicKey: formKey }).select('+secret') : LeadForm.findOne({ publicKey: formKey })).lean());
  if (!form || !form.isActive) throw Errors.NotFound('Form not found');
  const clinic = await tenantContext.bypass(() => Clinic.findOne({ _id: form.clinicId, deletedAt: null }).select('_id').lean());
  if (!clinic) throw Errors.NotFound('Form not found');
  if (!(await isFeatureEnabled('lead_forms', String(form.clinicId)))) throw Errors.NotFound('Form not found');
  return form;
}

async function accept(req: Request, res: Response, form: Awaited<ReturnType<typeof loadForm>>, channel: string) {
  const input = readLeadBody((req.body || {}) as Record<string, unknown>);
  const problem = validateLead(input);
  if (problem) throw Errors.BadRequest(problem);
  const clinicId = String(form.clinicId);
  await tenantContext.run({ clinicId, userId: 'public-form', role: 'system' }, () => intakeLead(clinicId, input, { channel, form }));
  if (form.redirectUrl && /^https?:\/\//.test(form.redirectUrl) && req.is('application/x-www-form-urlencoded')) {
    res.redirect(303, form.redirectUrl);
    return;
  }
  res.status(201).json({ success: true, data: { message: form.successMessage } });
}

router.post('/leads/:formKey', publicLeadLimiter, asyncHandler(async (req, res) => {
  const form = await loadForm(String(req.params.formKey));
  const origin = req.get('origin');
  if (form.allowedOrigins?.length && origin && !form.allowedOrigins.includes(origin.replace(/\/$/, ''))) throw Errors.Forbidden('This form does not accept submissions from this website');
  // Honeypot: bots fill every field. Pretend success, store nothing.
  if (str(req.body?._hp || req.body?.website_url).trim()) { res.status(201).json({ success: true, data: { message: form.successMessage } }); return; }
  await accept(req, res, form, 'web_form');
}));

router.post('/leads/:formKey/signed', publicLeadLimiter, asyncHandler(async (req, res) => {
  const form = await loadForm(String(req.params.formKey), true);
  const raw = (req as Request & { rawBody?: Buffer }).rawBody ? Buffer.from((req as Request & { rawBody: Buffer }).rawBody).toString('utf8') : '';
  if (!verifyLeadSignature((form as unknown as { secret: string }).secret, String(req.get('x-adgenix-timestamp') || ''), raw, String(req.get('x-adgenix-signature') || ''))) throw Errors.Unauthorized('Invalid or expired signature');
  await accept(req, res, form, 'api');
}));

/** Branding for the app on this host (white-label login page, M5.3). Public: logo, colours and product name only. */
/** GET /api/public/plans: the plans offered on the sign-up page (managed in Admin → Plans). */
router.get('/plans', asyncHandler(async (_req, res) => {
  res.json({ success: true, data: publicPlans() });
}));

router.get('/branding', asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json({ success: true, data: await brandingForHost(String(req.query.host || '')) });
}));

export default router;
