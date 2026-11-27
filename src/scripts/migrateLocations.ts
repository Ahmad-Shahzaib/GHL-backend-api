/**
 * Migration 1.1: create a default Location for every clinic and backfill `locationId`
 * on Appointment, Payment, Room, Provider and Equipment records that lack one.
 * Idempotent: safe to run repeatedly.   Usage: npx ts-node --transpile-only src/scripts/migrateLocations.ts
 */
import mongoose from 'mongoose';
import { config } from '../config';
import { Clinic, Location } from '../models/tenancy';
import { Appointment, Payment, Room, Provider } from '../models';
import { Equipment } from '../models/Equipment';
import { ensureDefaultLocation } from '../services/locationService';

async function migrate(): Promise<void> {
  await mongoose.connect(config.MONGODB_URI);
  const clinics = await Clinic.find({}).lean();
  let created = 0;
  const totals: Record<string, number> = { Appointment: 0, Payment: 0, Room: 0, Provider: 0, Equipment: 0 };

  for (const clinic of clinics) {
    const clinicId = String(clinic._id);
    const had = await Location.exists({ clinicId: clinic._id, deletedAt: null });
    const locationId = await ensureDefaultLocation(clinicId);
    if (!had) created++;

    // Equipment used to store the clinic id (as a string) in `locationId`; treat that as "unset" too.
    const missing = { clinicId: clinic._id, $or: [{ locationId: { $exists: false } }, { locationId: null }] };
    const set = { $set: { locationId: new mongoose.Types.ObjectId(locationId) } };
    for (const [name, model] of [['Appointment', Appointment], ['Payment', Payment], ['Room', Room], ['Provider', Provider]] as const) {
      const r = await (model as any).collection.updateMany(missing, set);
      totals[name] += r.modifiedCount;
    }
    const eq = await Equipment.collection.updateMany(
      { clinicId: clinic._id, $or: [{ locationId: { $exists: false } }, { locationId: null }, { locationId: String(clinic._id) }, { locationId: clinic._id }] },
      set,
    );
    totals.Equipment += eq.modifiedCount;
  }

  console.log(`Clinics: ${clinics.length}, default locations created: ${created}`);
  console.log('Backfilled:', totals);
  await mongoose.disconnect();
}

migrate().catch(async error => { console.error(error); await mongoose.disconnect(); process.exitCode = 1; });
