/** Dev helper: create/update a platform super admin. Usage: SUPERADMIN_PASSWORD=... npx ts-node --transpile-only src/scripts/seedSuperadmin.ts [email] */
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { config } from '../config';
import { User } from '../models/User';

async function seed(): Promise<void> {
  if (config.NODE_ENV === 'production') throw new Error('Disabled in production');
  const password = process.env.SUPERADMIN_PASSWORD;
  if (!password || password.length < 12) throw new Error('SUPERADMIN_PASSWORD (min 12 characters) is required');
  const email = (process.argv[2] || 'superadmin@adgenix.local').toLowerCase();
  await mongoose.connect(config.MONGODB_URI);
  await User.findOneAndUpdate(
    { email, role: 'superadmin' },
    { $set: { email, fullName: 'Super Admin', companyName: 'Adgenix', phone: '', desiredLocationName: 'Adgenix', locationId: null, companyId: '', clinicId: null, plan: 'superadmin', status: 'active', isActive: true, role: 'superadmin', passwordHash: await bcrypt.hash(password, 12) } },
    { upsert: true },
  );
  console.log(`Super admin ready: ${email}`);
  await mongoose.disconnect();
}
seed().catch(async e => { console.error(e); await mongoose.disconnect(); process.exitCode = 1; });
