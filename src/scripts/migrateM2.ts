/**
 * Migration M2: backfill fields added by the M2 patient/appointment/sales work.
 *  - appointments without `type` become "treatment"
 *  - payments without `kind` become "payment"
 *  - patient lifecycle stage / visit counts are computed from appointments
 * Idempotent.   Usage: npx ts-node --transpile-only src/scripts/migrateM2.ts
 */
import mongoose from 'mongoose';
import { config } from '../config';
import { Appointment, Clinic, Patient, Payment } from '../models';
import { recomputeLifecycle } from '../services/lifecycleService';

async function migrate(): Promise<void> {
  await mongoose.connect(config.MONGODB_URI);
  const appts = await Appointment.collection.updateMany({ type: { $exists: false } }, { $set: { type: 'treatment' } });
  const pays = await Payment.collection.updateMany({ kind: { $exists: false } }, { $set: { kind: 'payment' } });
  let keyed = 0;
  for (const p of await Patient.collection.find({ phone: { $nin: [null, ''] }, phoneKey: { $in: [null, ''] } }).project({ phone: 1 }).toArray()) {
    const d = String(p.phone).replace(/\D/g, '');
    if (d.length >= 7) { await Patient.collection.updateOne({ _id: p._id }, { $set: { phoneKey: d.slice(-10) } }); keyed++; }
  }
  let patients = 0;
  for (const clinic of await Clinic.collection.find({}).project({ _id: 1 }).toArray()) patients += (await recomputeLifecycle(String(clinic._id))).updated;
  console.log(`appointments typed: ${appts.modifiedCount}, payments kinded: ${pays.modifiedCount}, patients updated: ${patients}, phone keys: ${keyed}`);
  await mongoose.disconnect();
}
migrate().catch(async e => { console.error(e); await mongoose.disconnect(); process.exitCode = 1; });
