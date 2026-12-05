import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { Errors, APIError } from './errorHandler';
import { AuthUser } from '../types';
import { config } from '../config';
import { User } from '../models/User';
import { tenantContext } from '../tenancy';
import { Clinic } from '../models/tenancy/Clinic';
import { ensureDefaultLocation, locationBelongsToClinic } from '../services/locationService';
import { resolvePermissions, hasPermission, hasView } from '../utils/permissions';

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

/** Paths a super admin may not change while impersonating: billing, data export/deletion, credentials. */
export const IMPERSONATION_BLOCKED = ['/api/billing', '/api/compliance', '/api/auth', '/api/users'];

export const authenticate = (req: Request, res: Response, next: NextFunction): Promise<void> =>
  // Identity lookups must not inherit a tenant scope from an earlier authenticate in the same request.
  tenantContext.bypass(() => authenticateInner(req, res, next));

const authenticateInner = async (
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw Errors.Unauthorized('Authorization header missing or invalid');
    }

    const token = authHeader.substring(7);
    if (!token) throw Errors.Unauthorized('Token not provided');

    const payload = jwt.verify(token, config.JWT_SECRET) as {
      userId: string;
      clinicId?: string;
      role: string;
      email?: string;
      locationId?: string;
      companyId?: string;
      /** Set on super-admin impersonation tokens (M5.2). */
      impersonatorId?: string;
      purpose?: string;
    };
    if (payload.purpose && payload.purpose !== 'impersonation') throw Errors.Unauthorized('Invalid token');

    // Impersonation: the super admin must still be an active super admin, and account-level changes stay off limits.
    let impersonator: { id: string; email: string } | null = null;
    if (payload.impersonatorId) {
      const admin = await User.findById(payload.impersonatorId).select('email role isActive').lean();
      if (!admin || admin.role !== 'superadmin' || !admin.isActive) throw Errors.Unauthorized('Impersonation session is no longer valid');
      impersonator = { id: String(admin._id), email: admin.email };
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && IMPERSONATION_BLOCKED.some(p => req.originalUrl.startsWith(p))) {
        throw Errors.Forbidden('This action is not available while viewing as a clinic. Ask the clinic owner to do it.');
      }
    }

    const dbUser = await User.findById(payload.userId);
    if (!dbUser || !dbUser.isActive) throw Errors.Unauthorized('User not found or inactive');
    if (!dbUser.clinicId && dbUser.role !== 'superadmin' && dbUser.role !== 'agency_admin') throw Errors.Unauthorized('User not found or inactive');

    // Agency admins act inside one of their agency's clinics, chosen with X-Clinic-Id.
    let clinicId = dbUser.clinicId ? dbUser.clinicId.toString() : '';
    if (dbUser.role === 'agency_admin') {
      if (!dbUser.agencyId) throw Errors.Unauthorized('Agency admin has no agency');
      const requested = String(req.headers['x-clinic-id'] || '');
      const clinics = await Clinic.find({ agencyId: dbUser.agencyId, deletedAt: null }).select('_id').sort({ createdAt: 1 }).lean();
      const ids = clinics.map(c => String(c._id));
      if (requested && !ids.includes(requested)) throw Errors.Forbidden('Clinic is not part of your agency');
      clinicId = requested || (clinicId && ids.includes(clinicId) ? clinicId : ids[0] || '');
      // An agency with no clinics yet may still use /agencies/* to create its first one.
    }

    // Optional location scope; absent or "all" means every location of the clinic.
    let activeLocationId: string | undefined;
    let defaultLocationId: string | undefined;
    if (clinicId) {
      defaultLocationId = await ensureDefaultLocation(clinicId);
      const requestedLocation = String(req.headers['x-location-id'] || '');
      if (requestedLocation && requestedLocation !== 'all') {
        if (!(await locationBelongsToClinic(clinicId, requestedLocation))) throw Errors.Forbidden('Location not found in this clinic');
        activeLocationId = requestedLocation;
      }
    }

    req.user = {
      id: dbUser._id.toString(),
      clinicId,
      agencyId: dbUser.agencyId ? dbUser.agencyId.toString() : undefined,
      activeLocationId,
      email: dbUser.email,
      locationId: dbUser.locationId ?? undefined,
      companyId: dbUser.companyId,
      permissions: resolvePermissions(dbUser.role, dbUser.permissions),
      role: dbUser.role,
      ...(impersonator ? { impersonatorId: impersonator.id, impersonatorEmail: impersonator.email } : {}),
    };

    if (clinicId) {
      tenantContext.run({ clinicId, userId: dbUser._id.toString(), role: dbUser.role, locationId: activeLocationId, defaultLocationId }, next);
    } else {
      next();
    }
  } catch (error) {
    if (error instanceof APIError) {
      next(error);
    } else {
      next(Errors.Unauthorized('Invalid or expired token'));
    }
  }
};

export const optionalAuth = (
  _req: Request,
  _res: Response,
  next: NextFunction
): void => next();

/**
 * Require access to `perm`. Safe requests (GET/HEAD) need view access to `perm` or to one of `readAlso`
 * (e.g. scheduling may read treatments). Anything that changes data needs full access to `perm`
 * (or the exact action permission such as "payments.delete"); view-only grants never pass.
 */
export const requirePermission =
  (perm: string, readAlso: string[] = []) =>
  (req: Request, _res: Response, next: NextFunction): void => {
    const granted = req.user?.permissions;
    const safe = req.method === 'GET' || req.method === 'HEAD';
    if (safe) {
      if (hasView(granted, perm) || readAlso.some(p => hasView(granted, p))) return next();
    } else if (hasPermission(granted, perm)) {
      return next();
    }
    const viewOnly = !safe && hasView(granted, perm);
    next(Errors.Forbidden(viewOnly ? `You have view-only access to ${perm}` : `You don't have permission to access ${perm}`));
  };

export const requireSuperAdmin = (
  req: Request,
  _res: Response,
  next: NextFunction
): void => {
  if (!req.user || req.user.role !== 'superadmin') {
    return next(Errors.Forbidden('Access denied: Super admin only'));
  }
  next();
};

export const requireRole =
  (...roles: string[]) =>
  (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user || !roles.includes(req.user.role)) return next(Errors.Forbidden('Insufficient role'));
    next();
  };

export const requireActiveSubscription = async (
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  if (!req.user || !req.user.clinicId) {
    return next();
  }
  // Superadmin bypasses subscription check
  if (req.user.role === 'superadmin') {
    return next();
  }

  try {
    const { Clinic } = await import('../models/tenancy/Clinic');
    const clinic = await Clinic.findById(req.user.clinicId);
    if (!clinic) {
      return next(Errors.NotFound('Clinic not found'));
    }

    const { accessState } = await import('../services/billing/billingService');
    const state = accessState(clinic);
    if (!state.allowed) {
      if (state.code === 'SUBSCRIPTION_PAUSED' && clinic.subscriptionStatus === 'trialing') {
        clinic.subscriptionStatus = 'paused';
        await clinic.save();
      }
      return next(new APIError(state.message, state.status, state.code, { subscriptionStatus: clinic.subscriptionStatus }));
    }
    // During the grace period after a failed payment, tell the app to show a banner.
    if (state.warning) _res.setHeader('X-Billing-Warning', state.warning);

    next();
  } catch (err) {
    next(err);
  }
};
