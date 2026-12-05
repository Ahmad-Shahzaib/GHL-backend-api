import { searchFilter } from '../utils/listQuery';
import { enforceLimit } from '../services/billing/billingService';
import { Router, Request } from 'express';
import bcrypt from 'bcryptjs';
import { authenticate } from '../middleware/auth';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { User } from '../models/User';
import { Provider } from '../models';
import { ACTION_PERMISSIONS, CLINIC_ROLES, PERMISSIONS, ROLE_DEFAULTS, ROLE_LABELS, isPermission, resolvePermissions } from '../utils/permissions';

const router = Router();
router.use(authenticate);

const ASSIGNABLE_ROLES = CLINIC_ROLES.filter(r => r !== 'agency_admin');
const isOwner = (req: Request) => ['owner', 'agency_admin', 'superadmin'].includes(req.user!.role);
const present = (u: any) => {
  const o = u.toObject ? u.toObject() : u;
  for (const k of ['passwordHash', 'passwordSetToken', 'passwordResetToken', 'magicLinkToken', 'totpSecretEnc', 'recoveryCodes', 'totpLastStep']) delete o[k];
  o.id = String(o._id);
  o.effectivePermissions = resolvePermissions(o.role, o.permissions);
  o.customPermissions = Array.isArray(o.permissions);
  o.twoFactorEnabled = Boolean(o.totpEnabled);
  return o;
};

/** Roles + permission catalogue for the staff UI. */
router.get('/meta', asyncHandler(async (_req, res) => {
  res.json({
    success: true,
    data: {
      permissions: PERMISSIONS,
      actions: ACTION_PERMISSIONS,
      roles: ASSIGNABLE_ROLES.map(r => ({ value: r, label: ROLE_LABELS[r], permissions: ROLE_DEFAULTS[r] })),
    },
  });
}));

router.get('/', asyncHandler(async (req, res) => {
  const filter: Record<string, unknown> = { clinicId: req.user!.clinicId };
  const search = searchFilter(req.query.q, ['fullName', 'email']); if (search) Object.assign(filter, search);
  if (req.query.role) filter.role = { $in: String(req.query.role).split(',') };
  if (req.query.status === 'active') filter.isActive = true;
  if (req.query.status === 'inactive') filter.isActive = false;
  const users = await User.find(filter).select('-passwordHash').sort({ createdAt: 1 });
  res.json({ success: true, data: users.map(present), meta: { total: users.length } });
}));

router.get('/me/details', asyncHandler(async (req, res) => {
  const user = await User.findById(req.user!.id).select('-passwordHash');
  if (!user) throw Errors.NotFound('User not found');
  res.json({ success: true, data: present(user) });
}));

/** Validate role/permission input against what the acting user may grant. */
function readAccess(req: Request, body: any) {
  const out: { role?: string; permissions?: string[] | null } = {};
  if (body.role !== undefined) {
    if (!(ASSIGNABLE_ROLES as readonly string[]).includes(body.role)) throw Errors.BadRequest('Invalid role');
    if (body.role === 'owner' && !isOwner(req)) throw Errors.Forbidden('Only an owner can assign the owner role');
    out.role = body.role;
  }
  if (body.permissions !== undefined) {
    if (body.permissions === null) out.permissions = null;
    else {
      if (!Array.isArray(body.permissions) || !body.permissions.every(isPermission)) throw Errors.BadRequest('Invalid permissions');
      if (body.permissions.some((p: string) => p === 'staff' || p === 'staff:view') && !isOwner(req)) throw Errors.Forbidden('Only an owner can grant staff management');
      out.permissions = body.permissions;
    }
  }
  return out;
}

async function findTarget(req: Request) {
  const user = await User.findOne({ _id: req.params.id, clinicId: req.user!.clinicId });
  if (!user) throw Errors.NotFound('User not found');
  if (user.role === 'owner' && !isOwner(req)) throw Errors.Forbidden('Only an owner can modify an owner');
  return user;
}

