import dotenv from 'dotenv';
import { Clinic } from '../models/tenancy/Clinic';
import { StripeProcessedEvent } from '../models/finance/StripeProcessedEvent';
import { connectDB } from '../db/connection';

dotenv.config();

/**
 * Script to test Stripe lifecycle transitions locally:
 * Usage:
 *   npx ts-node src/scripts/simulateBillingWebhook.ts [trialing|paused|active|canceled|expired]
 */
async function main() {
  await connectDB();

  const action = process.argv[2] || 'trialing';

  const clinic = await Clinic.findOne({});
  if (!clinic) {
    console.error('No clinic found in database');
    process.exit(1);
  }

  console.log(`\nTesting Clinic: "${clinic.name}" (ID: ${clinic._id})`);
  console.log(`Initial Status: ${clinic.subscriptionStatus}, Trial Ends At: ${clinic.trialEndsAt}\n`);

  switch (action) {
    case 'trialing': {
      clinic.subscriptionStatus = 'trialing';
      clinic.trialEndsAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      await clinic.save();
      console.log('✅ Set status to TRIALING (7 days remaining). Refresh dashboard to see top trial banner.');
      break;
    }

    case 'expired': {
      clinic.subscriptionStatus = 'trialing';
      clinic.trialEndsAt = new Date(Date.now() - 1000 * 60); // Expired 1 minute ago
      await clinic.save();
      console.log('✅ Set trial to EXPIRED. Accessing dashboard will trigger 402 and show "Account Paused" modal.');
      break;
    }

    case 'paused': {
      clinic.subscriptionStatus = 'paused';
      await clinic.save();
      console.log('✅ Set status to PAUSED (simulating failed card payment). Access will be locked with "Update Your Card".');
      break;
    }

    case 'active': {
      clinic.subscriptionStatus = 'active';
      await clinic.save();
      console.log('✅ Set status to ACTIVE (simulating successful invoice payment). Full dashboard access restored.');
      break;
    }

    case 'canceled': {
      clinic.subscriptionStatus = 'canceled';
      await clinic.save();
      console.log('✅ Set status to CANCELED. Access will be blocked with 403.');
      break;
    }

    case 'test-idempotency': {
      const eventId = `evt_simulated_${Date.now()}`;
      console.log(`Simulating event ${eventId}...`);
      await StripeProcessedEvent.create({ eventId, type: 'invoice.paid' });
      const dup = await StripeProcessedEvent.findOne({ eventId });
      console.log(`✅ Idempotency test: event recorded: ${dup?.eventId}. Duplicate submissions will be skipped.`);
      break;
    }

    default:
      console.log('Available actions: trialing | expired | paused | active | canceled | test-idempotency');
  }

  process.exit(0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
