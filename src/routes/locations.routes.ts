import { enforceLimit, syncLocationBilling } from '../services/billing/billingService';
import { Router, Request } from 'express';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { requirePermission } from '../middleware/auth';
import { Location } from '../models/tenancy';
import { defaultHours } from '../models/tenancy/Location';
import { ensureDefaultLocation, invalidateLocationCache } from '../services/locationService';
import { PERMISSIONS } from '../utils/permissions';
import { auditLog } from '../services/auditService';

const router = Router();
// Anyone signed in may read locations (needed by the switcher); managing them needs 'settings'.
const manage = requirePermission('settings', [...PERMISSIONS]);

const FIELDS = ['name', 'address', 'city', 'state', 'postalCode', 'country', 'phone', 'timezone', 'currency', 'hours', 'status'] as const;
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

function pick(body: any) {
  const out: Record<string, unknown> = {};
  for (const f of FIELDS) if (body[f] !== undefined) out[f] = body[f];
  if (out.name !== undefined) {
    out.name = String(out.name).trim();
    if (!out.name) throw Errors.BadRequest('Location name is required');
  }
  if (out.currency !== undefined && !/^[A-Za-z]{3}$/.test(String(out.currency))) throw Errors.BadRequest('Currency must be a 3-letter code');
  if (out.status !== undefined && !['active', 'inactive'].includes(String(out.status))) throw Errors.BadRequest('Invalid status');
  if (out.hours !== undefined) {
    for (const [day, v] of Object.entries(out.hours as Record<string, any>)) {
      if (!DAYS.includes(day)) throw Errors.BadRequest(`Invalid day: ${day}`);
      if (!v || typeof v.closed !== 'boolean' || !/^\d{2}:\d{2}$/.test(v.open) || !/^\d{2}:\d{2}$/.test(v.close)) throw Errors.BadRequest(`Invalid hours for ${day}`);
      if (!v.closed && v.open >= v.close) throw Errors.BadRequest(`Opening time must be before closing time (${day})`);
    }
  }
  return out;
}

router.get('/', asyncHandler(async (req: Request, res) => {
  await ensureDefaultLocation(req.user!.clinicId);
  const data = await Location.find({ clinicId: req.user!.clinicId, deletedAt: null }).sort({ isDefault: -1, name: 1 }).lean();
  res.json({ success: true, data: data.map(l => ({ ...l, id: String(l._id) })) });
}));

router.post('/', manage, enforceLimit('locations'), asyncHandler(async (req: Request, res) => {
  const fields = pick(req.body);
  if (!fields.name) throw Errors.BadRequest('Location name is required');
  const clinicId = req.user!.clinicId;
  await ensureDefaultLocation(clinicId);
  if (await Location.exists({ clinicId, deletedAt: null, name: fields.name })) throw Errors.BadRequest('A location with this name already exists');
  const created = await Location.create({ hours: defaultHours(), ...fields, clinicId });
  invalidateLocationCache(clinicId);
  await auditLog(req, 'location.create', 'Location', created._id, null, created.toObject());
  void syncLocationBilling(req.user!.clinicId);
  res.status(201).json({ success: true, data: { ...created.toObject(), id: String(created._id) } });
}));

router.put('/:id', manage, asyncHandler(async (req: Request, res) => {
  const loc = await Location.findOne({ _id: req.params.id, clinicId: req.user!.clinicId, deletedAt: null });
  if (!loc) throw Errors.NotFound('Location not found');
  const before = loc.toObject();
  const fields = pick(req.body);
  if (fields.status === 'inactive' && loc.isDefault) throw Errors.BadRequest('The default location cannot be deactivated');
  if (fields.name && fields.name !== loc.name && await Location.exists({ clinicId: loc.clinicId, deletedAt: null, name: fields.name, _id: { $ne: loc._id } })) {
    throw Errors.BadRequest('A location with this name already exists');
  }
  loc.set(fields);
  if (req.body.isDefault === true && !loc.isDefault) {
    await Location.updateMany({ clinicId: loc.clinicId, isDefault: true }, { $set: { isDefault: false } });
    loc.isDefault = true;
    loc.status = 'active';
  }
  await loc.save();
  invalidateLocationCache(req.user!.clinicId);
  await auditLog(req, 'location.update', 'Location', loc._id, before, loc.toObject());
  res.json({ success: true, data: { ...loc.toObject(), id: String(loc._id) } });
}));

router.delete('/:id', manage, asyncHandler(async (req: Request, res) => {
  const loc = await Location.findOne({ _id: req.params.id, clinicId: req.user!.clinicId, deletedAt: null });
  if (!loc) throw Errors.NotFound('Location not found');
  if (loc.isDefault) throw Errors.BadRequest('The default location cannot be deleted. Make another location the default first.');
  const before = loc.toObject();
  loc.deletedAt = new Date();
  loc.status = 'inactive';
  await loc.save();
  invalidateLocationCache(req.user!.clinicId);
  await auditLog(req, 'location.delete', 'Location', loc._id, before, null);
  void syncLocationBilling(req.user!.clinicId);
  res.json({ success: true, data: { id: String(loc._id) } });
}));

export default router;
