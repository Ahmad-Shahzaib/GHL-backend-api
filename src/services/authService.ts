import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { AuthUser, JWTPayload } from '../types';
import { paymentService } from './paymentService';
import { logger } from '../utils/logger';
import { User, IUser } from '../models/User';
import { emailService } from './emailService';
import { Errors } from '../middleware/errorHandler'; // ← single import (duplicate removed)
import { Clinic } from '../models/tenancy';
import { Subscription } from '../models/finance';
import { assertChoosablePlan, checkoutPricing } from './billing/planService';
import { planFor } from './billing/plans';

export class AuthService {
  generateToken(user: AuthUser): string {
    const payload: Omit<JWTPayload, 'iat' | 'exp'> = {
      userId: user.id,
      clinicId: user.clinicId,
      role: user.role,
      email: user.email,
      locationId: user.locationId,
      companyId: user.companyId,
    };
    return jwt.sign(payload, config.JWT_SECRET, {
      expiresIn: config.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
    });
  }

  verifyToken(token: string): JWTPayload {
    try {
      return jwt.verify(token, config.JWT_SECRET) as JWTPayload;
    } catch (error: any) {
      logger.error('JWT verification failed:', error?.message || 'Unknown error');
      throw new Error('Invalid or expired token');
    }
  }

  async createPendingUser(data: {
    email: string;
    fullName: string;
    companyName: string;
    phone: string;
    desiredLocationName: string;
    plan: string;
    address?: string;
    city?: string;
    state?: string;
    postalCode?: string;
    country?: string;
  }): Promise<IUser> {
    // The plan must exist, be active and be offered for sign-up; its trial length is set in Admin → Plans.
    const chosen = assertChoosablePlan(String(data.plan || '').trim().toLowerCase());
    data.plan = chosen.key;
    const trialEndsAt = new Date(Date.now() + chosen.trialDays * 24 * 60 * 60 * 1000);
    const existing = await User.findOne({ email: data.email });
    if (existing) {
      if (existing.status === 'pending') {
        // Allow user to continue registration if still pending payment
        existing.fullName = data.fullName;
        existing.companyName = data.companyName;
        existing.phone = data.phone;
        existing.desiredLocationName = data.desiredLocationName;
        existing.plan = data.plan;

        if (!existing.clinicId) {
          const clinic = await Clinic.create({
            name: data.companyName,
            slug: `${data.companyName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')}-${crypto.randomBytes(4).toString('hex')}`,
            timezone: 'UTC',
            currency: 'USD',
            plan: data.plan,
            subscriptionStatus: 'trialing',
            trialEndsAt,
          });
          existing.clinicId = clinic._id;
        }
        await existing.save();
        return existing;
      }
      throw Errors.Conflict('An account with this email already exists. Please log in instead or use another email.');
    }

    const passwordSetToken = crypto.randomBytes(32).toString('hex');
    const expiry = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const clinic = await Clinic.create({
      name: data.companyName,
      slug: `${data.companyName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')}-${crypto.randomBytes(4).toString('hex')}`,
      timezone: 'UTC',
      currency: 'USD',
      plan: data.plan,
      subscriptionStatus: 'trialing',
      trialEndsAt,
    });

    const user = await User.create({
      clinicId: clinic._id,
      email: data.email,
      fullName: data.fullName,
      companyName: data.companyName,
      phone: data.phone,
      desiredLocationName: data.desiredLocationName,
      address: data.address || undefined,
      city: data.city || undefined,
      state: data.state || undefined,
      postalCode: data.postalCode || undefined,
      country: data.country || undefined,
      plan: data.plan,
      status: 'pending',
      isActive: false,
      locationId: null,
      stripeCustomerId: undefined,
      stripeSubscriptionId: undefined,
      passwordSetToken,
      passwordSetTokenExpiry: expiry,
      passwordHash: null,
      role: 'owner',
    });

    try {
      await emailService.sendWelcome(user.email, passwordSetToken);
    } catch (error: any) {
      logger.error('Failed to send welcome email for pending user', {
        email: user.email,
        error: error?.message || error,
      });
    }

    return user;
  }

