import { markPaymentFailed } from '../services/billing/billingService';
import { Router, Request, Response } from 'express';
import { paymentService } from '../services/paymentService';
import { StripeProcessedEvent } from '../models/finance/StripeProcessedEvent';
import { Clinic } from '../models/tenancy/Clinic';
import { User } from '../models/User';
import { Subscription } from '../models/finance/Subscription';
import { ServiceInvoice } from '../models/finance/ServiceInvoice';
import { logger } from '../utils/logger';
import { config } from '../config';
import { PLANS, planFor, selfServePlans } from '../services/billing/plans';

/** Which plan a Stripe object belongs to: our own metadata first, then the plan whose Stripe price matches. */
export function resolvePlanFromStripe(obj: any): string {
  const metadataPlan = obj?.metadata?.plan || obj?.subscription_data?.metadata?.plan;
  if (metadataPlan && PLANS[metadataPlan] && metadataPlan !== 'trial') return metadataPlan;
  const items = obj?.items?.data || obj?.line_items?.data || [];
  const ids: string[] = items.map((i: any) => i?.price?.id || i?.price).filter(Boolean);
  if (obj?.plan?.id) ids.push(obj.plan.id);
  for (const id of ids) {
    const hit = Object.values(PLANS).find(p => p.stripePriceId && p.stripePriceId === id);
    if (hit) return hit.key;
    if (id === config.STRIPE_PRICE_AGENCY) return 'agency';
    if (id === config.STRIPE_PRICE_PRO) return 'pro';
    if (id === config.STRIPE_PRICE_GROWTH) return 'growth';
    if (id === config.STRIPE_PRICE_BASIC) return 'basic';
  }
  return PLANS.pro ? 'pro' : (selfServePlans()[0]?.key || 'trial');
}

export const stripeWebhookRouter = Router();

