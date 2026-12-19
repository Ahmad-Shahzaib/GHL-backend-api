/**
 * Set a user's login password directly (when email is not available).
 * Usage:  NEW_PASSWORD='...' [ACTIVATE=yes] npx ts-node --transpile-only src/scripts/setUserPassword.ts user@example.com
 * Run it on the server; it uses the database from .env. It does not print the password.
 *  - NEW_PASSWORD: at least 10 characters. For a throwaway test account only, ALLOW_WEAK=yes accepts a shorter/simple one
 *    (at least 6 characters; never for super admin or agency admin accounts).
 *  - ACTIVATE=yes: also marks a pending/inactive account active so it can sign in (skips the payment step for that account).
 */
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { config } from '../config';
import { User } from '../models/User';

async function run(): Promise<void> {
  const email = String(process.argv[2] || '').trim().toLowerCase();
  const password = process.env.NEW_PASSWORD || '';
  if (!email) throw new Error('Usage: NEW_PASSWORD=... npx ts-node --transpile-only src/scripts/setUserPassword.ts user@example.com');
  const weakOk = String(process.env.ALLOW_WEAK || '').toLowerCase() === 'yes';
  if (password.length < (weakOk ? 6 : 10)) throw new Error(weakOk ? 'NEW_PASSWORD must be at least 6 characters' : 'NEW_PASSWORD must be at least 10 characters (add ALLOW_WEAK=yes for a throwaway test account)');
  await mongoose.connect(config.MONGODB_URI);
  const user = await User.findOne({ email });
  if (!user) throw new Error(`No user with email ${email}`);
  if (password.length < 10 && ['superadmin', 'agency_admin'].includes(user.role)) throw new Error('A short password is not allowed for super admin or agency admin accounts');
  user.passwordHash = await bcrypt.hash(password, 12);
  user.passwordSetToken = null;
  user.passwordSetTokenExpiry = null;
  user.passwordResetToken = null;
  user.passwordResetTokenExpiry = null;
  const activate = String(process.env.ACTIVATE || '').toLowerCase() === 'yes';
  if (activate) { user.isActive = true; user.status = 'active'; }
  await user.save();
  console.log(`Password set for ${email} (role: ${user.role}, active: ${user.isActive}, status: ${user.status}).`);
  if (password.length < 10) console.log('Warning: this password is weak. Use it only for a throwaway test account and change it before real use.');
  if (!user.isActive) console.log('Note: this account is not active, so it cannot sign in yet. Re-run with ACTIVATE=yes to activate it.');
  await mongoose.disconnect();
}
run().catch(async e => { console.error(e instanceof Error ? e.message : e); await mongoose.disconnect(); process.exitCode = 1; });