  async createCheckoutSession(userId: string): Promise<{ url: string; sessionId: string }> {
    const user = await User.findById(userId);
    if (!user) throw Errors.NotFound('User not found');
    if (user.status !== 'pending') throw Errors.BadRequest('User is not pending payment');

    // If Stripe API key is not yet configured or placeholder in .env, fallback gracefully
    if (!paymentService.isConfigured()) {
      logger.warn(`Stripe API key is not configured; using fallback payment link for pending user ${user.email}`);
      const fallbackUrl = 'https://buy.stripe.com/eVq6oIcltavy4ic87Scs80j';
      return {
        url: `${fallbackUrl}?prefilled_email=${encodeURIComponent(user.email)}`,
        sessionId: `fallback_${user._id}`,
      };
    }

    const customer = user.stripeCustomerId
      ? await paymentService.retrieveCustomer(user.stripeCustomerId)
      : await paymentService.createCustomer({
          email: user.email,
          name: user.fullName,
          phone: user.phone,
          metadata: {
            userId: user._id.toString(),
            clinicId: user.clinicId ? user.clinicId.toString() : '',
          },
        });

    if (customer?.id) {
      user.stripeCustomerId = customer.id;
      await user.save();

      if (user.clinicId) {
        await Clinic.findByIdAndUpdate(user.clinicId, { stripeCustomerId: customer.id });
      }
    }

    const pricing = await checkoutPricing(user.plan || 'basic');
    const session = await paymentService.createCheckoutSession({
      customerId: customer.id,
      userId: user._id.toString(),
      clinicId: user.clinicId ? user.clinicId.toString() : undefined,
      plan: pricing.plan.key,
      priceId: pricing.priceId,
      trialDays: pricing.trialDays,
    });

    return { url: session.url || '', sessionId: session.id };
  }

  async confirmPayment(sessionId: string): Promise<IUser> {
    const session = await paymentService.retrieveSession(sessionId);
    const isCompleted =
      session.status === 'complete' ||
      session.payment_status === 'paid' ||
      session.payment_status === 'no_payment_required';

    if (!isCompleted) {
      throw new Error('Payment or checkout setup is not complete');
    }

    const userId = session.metadata?.userId || session.client_reference_id;
    if (!userId || typeof userId !== 'string') {
      throw new Error('Session metadata missing userId');
    }

    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    const customerId = session.customer
      ? typeof session.customer === 'string'
        ? session.customer
        : session.customer.id
      : user.stripeCustomerId;

    const subscriptionId = session.subscription
      ? typeof session.subscription === 'string'
        ? session.subscription
        : session.subscription?.id || null
      : user.stripeSubscriptionId;

    if (customerId) user.stripeCustomerId = customerId;
    if (subscriptionId) user.stripeSubscriptionId = subscriptionId;

    user.status = 'active';
    user.isActive = true;
    await user.save();

    if (user.clinicId) {
      const trialDays = planFor(user.plan || 'basic').trialDays;
      const trialEnds = new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000);
      await Clinic.findByIdAndUpdate(user.clinicId, {
        stripeCustomerId: customerId,
        stripeSubscriptionId: subscriptionId,
        subscriptionStatus: trialDays > 0 ? 'trialing' : 'active',
        trialEndsAt: trialEnds,
      });

      if (customerId && subscriptionId) {
        await Subscription.findOneAndUpdate(
          { clinicId: user.clinicId },
          {
            clinicId: user.clinicId,
            stripeCustomerId: customerId,
            stripeSubscriptionId: subscriptionId,
            plan: user.plan || 'basic',
            status: trialDays > 0 ? 'trialing' : 'active',
            trialStartsAt: new Date(),
            trialEndsAt: trialEnds,
            currentPeriodStartsAt: new Date(),
            currentPeriodEndsAt: trialEnds,
          },
          { upsert: true, new: true }
        );
      }
    }

