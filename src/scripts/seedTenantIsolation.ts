import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { config } from '../config';
import { Clinic, Patient } from '../models';
import { User } from '../models/User';

async function seed(): Promise<void> {
  if (config.NODE_ENV === 'production') throw new Error('Test tenant seeding is disabled in production');
  const password = process.env.TEST_SEED_PASSWORD;
  if (!password || password.length < 12) throw new Error('TEST_SEED_PASSWORD (minimum 12 characters) is required');
  await mongoose.connect(config.MONGODB_URI);
  const passwordHash = await bcrypt.hash(password, 12);

  for (const suffix of ['a', 'b']) {
    const clinic = await Clinic.findOneAndUpdate(
      { slug: `isolation-test-${suffix}` },
      { $set: { name: `Isolation Test Clinic ${suffix.toUpperCase()}`, timezone: 'UTC', currency: 'USD', plan: 'trial', subscriptionStatus: 'trialing' } },
      { upsert: true, new: true },
    );
    await User.findOneAndUpdate(
      { clinicId: clinic._id, email: `owner-${suffix}@isolation.test` },
      { $set: { clinicId: clinic._id, email: `owner-${suffix}@isolation.test`, fullName: `Owner ${suffix.toUpperCase()}`, companyName: clinic.name, phone: '', desiredLocationName: clinic.name, locationId: null, companyId: '', plan: 'basic', status: 'active', isActive: true, role: 'owner', passwordHash } },
      { upsert: true, new: true },
    );
    await User.findOneAndUpdate(
      { clinicId: clinic._id, email: `staff-${suffix}@isolation.test` },
      { $set: { clinicId: clinic._id, email: `staff-${suffix}@isolation.test`, fullName: `Staff ${suffix.toUpperCase()}`, companyName: clinic.name, phone: '', desiredLocationName: clinic.name, locationId: null, companyId: '', plan: 'basic', status: 'active', isActive: true, role: 'staff', passwordHash } },
      { upsert: true, new: true },
    );
    await Patient.findOneAndUpdate(
      { clinicId: clinic._id, email: `patient-${suffix}@isolation.test` },
      { $set: { clinicId: clinic._id, firstName: 'Patient', lastName: suffix.toUpperCase(), email: `patient-${suffix}@isolation.test`, status: 'active' } },
      { upsert: true, new: true },
    );
  }
  await User.findOneAndUpdate(
    { email: 'superadmin@isolation.test' },
    { $set: { clinicId: null, email: 'superadmin@isolation.test', fullName: 'Isolation Super Admin', companyName: 'Adgenix', phone: '', desiredLocationName: 'Adgenix', locationId: null, companyId: '', plan: 'superadmin', status: 'active', isActive: true, role: 'superadmin', passwordHash } },
    { upsert: true, new: true },
  );
  await mongoose.disconnect();
}

seed().catch(async error => { console.error(error); await mongoose.disconnect(); process.exitCode = 1; });

