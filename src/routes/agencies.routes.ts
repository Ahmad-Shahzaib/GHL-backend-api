import { clearBrandingCache } from '../services/platform/branding';
import { Router, Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { Agency, Clinic, Location } from '../models/tenancy';
import { User } from '../models/User';
import { ensureDefaultLocation } from '../services/locationService';
import { auditLog } from '../services/auditService';

const router = Router();

const requireAgency = (req: Request, _res: Response, next: NextFunction) => {
  if (req.user?.role === 'agency_admin' && req.user.agencyId) return next();
  next(Errors.Forbidden('Agency admin access required'));
};
const requireSuper = (req: Request, _res: Response, next: NextFunction) =>
  req.user?.role === 'superadmin' ? next() : next(Errors.Forbidden('Super admin access required'));

const slugify = (name: string) => `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'clinic'}-${crypto.randomBytes(3).toString('hex')}`;

/** Super admin: create an agency together with its first agency admin. */
router.post('/', requireSuper, asyncHandler(async (req, res) => {
  const name = String(req.body.name || '').trim();
  const adminEmail = String(req.body.adminEmail || '').trim().toLowerCase();
  const adminName = String(req.body.adminName || '').trim();
  const password = String(req.body.password || '');
  if (!name || !adminEmail || !adminName) throw Errors.BadRequest('name, adminEmail and adminName are required');
  if (password.length < 8) throw Errors.BadRequest('Password must be at least 8 characters');
  if (await User.exists({ email: adminEmail, role: 'agency_admin' })) throw Errors.BadRequest('An agency admin with this email already exists');

  const agency = await Agency.create({ name, slug: slugify(name) });
  const admin = await User.create({
    email: adminEmail, fullName: adminName, companyName: name, desiredLocationName: name, role: 'agency_admin', agencyId: agency._id,
    clinicId: null, passwordHash: await bcrypt.hash(password, 12), status: 'active', isActive: true, plan: 'agency',
  });
  agency.ownerUserId = admin._id as any;
  await agency.save();
  res.status(201).json({ success: true, data: { id: String(agency._id), name: agency.name, adminId: String(admin._id) } });
}));

router.get('/me', requireAgency, asyncHandler(async (req: Request, res: Response) => {
  const agency = await Agency.findById(req.user!.agencyId).lean();
  if (!agency) throw Errors.NotFound('Agency not found');
  const clinics = await Clinic.find({ agencyId: agency._id, deletedAt: null }).sort({ createdAt: 1 }).lean();
  const counts = await Location.aggregate([
    { $match: { clinicId: { $in: clinics.map(c => c._id) }, deletedAt: null } },
    { $group: { _id: '$clinicId', n: { $sum: 1 } } },
  ]);
  const byClinic = new Map(counts.map(c => [String(c._id), c.n]));
  res.json({
    success: true,
    data: {
      agency: { id: String(agency._id), name: agency.name, branding: agency.branding, plan: agency.plan, status: agency.status },
      activeClinicId: req.user!.clinicId,
      clinics: clinics.map(c => ({ id: String(c._id), name: c.name, timezone: c.timezone, currency: c.currency, plan: c.plan, subscriptionStatus: c.subscriptionStatus, locations: byClinic.get(String(c._id)) || 0 })),
    },
  });
}));

router.put('/me', requireAgency, asyncHandler(async (req: Request, res: Response) => {
  const agency = await Agency.findById(req.user!.agencyId);
  if (!agency) throw Errors.NotFound('Agency not found');
  const before = agency.toObject();
  if (typeof req.body.name === 'string' && req.body.name.trim()) agency.name = req.body.name.trim();
  const b = req.body.branding || {};
  for (const key of ['logo', 'primaryColor', 'secondaryColor', 'customDomain', 'productName'] as const) {
    if (b[key] === undefined) continue;
    if ((key === 'primaryColor' || key === 'secondaryColor') && !/^#[0-9a-fA-F]{6}$/.test(String(b[key]))) throw Errors.BadRequest(`${key} must be a hex color like #c9a96e`);
    if (key === 'customDomain' && b[key] && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(String(b[key]).trim())) throw Errors.BadRequest('Enter a domain like app.youragency.com (no https://)');
    if (key === 'logo' && b[key] && !/^(data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);base64,|https:\/\/)/i.test(String(b[key]))) throw Errors.BadRequest('Logo must be an image upload or an https:// link');
    if (key === 'logo' && b[key] && String(b[key]).length > 2_800_000) throw Errors.BadRequest('Logo must not exceed 2MB');
    if (key === 'productName' && b[key] && String(b[key]).trim().length > 60) throw Errors.BadRequest('Product name must be at most 60 characters');
    if (key === 'customDomain') {
      const next = b[key] ? String(b[key]).trim().toLowerCase() : null;
      // A new domain must be approved again by the platform before it is trusted.
      if (next !== (agency.branding?.customDomain || null)) agency.set('branding.customDomainVerified', false);
      agency.set('branding.customDomain', next);
      continue;
    }
    (agency.branding as any)[key] = typeof b[key] === 'string' ? b[key].trim() || null : b[key] || null;
  }
  try { await agency.save(); } catch (e) { if ((e as { code?: number }).code === 11000) throw Errors.BadRequest('That domain is already used by another agency'); throw e; }
  clearBrandingCache();
  await auditLog(req, 'agency.update', 'Agency', agency._id, before, agency.toObject());
  res.json({ success: true, data: { id: String(agency._id), name: agency.name, branding: agency.branding } });
}));

/** Agency admin: add a new clinic (with its default location) under the agency. */
router.post('/me/clinics', requireAgency, asyncHandler(async (req: Request, res: Response) => {
  const name = String(req.body.name || '').trim();
  if (!name) throw Errors.BadRequest('Clinic name is required');
  const currency = String(req.body.currency || 'USD').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw Errors.BadRequest('Currency must be a 3-letter code');
  const agency = await Agency.findById(req.user!.agencyId).lean();
  if (!agency) throw Errors.NotFound('Agency not found');
  const clinic = await Clinic.create({
    agencyId: agency._id, name, slug: slugify(name), timezone: String(req.body.timezone || 'UTC'), currency,
    plan: 'agency', subscriptionStatus: 'active',
    primaryColor: agency.branding?.primaryColor, secondaryColor: agency.branding?.secondaryColor, logo: agency.branding?.logo ?? null,
  });
  await ensureDefaultLocation(String(clinic._id));
  await auditLog(req, 'clinic.create', 'Clinic', clinic._id, null, clinic.toObject());
  res.status(201).json({ success: true, data: { id: String(clinic._id), name: clinic.name } });
}));

export default router;