async function otherActiveOwners(req: Request, excludeId: string) {
  return User.countDocuments({ clinicId: req.user!.clinicId, role: 'owner', isActive: true, _id: { $ne: excludeId } });
}

router.post('/', enforceLimit('users'), asyncHandler(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const fullName = String(req.body.fullName || [req.body.firstName, req.body.lastName].filter(Boolean).join(' ')).trim();
  const password = req.body.password;
  if (!email || !fullName || !password) throw Errors.BadRequest('email, fullName and password are required');
  if (String(password).length < 8) throw Errors.BadRequest('Password must be at least 8 characters');
  const access = readAccess(req, { role: req.body.role || 'staff', permissions: req.body.permissions });
  if (await User.exists({ clinicId: req.user!.clinicId, email })) throw Errors.BadRequest('A user with this email already exists');

  const me = await User.findById(req.user!.id).lean();
  const user = await User.create({
    clinicId: req.user!.clinicId,
    email, fullName,
    phone: req.body.phone || '',
    companyName: me?.companyName || '',
    desiredLocationName: me?.desiredLocationName || '',
    passwordHash: await bcrypt.hash(String(password), 12),
    role: access.role as any,
    ...(access.permissions ? { permissions: access.permissions } : {}),
    status: 'active',
    isActive: true,
  });

  if (access.role === 'provider') {
    await Provider.findOneAndUpdate(
      { clinicId: req.user!.clinicId, displayName: fullName },
      { $setOnInsert: { clinicId: req.user!.clinicId, displayName: fullName, email, status: 'active', userId: user._id } },
      { upsert: true }
    );
  }
  res.status(201).json({ success: true, data: present(user) });
}));

router.put('/:id', asyncHandler(async (req, res) => {
  const user = await findTarget(req);
  const access = readAccess(req, req.body);
  const isSelf = String(user._id) === req.user!.id;

  if (isSelf && access.role && access.role !== user.role) throw Errors.BadRequest('You cannot change your own role');
  if (user.role === 'owner' && access.role && access.role !== 'owner' && (await otherActiveOwners(req, String(user._id))) === 0) {
    throw Errors.BadRequest('The clinic must keep at least one owner');
  }

  if (typeof req.body.fullName === 'string' && req.body.fullName.trim()) user.fullName = req.body.fullName.trim();
  if (typeof req.body.phone === 'string') user.phone = req.body.phone;
  if (access.role) user.role = access.role as any;
  if (access.permissions === null) user.set('permissions', undefined);
  else if (access.permissions) user.permissions = access.permissions;
  if (req.body.password) {
    if (String(req.body.password).length < 8) throw Errors.BadRequest('Password must be at least 8 characters');
    user.passwordHash = await bcrypt.hash(String(req.body.password), 12);
  }
  if (typeof req.body.isActive === 'boolean') {
    if (isSelf && !req.body.isActive) throw Errors.BadRequest('You cannot deactivate your own account');
    if (!req.body.isActive && user.role === 'owner' && (await otherActiveOwners(req, String(user._id))) === 0) throw Errors.BadRequest('The clinic must keep at least one owner');
    user.isActive = req.body.isActive;
  }
  await user.save();
  res.json({ success: true, data: present(user) });
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const user = await findTarget(req);
  if (String(user._id) === req.user!.id) throw Errors.BadRequest('You cannot deactivate your own account');
  if (user.role === 'owner' && (await otherActiveOwners(req, String(user._id))) === 0) throw Errors.BadRequest('The clinic must keep at least one owner');
  user.isActive = false;
  await user.save();
  res.json({ success: true, data: present(user) });
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const user = await User.findOne({ _id: req.params.id, clinicId: req.user!.clinicId }).select('-passwordHash');
  if (!user) throw Errors.NotFound('User not found');
  res.json({ success: true, data: present(user) });
}));

export default router;
