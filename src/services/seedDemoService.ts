import bcrypt from 'bcryptjs';
import { Clinic, Patient, Provider, Appointment, Payment } from '../models';
import { User } from '../models/User';
import { Treatment } from '../models/Treatment';
import { logger } from '../utils/logger';

export async function ensureDemoUser(): Promise<void> {
  try {
    const demoEmail = 'demo@clinicengine.com';
    let demoClinic = await Clinic.findOne({ slug: 'elite-aesthetics-demo' });
    const now = new Date();
    const trialEndsAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    if (!demoClinic) {
      demoClinic = await Clinic.create({
        name: 'Elite Aesthetics Clinic',
        slug: 'elite-aesthetics-demo',
        timezone: 'America/New_York',
        currency: 'USD',
        plan: 'pro',
        subscriptionStatus: 'active',
        trialEndsAt,
        onboardingCompleted: true,
        onboardingStep: 4,
      });
      logger.info('Created demo clinic: Elite Aesthetics Clinic');
    } else {
      // Ensure clinic is active
      demoClinic.subscriptionStatus = 'active';
      demoClinic.onboardingCompleted = true;
      demoClinic.onboardingStep = 4;
      await demoClinic.save();
    }

    const passwordHash = await bcrypt.hash('Password123!', 10);

    // 1. Clinic Owner
    await User.findOneAndUpdate(
      { email: demoEmail },
      {
        $set: {
          email: demoEmail,
          fullName: 'Dr. Jane Smith',
          companyName: demoClinic.name,
          desiredLocationName: demoClinic.name,
          role: 'owner',
          status: 'active',
          isActive: true,
          plan: 'pro',
          clinicId: demoClinic._id,
          passwordHash,
        },
      },
      { upsert: true, new: true }
    );

    // 2. Superadmin
    const adminEmail = 'admin@clinicengine.com';
    await User.findOneAndUpdate(
      { email: adminEmail },
      {
        $set: {
          email: adminEmail,
          fullName: 'Platform Super Admin',
          companyName: 'Clinic Engine',
          desiredLocationName: 'Clinic Engine',
          role: 'superadmin',
          status: 'active',
          isActive: true,
          plan: 'superadmin',
          clinicId: demoClinic._id,
          passwordHash,
        },
      },
      { upsert: true, new: true }
    );

    // 3. Seed demo treatments/providers/patients if none exist
    const providerCount = await Provider.countDocuments({ clinicId: demoClinic._id });
    if (providerCount === 0) {
      const provider1 = await Provider.create({ clinicId: demoClinic._id, displayName: 'Dr. Jane Smith', status: 'active' });
      const provider2 = await Provider.create({ clinicId: demoClinic._id, displayName: 'Nurse Emily Vance', status: 'active' });

      const t1 = await Treatment.create({
        clinicId: demoClinic._id,
        externalId: 'botox-full',
        locationId: demoClinic._id.toString(),
        name: 'Botox Cosmetic (3 Areas)',
        category: 'injectables',
        priceCents: 45000,
        price: 450,
        durationMinutes: 30,
        duration_minutes: 30,
        isActive: true,
      });

      const t2 = await Treatment.create({
        clinicId: demoClinic._id,
        externalId: 'dermal-filler',
        locationId: demoClinic._id.toString(),
        name: 'Dermal Lip Filler (1ml)',
        category: 'injectables',
        priceCents: 65000,
        price: 650,
        durationMinutes: 45,
        duration_minutes: 45,
        isActive: true,
      });

      const p1 = await Patient.create({
        clinicId: demoClinic._id,
        firstName: 'Sarah',
        lastName: 'Connor',
        email: 'sarah.c@example.com',
        phone: '+15552345678',
        status: 'active',
        source: 'direct',
      });

      const p2 = await Patient.create({
        clinicId: demoClinic._id,
        firstName: 'Michael',
        lastName: 'Scott',
        email: 'michael.s@example.com',
        phone: '+15553456789',
        status: 'active',
        source: 'website',
      });

      const appt1 = await Appointment.create({
        clinicId: demoClinic._id,
        patientId: p1._id,
        providerId: provider1._id,
        treatmentId: t1._id,
        startsAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
        endsAt: new Date(now.getTime() - 90 * 60 * 1000),
        status: 'completed',
        priceCents: 45000,
      });

      await Payment.create({
        clinicId: demoClinic._id,
        patientId: p1._id,
        appointmentId: appt1._id,
        treatmentId: t1._id,
        amountCents: 45000,
        paidAt: new Date(now.getTime() - 90 * 60 * 1000),
        method: 'card',
        status: 'succeeded',
        currency: 'USD',
        processor: 'stripe',
        processorPaymentId: 'ch_demo_123',
      });

      await Appointment.create({
        clinicId: demoClinic._id,
        patientId: p2._id,
        providerId: provider2._id,
        treatmentId: t2._id,
        startsAt: new Date(now.getTime() + 4 * 60 * 60 * 1000),
        endsAt: new Date(now.getTime() + 5 * 60 * 60 * 1000),
        status: 'confirmed',
        priceCents: 65000,
      });

      logger.info('Demo analytics records (providers, treatments, patients, appointments) seeded successfully');
    }

    logger.info('Demo user ready: demo@clinicengine.com / Password123!');
  } catch (error: any) {
    logger.warn('Error in ensureDemoUser:', { error: error?.message || error });
  }
}
