import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { Errors, APIError } from './errorHandler';
import { AuthUser } from '../types';
import { config } from '../config';
import { User } from '../models/User';
import { tenantContext } from '../tenancy';

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export const authenticate = async (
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
      role: 'owner' | 'staff' | 'superadmin';
      email?: string;
      locationId?: string;
      companyId?: string;
    };

    const dbUser = await User.findById(payload.userId);
    if (!dbUser || !dbUser.isActive || (!dbUser.clinicId && dbUser.role !== 'superadmin')) {
      throw Errors.Unauthorized('User not found or inactive');
    }

    req.user = {
      id: dbUser._id.toString(),
      clinicId: dbUser.clinicId ? dbUser.clinicId.toString() : '',
      email: dbUser.email,
      locationId: dbUser.locationId ?? undefined,
      companyId: dbUser.companyId,
      permissions: ['*'],
      role: dbUser.role,
    };

    if (dbUser.clinicId) {
      tenantContext.run({ clinicId: dbUser.clinicId.toString(), userId: dbUser._id.toString(), role: dbUser.role }, next);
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

export const requirePermission =
  (..._perms: string[]) =>
  (_req: Request, _res: Response, next: NextFunction): void =>
    next();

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
  (...roles: Array<'owner' | 'staff' | 'superadmin'>) =>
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

    const now = new Date();
    // Check if 7-day trial has expired without payment
    if (
      clinic.subscriptionStatus === 'trialing' &&
      clinic.trialEndsAt &&
      now > new Date(clinic.trialEndsAt)
    ) {
      clinic.subscriptionStatus = 'paused';
      await clinic.save();
      return next(
        new APIError(
          'Your 7-day free trial has expired. Please update your payment method to restore access.',
          402,
          'SUBSCRIPTION_PAUSED',
          { subscriptionStatus: 'paused' }
        )
      );
    }

    if (
      clinic.subscriptionStatus === 'paused' ||
      clinic.subscriptionStatus === 'past_due' ||
      clinic.subscriptionStatus === 'unpaid'
    ) {
      return next(
        new APIError(
          'Account paused due to payment issue. Please update your card to continue.',
          402,
          'SUBSCRIPTION_PAUSED',
          { subscriptionStatus: clinic.subscriptionStatus }
        )
      );
    }

    if (clinic.subscriptionStatus === 'canceled') {
      return next(  
        new APIError(
          'Subscription has been canceled. Please reactivate your plan to access the dashboard.',
          403,
          'SUBSCRIPTION_CANCELED',
          { subscriptionStatus: 'canceled' }
        )
      );
    }

    next();
  } catch (err) {
    next(err);
  }
};