    return user;
  }

  async login(email: string, password: string): Promise<{ token: string; user: IUser; twoFactorRequired?: boolean }> {
    const normalizedEmail = String(email).trim().toLowerCase();
    const user = await User.findOne({ email: normalizedEmail, isActive: true });
    if (!user || !user.passwordHash) {
      throw Errors.Unauthorized('Invalid credentials');
    }

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      throw Errors.Unauthorized('Invalid credentials');
    }

    // With 2FA on, the password alone does not open a session: the caller must complete a TOTP challenge.
    if (user.totpEnabled) return { token: '', user, twoFactorRequired: true };

    return { token: await this.startSession(user), user };
  }

  /** Mark the user as logged in and issue their session token. */
  async startSession(user: IUser): Promise<string> {
    user.lastLogin = new Date();
    await user.save();
    return this.generateToken({
      id: user._id.toString(),
      clinicId: user.clinicId ? user.clinicId.toString() : '',
      email: user.email,
      locationId: user.locationId ?? undefined,
      companyId: user.companyId,
      permissions: [],
      role: user.role,
    });
  }

  // FIX #3 — return user object so frontend can store locationId in localStorage
  async setPassword(token: string, password: string): Promise<{ token: string; user: { id: string; email: string; locationId: string | null; plan: string } }> {
    const user = await User.findOne({
      passwordSetToken: token,
      passwordSetTokenExpiry: { $gt: new Date() },
    });
    if (!user) throw new Error('Token invalid or expired');

    user.passwordHash = await bcrypt.hash(password, 12);
    user.passwordSetToken = null;
    user.passwordSetTokenExpiry = null;
    await user.save();

    const jwtToken = this.generateToken({
      id: user._id.toString(),
      clinicId: user.clinicId ? user.clinicId.toString() : '',
      email: user.email,
      locationId: user.locationId ?? undefined,
      companyId: user.companyId,
      permissions: [],
      role: user.role,
    });

    return {
      token: jwtToken,
      user: {
        id: user._id.toString(),
        email: user.email,
        locationId: user.locationId,
        plan: user.plan,
      },
    };
  }

  async forgotPassword(email: string): Promise<void> {
    const user = await User.findOne({ email: String(email).trim().toLowerCase(), isActive: true });
    if (!user) return;

    // Only a hash is stored; the raw token travels by email only.
    const token = crypto.randomBytes(32).toString('hex');
    user.passwordResetToken = crypto.createHash('sha256').update(token).digest('hex');
    user.passwordResetTokenExpiry = new Date(Date.now() + 60 * 60 * 1000);
    await user.save();

    try {
      await emailService.sendPasswordReset(user.email, token);
    } catch (error) {
      // Never reveal delivery problems to the caller (that would leak which emails exist).
      logger.error('Password reset email failed', { error: error instanceof Error ? error.message : String(error) });
      if (config.NODE_ENV !== 'production') logger.info(`[dev] password reset link: ${config.FRONTEND_URL}/reset-password?token=${token}`);
    }
  }

  async resetPassword(token: string, password: string): Promise<void> {
    if (String(password).length < 8) throw Errors.BadRequest('Password must be at least 8 characters');
    const user = await User.findOne({
      passwordResetToken: crypto.createHash('sha256').update(String(token)).digest('hex'),
      passwordResetTokenExpiry: { $gt: new Date() },
    });
    if (!user) throw Errors.BadRequest('This reset link is invalid or has expired');

    user.passwordHash = await bcrypt.hash(password, 12);
    user.passwordResetToken = null;
    user.passwordResetTokenExpiry = null;
    await user.save();
  }

  async logout(_userId: string): Promise<void> {
    // JWTs are stateless. The client removes its token on logout.
  }

  hasPermission(userPermissions: string[], requiredPermission: string): boolean {
    return userPermissions.some(permission => {
      if (permission === requiredPermission) return true;
      if (permission === '*') return true;
      const wildcardMatch = requiredPermission.match(/^(.+)\.\w+$/);
      if (wildcardMatch) {
        return permission === `${wildcardMatch[1]}.*`;
      }
      return false;
    });
  }

}

export const authService = new AuthService();
