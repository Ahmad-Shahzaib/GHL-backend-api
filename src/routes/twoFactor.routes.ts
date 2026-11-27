import { Router, Request } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import QRCode from 'qrcode';
import { config } from '../config';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { authenticate } from '../middleware/auth';
import { authRateLimiter } from '../middleware/security';
import { User, IUser } from '../models/User';
import { authService } from '../services/authService';
import { emailService } from '../services/emailService';
import { auditLog } from '../services/auditService';
import { logger } from '../utils/logger';
import { resolvePermissions } from '../utils/permissions';
import {
  decryptSecret, encryptSecret, generateRecoveryCodes, generateSecret, otpauthUrl, sha256, verifyTotp,
} from '../services/twoFactorService';

const router = Router();
const DEFAULT_SITE_NAME = 'Genix Intelligent Dashboard';

/** Same shape as POST /auth/login so the frontend treats every sign-in path alike. */
export async function sessionResponse(user: IUser) {
  const token = await authService.startSession(user);
  return {
    token,
    user: {
      id: user._id.toString(), email: user.email, locationId: user.locationId ?? undefined, plan: user.plan, role: user.role,
      companyName: user.companyName || '', desiredLocationName: user.desiredLocationName || DEFAULT_SITE_NAME, fullName: user.fullName || '',
      permissions: resolvePermissions(user.role, user.permissions),
    },
  };
}

// ── 2FA challenge (issued after the password / magic link step) ───────────────────────────
export const issueChallenge = (userId: string) =>
  jwt.sign({ userId, purpose: '2fa-challenge' }, config.JWT_SECRET, { expiresIn: '5m' });

function readChallenge(token: string): string {
  try {
    const p = jwt.verify(String(token), config.JWT_SECRET) as { userId: string; purpose: string };
    if (p.purpose !== '2fa-challenge') throw new Error('wrong purpose');
    return p.userId;
  } catch {
    throw Errors.Unauthorized('Your sign-in expired. Please start again.');
  }
}

// Per-user brute-force guard on top of the IP rate limiter: 5 wrong codes -> 15 minute lock.
const failures = new Map<string, { count: number; until: number }>();
function assertNotLocked(userId: string) {
  const f = failures.get(userId);
  if (f && f.until > Date.now() && f.count >= 5) throw Errors.Unauthorized('Too many incorrect codes. Try again in 15 minutes.');
}
function recordFailure(userId: string) {
  const f = failures.get(userId);
  const fresh = !f || f.until < Date.now();
  failures.set(userId, { count: fresh ? 1 : f!.count + 1, until: Date.now() + 15 * 60 * 1000 });
}

async function loadWithSecrets(id: string) {
  const user = await User.findById(id).select('+totpSecretEnc +recoveryCodes +magicLinkToken');
  if (!user || !user.isActive) throw Errors.Unauthorized('User not found or inactive');
  return user;
}

/** Validate a TOTP code (with replay protection) and persist the step. */
async function checkTotp(user: IUser, code: string): Promise<boolean> {
  if (!user.totpSecretEnc) return false;
  const step = verifyTotp(decryptSecret(user.totpSecretEnc), code);
  if (step === null || (user.totpLastStep != null && step <= user.totpLastStep)) return false;
  user.totpLastStep = step;
  return true;
}

router.post('/2fa/verify', authRateLimiter, asyncHandler(async (req: Request, res) => {
  const userId = readChallenge(req.body.challengeToken);
  assertNotLocked(userId);
  const user = await loadWithSecrets(userId);
  if (!user.totpEnabled) throw Errors.BadRequest('Two-factor authentication is not enabled');

  const code = String(req.body.code || '').replace(/\s/g, '');
  let ok = false;
  if (/^\d{6}$/.test(code)) ok = await checkTotp(user, code);
  else if (req.body.recoveryCode || code) {
    const hash = sha256(String(req.body.recoveryCode || code).trim().toLowerCase());
    if (user.recoveryCodes?.includes(hash)) {
      user.recoveryCodes = user.recoveryCodes.filter(c => c !== hash); // single use
      ok = true;
    }
  }
  if (!ok) { recordFailure(userId); throw Errors.Unauthorized('Incorrect code'); }
  failures.delete(userId);
  res.json({ success: true, data: await sessionResponse(user) });
}));

