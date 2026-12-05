import { PERMISSIONS } from '../utils/permissions';
import { Router, Request, Response } from 'express';
import { authenticate, requirePermission } from '../middleware/auth';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { Clinic } from '../models/tenancy/Clinic';

const router = Router();
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_LOGO_BYTES = 2 * 1024 * 1024;

// Any signed-in clinic user may read (branding); changing settings needs the 'settings' permission.
router.use(authenticate, requirePermission('settings', [...PERMISSIONS]));

const responseData = (clinic: any) => ({
  clinicName: clinic.name,
  clinicEmail: clinic.email || '',
  clinicPhone: clinic.phone || '',
  clinicAddress: clinic.address || '',
  clinicCity: clinic.city || '',
  clinicState: clinic.state || '',
  clinicZip: clinic.postalCode || '',
  clinicWebsite: clinic.website || '',
  logo: clinic.logo || '',
  primaryColor: clinic.primaryColor || '#c9a96e',
  secondaryColor: clinic.secondaryColor || '#0a0a0f',
  lapsedAfterDays: clinic.lapsedAfterDays || 180,
  capiEnabled: Boolean(clinic.marketing?.capiEnabled),
});

router.get('/', asyncHandler(async (req: Request, res: Response) => {
  const clinic = await Clinic.findById(req.user!.clinicId).lean();
  if (!clinic) throw Errors.NotFound('Clinic not found');
  res.json({ success: true, data: responseData(clinic) });
}));

router.put('/', asyncHandler(async (req: Request, res: Response) => {
  const body = req.body || {};
  const clinicName = String(body.clinicName || '').trim();
  const clinicEmail = String(body.clinicEmail || '').trim().toLowerCase();
  const clinicWebsite = String(body.clinicWebsite || '').trim();
  const primaryColor = String(body.primaryColor || '#c9a96e').trim();
  const secondaryColor = String(body.secondaryColor || '#0a0a0f').trim();
  const logo = String(body.logo || '');
  let lapsedAfterDays: number | undefined;
  if (body.lapsedAfterDays !== undefined && body.lapsedAfterDays !== '') {
    lapsedAfterDays = Number(body.lapsedAfterDays);
    if (!Number.isInteger(lapsedAfterDays) || lapsedAfterDays < 30 || lapsedAfterDays > 1095) throw Errors.BadRequest('Lapsed-after days must be a whole number between 30 and 1095');
  }

  if (!clinicName || clinicName.length > 160) throw Errors.BadRequest('Clinic name is required and must be at most 160 characters');
  if (clinicEmail && !EMAIL.test(clinicEmail)) throw Errors.BadRequest('Clinic email must be valid');
  if (clinicWebsite) {
    try { const url = new URL(clinicWebsite); if (!['http:', 'https:'].includes(url.protocol)) throw new Error(); }
    catch { throw Errors.BadRequest('Clinic website must be a valid HTTP(S) URL'); }
  }
  if (!HEX_COLOR.test(primaryColor) || !HEX_COLOR.test(secondaryColor)) throw Errors.BadRequest('Brand colors must be six-digit hex colors');
  if (logo) {
    const match = logo.match(/^data:image\/(png|jpeg|jpg|gif|webp);base64,([a-z0-9+/=]+)$/i);
    if (!match) throw Errors.BadRequest('Logo must be a PNG, JPEG, GIF, or WebP image');
    if (Buffer.byteLength(match[2], 'base64') > MAX_LOGO_BYTES) throw Errors.BadRequest('Logo must not exceed 2MB');
  }

  const clinic = await Clinic.findByIdAndUpdate(
    req.user!.clinicId,
    { $set: {
      name: clinicName,
      email: clinicEmail || null,
      phone: String(body.clinicPhone || '').trim().slice(0, 50) || null,
      website: clinicWebsite || null,
      address: String(body.clinicAddress || '').trim().slice(0, 300) || null,
      city: String(body.clinicCity || '').trim().slice(0, 100) || null,
      state: String(body.clinicState || '').trim().slice(0, 100) || null,
      postalCode: String(body.clinicZip || '').trim().slice(0, 30) || null,
      logo: logo || null,
      primaryColor,
      secondaryColor,
      ...(lapsedAfterDays !== undefined ? { lapsedAfterDays } : {}),
    } },
    { new: true, runValidators: true },
  ).lean();
  if (!clinic) throw Errors.NotFound('Clinic not found');
  res.json({ success: true, data: responseData(clinic) });
}));

/** Sending conversions to Meta is opt-in (M4.1): only hashed contact details, only for patients who gave marketing consent. */
router.put('/marketing', requirePermission('settings'), asyncHandler(async (req: Request, res: Response) => {
  if (typeof req.body?.capiEnabled !== 'boolean') throw Errors.BadRequest('capiEnabled must be true or false');
  const clinic = await Clinic.findByIdAndUpdate(req.user!.clinicId, { $set: { 'marketing.capiEnabled': req.body.capiEnabled } }, { returnDocument: 'after' }).lean();
  if (!clinic) throw Errors.NotFound('Clinic not found');
  res.json({ success: true, data: responseData(clinic) });
}));

export default router;
