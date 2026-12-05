import { Types } from 'mongoose';
import { Agency, Clinic } from '../../models';
import { tenantContext } from '../../tenancy';
import { isFeatureEnabled } from './featureFlags';

/**
 * White-label branding (M5.3). An agency sets logo, colours, a product name and a custom domain; its clinics, and
 * anyone opening the app on that (approved) domain, see that brand instead of Adgenix.
 */
export interface Branding { productName: string; logo: string | null; primaryColor: string; secondaryColor: string; agencyName: string | null; whiteLabel: boolean }
export const DEFAULT_BRANDING: Branding = { productName: 'Adgenix Clinic Engine', logo: null, primaryColor: '#c9a96e', secondaryColor: '#0a0a0f', agencyName: null, whiteLabel: false };

type AgencyLean = { _id: unknown; name: string; branding?: { logo?: string | null; primaryColor?: string; secondaryColor?: string; productName?: string | null; customDomain?: string | null; customDomainVerified?: boolean } };
export function brandingFrom(agency: AgencyLean | null | undefined): Branding {
  if (!agency) return DEFAULT_BRANDING;
  const b = agency.branding || {};
  return { productName: b.productName || agency.name || DEFAULT_BRANDING.productName, logo: b.logo || null, primaryColor: b.primaryColor || DEFAULT_BRANDING.primaryColor, secondaryColor: b.secondaryColor || DEFAULT_BRANDING.secondaryColor, agencyName: agency.name, whiteLabel: true };
}

/** "app.agency.com:443" / "https://App.Agency.com/" → "app.agency.com". */
export function normaliseHost(value: string | null | undefined): string | null {
  const raw = String(value || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(raw) ? raw : null;
}

let domains: { at: number; map: Map<string, AgencyLean> } | null = null;
const TTL = 5 * 60_000;
export function clearBrandingCache(): void { domains = null; }

async function verifiedDomains(): Promise<Map<string, AgencyLean>> {
  if (domains && Date.now() - domains.at < TTL) return domains.map;
  const rows = await tenantContext.bypass(() => Agency.find({ 'branding.customDomainVerified': true, 'branding.customDomain': { $ne: null }, status: 'active' }).select('name branding').lean());
  domains = { at: Date.now(), map: new Map(rows.map(a => [String(a.branding?.customDomain), a as unknown as AgencyLean])) };
  return domains.map;
}

/** Branding for a request host (login page before sign-in). Unknown or unapproved hosts get the default. */
export async function brandingForHost(host: string | null | undefined): Promise<Branding> {
  const h = normaliseHost(host);
  if (!h) return DEFAULT_BRANDING;
  const agency = (await verifiedDomains()).get(h);
  if (!agency || !(await isFeatureEnabled('white_label', null))) return DEFAULT_BRANDING;
  return brandingFrom(agency);
}

/** Branding for a signed-in clinic: its agency's, when white-label is on for that clinic. */
export async function brandingForClinic(clinicId: string | null | undefined): Promise<Branding> {
  if (!clinicId || !Types.ObjectId.isValid(clinicId)) return DEFAULT_BRANDING;
  const clinic = await tenantContext.bypass(() => Clinic.findById(clinicId).select('agencyId').lean());
  if (!clinic?.agencyId || !(await isFeatureEnabled('white_label', clinicId))) return DEFAULT_BRANDING;
  const agency = await tenantContext.bypass(() => Agency.findById(clinic.agencyId).select('name branding').lean());
  return brandingFrom(agency as unknown as AgencyLean);
}

/** CORS: an approved agency domain may call the API from the browser. */
export async function isAllowedCustomOrigin(origin: string): Promise<boolean> {
  if (!/^https:\/\//i.test(origin)) return false;
  const h = normaliseHost(origin);
  return Boolean(h && (await verifiedDomains()).has(h));
}
