import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { config } from '../config';
import { Clinic } from '../models';
import { User } from '../models/User';

async function seed(): Promise<void> {
  if (config.NODE_ENV === 'production') throw new Error('Disabled in production');
  await mongoose.connect(config.MONGODB_URI);
  const passwordHash = await bcrypt.hash('Demo123!', 12);
  const clinic = await Clinic.findOneAndUpdate(
    { slug: 'demo-clinic' },
    { $set: { name: 'Demo Aesthetics Clinic', timezone: 'UTC', currency: 'USD', plan: 'trial', subscriptionStatus: 'trialing' } },
    { upsert: true, new: true },
  );
  await User.findOneAndUpdate(
    { clinicId: clinic._id, email: 'demo@adgenix.com' },
    { $set: { clinicId: clinic._id, email: 'demo@adgenix.com', fullName: 'Demo Owner', companyName: clinic.name, phone: '', desiredLocationName: clinic.name, locationId: null, companyId: '', plan: 'basic', status: 'active', isActive: true, role: 'owner', passwordHash } },
    { upsert: true, new: true },
  );
  await mongoose.disconnect();
  console.log('seeded demo@adgenix.com / Demo123!');
}
seed().catch(async e => { console.error(e); await mongoose.disconnect(); process.exitCode = 1; });
