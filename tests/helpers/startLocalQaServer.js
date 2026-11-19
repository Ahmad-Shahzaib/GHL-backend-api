const { MongoMemoryServer } = require('mongodb-memory-server');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');

async function waitForDatabase() {
  const deadline = Date.now() + 30000;
  while (mongoose.connection.readyState !== 1) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for QA database connection');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function main() {
  const mongo = await MongoMemoryServer.create({ instance: { dbName: 'adgenix_browser_qa', launchTimeout: 60000 } });
  process.env.NODE_ENV = 'test';
  process.env.PORT = '3002';
  process.env.MONGODB_URI = mongo.getUri();
  process.env.JWT_SECRET = 'local-qa-only-jwt-secret-change-before-any-deployment';
  process.env.ENCRYPTION_KEY = 'local-qa-only-32-byte-secret-key';
  process.env.FRONTEND_URL = 'http://localhost:3003';
  process.env.CORS_ORIGIN = 'http://localhost:3003';
  process.env.DISABLE_EXTERNAL_SERVICES = 'true';
  process.env.STRIPE_SECRET_KEY = 'sk_test_local-disabled';
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = '2525';
  process.env.SMTP_USER = 'qa@example.test';
  process.env.SMTP_PASS = 'local-disabled';
  process.env.EMAIL_FROM = 'qa@example.test';
  process.env.GHL_CLIENT_ID = '';
  process.env.GHL_CLIENT_SECRET = '';

  require('../../dist/server');
  await waitForDatabase();
  const { Clinic, Patient, Provider, Appointment, Payment, Integration } = require('../../dist/src/models');
  const { User } = require('../../dist/src/models/User');
  const { Treatment } = require('../../dist/src/models/Treatment');
  const passwordHash = await bcrypt.hash('QaPass123!', 12);
  const now = new Date();
  const trialEndsAt = new Date(now.getTime() + 6 * 24 * 60 * 60 * 1000);

  const [clinicA, clinicB, clinicC, clinicD] = await Clinic.create([
    { name: 'QA CSV Clinic', slug: 'qa-csv-clinic', timezone: 'America/New_York', currency: 'USD', plan: 'trial', subscriptionStatus: 'trialing', trialEndsAt, onboardingCompleted: true, onboardingStep: 4 },
    { name: 'QA GHL Clinic', slug: 'qa-ghl-clinic', timezone: 'America/Chicago', currency: 'USD', plan: 'pro', subscriptionStatus: 'active', onboardingCompleted: true, onboardingStep: 4 },
    { name: 'QA Onboarding Clinic', slug: 'qa-onboarding-clinic', timezone: 'UTC', currency: 'USD', plan: 'trial', subscriptionStatus: 'trialing', trialEndsAt, onboardingCompleted: false, onboardingStep: 0 },
    { name: 'QA Paused Clinic', slug: 'qa-paused-clinic', timezone: 'UTC', currency: 'USD', plan: 'basic', subscriptionStatus: 'paused', onboardingCompleted: true, onboardingStep: 4 },
  ]);
  await User.create([
    { clinicId: clinicA._id, email: 'owner-a@qa.local', fullName: 'QA Owner A', companyName: clinicA.name, desiredLocationName: clinicA.name, role: 'owner', status: 'active', isActive: true, passwordHash, plan: 'basic' },
    { clinicId: clinicA._id, email: 'staff-a@qa.local', fullName: 'QA Staff A', companyName: clinicA.name, desiredLocationName: clinicA.name, role: 'staff', status: 'active', isActive: true, passwordHash, plan: 'basic' },
    { clinicId: clinicB._id, email: 'owner-b@qa.local', fullName: 'QA Owner B', companyName: clinicB.name, desiredLocationName: clinicB.name, role: 'owner', status: 'active', isActive: true, passwordHash, plan: 'pro' },
    { clinicId: clinicC._id, email: 'onboarding@qa.local', fullName: 'QA Onboarding Owner', companyName: clinicC.name, desiredLocationName: clinicC.name, role: 'owner', status: 'active', isActive: true, passwordHash, plan: 'basic' },
    { clinicId: clinicD._id, email: 'paused@qa.local', fullName: 'QA Paused Owner', companyName: clinicD.name, desiredLocationName: clinicD.name, role: 'owner', status: 'active', isActive: true, passwordHash, plan: 'basic' },
    { clinicId: null, email: 'superadmin@qa.local', fullName: 'QA Super Admin', companyName: 'Adgenix', desiredLocationName: 'Adgenix', role: 'superadmin', status: 'active', isActive: true, passwordHash, plan: 'superadmin' },
  ]);
  await Integration.create({ clinicId: clinicB._id, provider: 'ghl', status: 'connected', externalAccountId: 'qa-ghl-account', externalLocationId: 'qa-ghl-location', scopes: ['contacts.readonly', 'calendars.readonly'], lastSyncedAt: now });

  const provider = await Provider.create({ clinicId: clinicA._id, displayName: 'Dr QA', status: 'active' });
  const treatment = await Treatment.create({ clinicId: clinicA._id, externalId: 'qa-treatment', locationId: clinicA._id.toString(), name: 'QA Treatment', category: 'injectables', priceCents: 25000, durationMinutes: 45, price: 250, duration_minutes: 45, isActive: true });
  const patient = await Patient.create({ clinicId: clinicA._id, firstName: 'Sample', lastName: 'Patient', email: 'patient@qa.local', status: 'active', source: 'csv' });
  const appointment = await Appointment.create({ clinicId: clinicA._id, patientId: patient._id, providerId: provider._id, treatmentId: treatment._id, startsAt: new Date(now.getTime() - 60 * 60 * 1000), endsAt: now, status: 'completed', priceCents: 25000 });
  await Payment.create({ clinicId: clinicA._id, patientId: patient._id, appointmentId: appointment._id, treatmentId: treatment._id, amountCents: 25000, paidAt: now, method: 'card', status: 'succeeded', currency: 'USD', processor: 'other', processorPaymentId: 'qa-payment-1' });

  console.log('LOCAL_QA_READY http://localhost:3002 owner-a@qa.local / QaPass123!');
  const shutdown = async () => { await mongoose.disconnect(); await mongo.stop(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(error => { console.error(error); process.exit(1); });