stripeWebhookRouter.post('/', async (req: Request, res: Response): Promise<void> => {
  const sig = req.headers['stripe-signature'];
  if (!sig || typeof sig !== 'string') {
    logger.warn('Stripe webhook received without stripe-signature header');
    res.status(400).json({ error: 'Missing stripe-signature header' });
    return;
  }

  const rawBody = (req as any).rawBody || req.body;
  if (!rawBody) {
    logger.error('Stripe webhook payload missing (rawBody not captured)');
    res.status(400).json({ error: 'Missing raw payload' });
    return;
  }

  let event: any;
  try {
    event = paymentService.constructWebhookEvent(rawBody, sig);
  } catch (err: any) {
    logger.error('Stripe webhook signature verification failed:', err?.message);
    res.status(400).json({ error: `Webhook signature verification failed: ${err?.message}` });
    return;
  }

  logger.info(`Stripe webhook received: ${event.type} [${event.id}]`);

  // Atomic event claim prevents concurrent deliveries from processing twice.
  try {
    await StripeProcessedEvent.create({ eventId: event.id, type: event.type, status: 'processing' });
  } catch (dbErr: any) {
    if (dbErr?.code === 11000) {
      logger.info(`Stripe event ${event.id} is already claimed. Skipping duplicate.`);
      res.status(200).json({ received: true, duplicate: true });
      return;
    }
    logger.error('Unable to claim Stripe event:', dbErr);
    res.status(500).json({ error: 'Unable to claim webhook event' });
    return;
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id;
        const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
        const clinicId = session.metadata?.clinicId;
        const userId = session.metadata?.userId || session.client_reference_id;

        logger.info(`checkout.session.completed for clinic ${clinicId || customerId}, customer ${customerId}`);

        let clinic: any = null;
        if (clinicId) {
          clinic = await Clinic.findById(clinicId);
        }
        if (!clinic && customerId) {
          clinic = await Clinic.findOne({ stripeCustomerId: customerId });
        }
        if (!clinic && userId) {
          const user = await User.findById(userId);
          if (user?.clinicId) clinic = await Clinic.findById(user.clinicId);
        }

        const plan = resolvePlanFromStripe(session);
        const trialDays = planFor(plan).trialDays;
        const trialEndsAt = new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000);
        const startStatus = trialDays > 0 ? 'trialing' : 'active';

        if (clinic) {
          clinic.stripeCustomerId = customerId || clinic.stripeCustomerId;
          clinic.stripeSubscriptionId = subscriptionId || clinic.stripeSubscriptionId;
          clinic.subscriptionStatus = startStatus;
          clinic.plan = plan;
          clinic.trialEndsAt = trialEndsAt;
          await clinic.save();

          if (subscriptionId) {
            await Subscription.findOneAndUpdate(
              { clinicId: clinic._id },
              {
                clinicId: clinic._id,
                stripeCustomerId: customerId,
                stripeSubscriptionId: subscriptionId,
                plan: plan,
                status: startStatus,
                trialStartsAt: new Date(),
                trialEndsAt,
                currentPeriodStartsAt: new Date(),
                currentPeriodEndsAt: trialEndsAt,
                latestEventCreatedAt: new Date(event.created * 1000),
              },
              { upsert: true, new: true }
            );
          }
        }

        if (userId) {
          await User.findByIdAndUpdate(userId, {
            status: 'active',
            isActive: true,
            stripeCustomerId: customerId,
            stripeSubscriptionId: subscriptionId,
          });
        }
        break;
      }

      case 'customer.subscription.updated': {
        const subscription = event.data.object;
        const customerId = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id;
        const subscriptionId = subscription.id;
        const stripeStatus = subscription.status; // trialing, active, past_due, canceled, unpaid, incomplete

        let clinicStatus: 'trialing' | 'active' | 'paused' | 'past_due' | 'canceled' = 'active';
        if (stripeStatus === 'trialing') {
          clinicStatus = 'trialing';
        } else if (stripeStatus === 'active') {
          clinicStatus = 'active';
        } else if (stripeStatus === 'past_due') {
          clinicStatus = 'past_due';
        } else if (stripeStatus === 'canceled' || stripeStatus === 'incomplete_expired') {
          clinicStatus = 'canceled';
        } else if (stripeStatus === 'unpaid') {
          clinicStatus = 'paused';
        }

        logger.info(`customer.subscription.updated: subscription ${subscriptionId} status ${stripeStatus} -> clinicStatus ${clinicStatus}`);

        const clinic = await Clinic.findOne({
          $or: [{ stripeSubscriptionId: subscriptionId }, { stripeCustomerId: customerId }],
        });

        if (clinic) {
          const plan = resolvePlanFromStripe(subscription);
          clinic.subscriptionStatus = clinicStatus;
          clinic.plan = plan;
          clinic.stripeSubscriptionId = subscriptionId;
          if (subscription.trial_end) {
            clinic.trialEndsAt = new Date(subscription.trial_end * 1000);
          }
          await clinic.save();

          await Subscription.findOneAndUpdate(
            { clinicId: clinic._id },
            {
              clinicId: clinic._id,
              stripeCustomerId: customerId,
              stripeSubscriptionId: subscriptionId,
              plan: plan,
              status: clinicStatus,
              trialEndsAt: subscription.trial_end ? new Date(subscription.trial_end * 1000) : null,
              currentPeriodStartsAt: subscription.current_period_start ? new Date(subscription.current_period_start * 1000) : null,
              currentPeriodEndsAt: subscription.current_period_end ? new Date(subscription.current_period_end * 1000) : null,
              canceledAt: subscription.canceled_at ? new Date(subscription.canceled_at * 1000) : null,
              cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
              latestEventCreatedAt: new Date(event.created * 1000),
            },
            { upsert: true }
          );
        }
        break;
      }

      case 'invoice.paid': {
        const invoice = event.data.object;
        const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
        const subscriptionId = typeof invoice.subscription === 'string' ? invoice.subscription : invoice.subscription?.id;

        logger.info(`invoice.paid: customer ${customerId}, subscription ${subscriptionId}`);

        await ServiceInvoice.findOneAndUpdate(
          { stripeInvoiceId: invoice.id },
          {
            status: 'paid',
            number: invoice.number || null,
            subtotalCents: invoice.subtotal || 0,
            taxCents: invoice.total_taxes?.reduce((sum: number, tax: any) => sum + tax.amount, 0) || 0,
            totalCents: invoice.total || 0,
            amountPaidCents: invoice.amount_paid || 0,
            hostedInvoiceUrl: invoice.hosted_invoice_url || null,
            invoicePdf: invoice.invoice_pdf || null,
            paidAt: invoice.status_transitions?.paid_at ? new Date(invoice.status_transitions.paid_at * 1000) : new Date(),
            lastError: null,
          }
        );

        // Only a recurring subscription invoice controls SaaS access. A paid
        // standalone service invoice must never reactivate a subscription.
        const clinic = subscriptionId ? await Clinic.findOne({
          $or: [{ stripeSubscriptionId: subscriptionId }, { stripeCustomerId: customerId }],
        }) : null;

        if (clinic) {
          // If invoice paid, clinic is active and restored; any dunning cycle ends.
          clinic.subscriptionStatus = 'active';
          clinic.paymentFailedAt = null;
          if (subscriptionId) clinic.stripeSubscriptionId = subscriptionId;
          await clinic.save();

          await Subscription.findOneAndUpdate(
            { clinicId: clinic._id },
            { status: 'active', latestEventCreatedAt: new Date(event.created * 1000) }
          );
        }
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
        const subscriptionId = typeof invoice.subscription === 'string' ? invoice.subscription : invoice.subscription?.id;

        logger.warn(`invoice.payment_failed: customer ${customerId}, subscription ${subscriptionId} — starting grace period`);

        await ServiceInvoice.findOneAndUpdate(
          { stripeInvoiceId: invoice.id },
          { status: 'open', lastError: invoice.last_finalization_error?.message || 'Payment failed' }
        );

        const clinic = subscriptionId ? await Clinic.findOne({
          $or: [{ stripeSubscriptionId: subscriptionId }, { stripeCustomerId: customerId }],
        }) : null;

        if (clinic) {
          // Failure starts a grace period (BILLING_GRACE_DAYS) and alerts the owners; access stops when it ends.
          await markPaymentFailed(String(clinic._id));

          await Subscription.findOneAndUpdate(
            { clinicId: clinic._id },
            { status: 'past_due', latestEventCreatedAt: new Date(event.created * 1000) }
          );
        }
        break;
      }

      case 'invoice.finalized':
      case 'invoice.sent': {
        const invoice = event.data.object;
        await ServiceInvoice.findOneAndUpdate(
          { stripeInvoiceId: invoice.id },
          {
            status: invoice.status === 'paid' ? 'paid' : 'open',
            number: invoice.number || null,
            subtotalCents: invoice.subtotal || 0,
            taxCents: invoice.total_taxes?.reduce((sum: number, tax: any) => sum + tax.amount, 0) || 0,
            totalCents: invoice.total || 0,
            amountPaidCents: invoice.amount_paid || 0,
            hostedInvoiceUrl: invoice.hosted_invoice_url || null,
            invoicePdf: invoice.invoice_pdf || null,
            dueAt: invoice.due_date ? new Date(invoice.due_date * 1000) : null,
            lastError: null,
          }
        );
        break;
      }

      case 'invoice.finalization_failed': {
        const invoice = event.data.object;
        const taxLocationMissing = invoice.automatic_tax?.status === 'requires_location_inputs';
        await ServiceInvoice.findOneAndUpdate(
          { stripeInvoiceId: invoice.id },
          {
            status: 'failed',
            lastError: taxLocationMissing
              ? 'Customer billing address is missing or invalid for tax calculation.'
              : invoice.last_finalization_error?.message || 'Invoice finalization failed',
          }
        );
        break;
      }

      case 'invoice.voided':
      case 'invoice.marked_uncollectible': {
        const invoice = event.data.object;
        await ServiceInvoice.findOneAndUpdate(
          { stripeInvoiceId: invoice.id },
          { status: event.type === 'invoice.voided' ? 'void' : 'uncollectible' }
        );
        break;
      }

      case 'credit_note.created': {
        const creditNote = event.data.object;
        const invoiceId = typeof creditNote.invoice === 'string' ? creditNote.invoice : creditNote.invoice?.id;
        logger.info(`credit_note.created for invoice ${invoiceId}`);
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object;
        const customerId = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id;
        const subscriptionId = subscription.id;

        logger.info(`customer.subscription.deleted: subscription ${subscriptionId} — marking clinic canceled`);

        const clinic = await Clinic.findOne({
          $or: [{ stripeSubscriptionId: subscriptionId }, { stripeCustomerId: customerId }],
        });

        if (clinic) {
          clinic.subscriptionStatus = 'canceled';
          await clinic.save();

          await Subscription.findOneAndUpdate(
            { clinicId: clinic._id },
            {
              status: 'canceled',
              canceledAt: new Date(event.created * 1000),
              latestEventCreatedAt: new Date(event.created * 1000),
            }
          );
        }
        break;
      }

      default:
        logger.info(`Stripe webhook event unhandled: ${event.type}`);
    }

    await StripeProcessedEvent.updateOne({ eventId: event.id }, { $set: { status: 'processed' } });

    res.status(200).json({ received: true });
  } catch (processErr: any) {
    logger.error(`Error processing Stripe webhook event ${event.id}:`, processErr);
    // Release the claim so Stripe's retry can process the event again.
    await StripeProcessedEvent.deleteOne({ eventId: event.id, status: 'processing' }).catch(() => undefined);
    res.status(500).json({ error: 'Internal server error processing webhook event' });
  }
});