// ── Enrolment (signed-in users) ───────────────────────────────────────────────────────────
router.post('/2fa/setup', authenticate, asyncHandler(async (req: Request, res) => {
  const user = await loadWithSecrets(req.user!.id);
  if (user.totpEnabled) throw Errors.BadRequest('Two-factor authentication is already enabled');
  const secret = generateSecret();
  user.totpSecretEnc = encryptSecret(secret);
  user.totpLastStep = null;
  await user.save();
  const url = otpauthUrl(secret, user.email);
  res.json({ success: true, data: { secret, otpauthUrl: url, qrCode: await QRCode.toDataURL(url, { margin: 1, width: 220 }) } });
}));

router.post('/2fa/enable', authenticate, asyncHandler(async (req: Request, res) => {
  const user = await loadWithSecrets(req.user!.id);
  if (user.totpEnabled) throw Errors.BadRequest('Two-factor authentication is already enabled');
  if (!user.totpSecretEnc) throw Errors.BadRequest('Start setup first');
  assertNotLocked(user.id);
  if (!(await checkTotp(user, String(req.body.code || '').replace(/\s/g, '')))) { recordFailure(user.id); throw Errors.BadRequest('That code is not correct. Check your authenticator app and try again.'); }
  const codes = generateRecoveryCodes();
  user.totpEnabled = true;
  user.recoveryCodes = codes.hashed;
  await user.save();
  await auditLog(req, '2fa.enable', 'User', user._id);
  res.json({ success: true, data: { recoveryCodes: codes.plain } });
}));

router.post('/2fa/disable', authenticate, authRateLimiter, asyncHandler(async (req: Request, res) => {
  const user = await loadWithSecrets(req.user!.id);
  if (!user.totpEnabled) throw Errors.BadRequest('Two-factor authentication is not enabled');
  if (!user.passwordHash || !(await bcrypt.compare(String(req.body.password || ''), user.passwordHash))) throw Errors.Unauthorized('Incorrect password');
  assertNotLocked(user.id);
  if (!(await checkTotp(user, String(req.body.code || '').replace(/\s/g, '')))) { recordFailure(user.id); throw Errors.Unauthorized('Incorrect code'); }
  user.totpEnabled = false;
  user.set('totpSecretEnc', null);
  user.totpLastStep = null;
  user.recoveryCodes = [];
  await user.save();
  await auditLog(req, '2fa.disable', 'User', user._id);
  res.json({ success: true, data: { twoFactorEnabled: false } });
}));

router.get('/2fa/status', authenticate, asyncHandler(async (req: Request, res) => {
  const user = await User.findById(req.user!.id).lean();
  res.json({ success: true, data: { enabled: Boolean(user?.totpEnabled) } });
}));

// ── Magic link ────────────────────────────────────────────────────────────────────────────
router.post('/magic-link', authRateLimiter, asyncHandler(async (req: Request, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!email) throw Errors.BadRequest('Email is required');
  const user = await User.findOne({ email, isActive: true });
  if (user) {
    const token = crypto.randomBytes(32).toString('hex');
    user.magicLinkToken = sha256(token); // only the hash is stored
    user.magicLinkExpiry = new Date(Date.now() + 15 * 60 * 1000);
    await user.save();
    try {
      await emailService.sendMagicLink(user.email, token);
    } catch (error) {
      logger.error('Magic link email failed', { error: error instanceof Error ? error.message : String(error) });
      if (config.NODE_ENV !== 'production') logger.info(`[dev] magic link: ${config.FRONTEND_URL}/magic-login?token=${token}`);
    }
  }
  // Same answer whether or not the account exists.
  res.json({ success: true, data: { message: 'If that email has an account, a sign-in link is on its way.' } });
}));

router.post('/magic-link/verify', authRateLimiter, asyncHandler(async (req: Request, res) => {
  const token = String(req.body.token || '');
  if (!/^[a-f0-9]{64}$/.test(token)) throw Errors.BadRequest('This sign-in link is invalid or has expired');
  // Atomically consume the token so it works exactly once.
  const user = await User.findOneAndUpdate(
    { magicLinkToken: sha256(token), magicLinkExpiry: { $gt: new Date() }, isActive: true },
    { $set: { magicLinkToken: null, magicLinkExpiry: null } },
  ).select('+totpSecretEnc');
  if (!user) throw Errors.BadRequest('This sign-in link is invalid or has expired');
  if (user.totpEnabled) return void res.json({ success: true, data: { requires2FA: true, challengeToken: issueChallenge(user._id.toString()) } });
  res.json({ success: true, data: await sessionResponse(user) });
}));

export default router;
