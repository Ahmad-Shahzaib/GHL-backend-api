import { Router, Request, Response } from 'express';
import { Types } from 'mongoose';
import { authenticate, requireRole } from '../middleware/auth';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { paymentService } from '../services/paymentService';
import { Clinic } from '../models/tenancy/Clinic';
import { Subscription } from '../models/finance/Subscription';
import { AuditEvent } from '../models';
import { User } from '../models/User';
import { logger } from '../utils/logger';
import { ServiceInvoice } from '../models/finance/ServiceInvoice';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { resolvePlanFromStripe } from './stripeWebhook.routes';
import { accessState, graceEndsAt, priceSummary, syncLocationBilling, usageFor } from '../services/billing/billingService';
import { extraLocations, planFor, publicPlan } from '../services/billing/plans';
import { checkoutPricing, publicPlans } from '../services/billing/planService';

const router = Router();

const invoiceSchema = z.object({
  currency: z.string().length(3).transform(value => value.toUpperCase()).optional(),
  dueDays: z.coerce.number().int().min(1).max(90).default(30),
  description: z.string().trim().max(500).optional(),
  footer: z.string().trim().max(500).optional(),
  lineItems: z.array(z.object({
    description: z.string().trim().min(1).max(500),
    quantity: z.coerce.number().int().min(1).max(10000).default(1),
    unitAmountCents: z.coerce.number().int().min(1).max(100_000_000),
    taxCode: z.string().regex(/^txcd_\d+$/).optional(),
  })).min(1).max(100),
});

router.use(authenticate, requireRole('owner', 'superadmin'));

/** GET /api/billing/plans — the catalog shown on the plans page. */
router.get('/plans', asyncHandler(async (_req: Request, res: Response) => {
  res.json({ success: true, data: publicPlans() });
}));

/**
 * GET /api/billing/status
 * Public status info for the authenticated clinic
 */
router.get(
  '/status',
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.clinicId) {
      throw Errors.Unauthorized('Clinic context required');
    }

    const clinic = await Clinic.findById(req.user.clinicId);
    if (!clinic) throw Errors.NotFound('Clinic not found');

    const now = new Date();
    const usage = await usageFor(String(clinic._id), now);
    const state = accessState(clinic, now);
    let trialDaysLeft = 0;
    if (clinic.subscriptionStatus === 'trialing' && clinic.trialEndsAt) {
      const diffMs = new Date(clinic.trialEndsAt).getTime() - now.getTime();
      trialDaysLeft = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
    }

    const isPaused =
      clinic.subscriptionStatus === 'paused' ||
      clinic.subscriptionStatus === 'past_due' ||
      clinic.subscriptionStatus === 'unpaid' ||
      (clinic.subscriptionStatus === 'trialing' && clinic.trialEndsAt && now > new Date(clinic.trialEndsAt));

    const isCanceled = clinic.subscriptionStatus === 'canceled';
    const sub = await Subscription.findOne({ clinicId: clinic._id }).select('cancelAtPeriodEnd currentPeriodEndsAt currentPeriodStartsAt createdAt').lean() as { cancelAtPeriodEnd?: boolean; currentPeriodEndsAt?: Date | null; currentPeriodStartsAt?: Date | null; createdAt?: Date } | null;

    res.json({
      success: true,
      data: {
        subscriptionStatus: clinic.subscriptionStatus,
        plan: clinic.plan,
        trialEndsAt: clinic.trialEndsAt,
        trialDaysLeft,
        isTrialing: clinic.subscriptionStatus === 'trialing',
        isActive: clinic.subscriptionStatus === 'active',
        isPaused,
        isCanceled,
        planDetails: publicPlan(planFor(clinic.plan)),
        price: priceSummary(clinic.plan, usage.locations),
        usage,
        graceEndsAt: graceEndsAt(clinic.paymentFailedAt),
        warning: state.allowed ? state.warning : state.message,
        hasStripeCustomer: Boolean(clinic.stripeCustomerId),
        hasStripeSubscription: Boolean(clinic.stripeSubscriptionId),
        cancelAtPeriodEnd: Boolean(sub?.cancelAtPeriodEnd),
        // When this clinic joined, and when its current paid period began (Stripe). Both may be null for older or manually set accounts.
        startedAt: sub?.createdAt ?? (clinic as unknown as { createdAt?: Date }).createdAt ?? null,
        periodStartsAt: clinic.stripeSubscriptionId ? sub?.currentPeriodStartsAt ?? null : null,
        renewsAt: clinic.stripeSubscriptionId ? sub?.currentPeriodEndsAt ?? null : null,
        stripeCustomerId: clinic.stripeCustomerId,
      },
    });
  })
);

/**
 * POST /api/billing/cancel — stop the plan. A Stripe subscription runs to the end of the paid period and then ends;
 * a trial or comped clinic with no Stripe subscription ends straight away. Body: { confirm: true }.
 */
router.post('/cancel', asyncHandler(async (req: Request, res: Response) => {
  if (!req.user?.clinicId) throw Errors.Unauthorized('Clinic context required');
  if (req.body?.confirm !== true) throw Errors.BadRequest('Confirm the cancellation');
  const clinic = await Clinic.findById(req.user.clinicId);
  if (!clinic) throw Errors.NotFound('Clinic not found');
  if (clinic.subscriptionStatus === 'canceled') throw Errors.BadRequest('This plan is already cancelled');
  let endsAt: Date | null = null;
  if (clinic.stripeSubscriptionId) {
    if (!paymentService.isConfigured()) throw Errors.BadRequest('Billing is not available right now');
    const stripeSub = await paymentService.setCancelAtPeriodEnd(clinic.stripeSubscriptionId, true) as { current_period_end?: number };
    endsAt = stripeSub.current_period_end ? new Date(stripeSub.current_period_end * 1000) : null;
    await Subscription.updateOne({ clinicId: clinic._id }, { $set: { cancelAtPeriodEnd: true } });
  } else {
    clinic.subscriptionStatus = 'canceled';
    await clinic.save();
    await Subscription.updateOne({ clinicId: clinic._id }, { $set: { status: 'canceled', canceledAt: new Date() } });
  }
  await AuditEvent.create({ clinicId: clinic._id, actorUserId: new Types.ObjectId(req.user.id), action: 'billing.plan_canceled', entityType: 'Clinic', entityId: clinic._id, metadata: { actorEmail: req.user.email, endsAt, ip: req.ip } }).catch(() => undefined);
  res.json({ success: true, data: { canceled: true, endsAt, immediate: !clinic.stripeSubscriptionId } });
}));

/** POST /api/billing/resume — undo a cancellation that has not taken effect yet (Stripe subscriptions only). */
router.post('/resume', asyncHandler(async (req: Request, res: Response) => {
  if (!req.user?.clinicId) throw Errors.Unauthorized('Clinic context required');
  const clinic = await Clinic.findById(req.user.clinicId);
  if (!clinic?.stripeSubscriptionId) throw Errors.BadRequest('There is no active subscription to resume. Choose a plan instead.');
  if (!paymentService.isConfigured()) throw Errors.BadRequest('Billing is not available right now');
  await paymentService.setCancelAtPeriodEnd(clinic.stripeSubscriptionId, false);
  await Subscription.updateOne({ clinicId: clinic._id }, { $set: { cancelAtPeriodEnd: false } });
  await AuditEvent.create({ clinicId: clinic._id, actorUserId: new Types.ObjectId(req.user.id), action: 'billing.plan_resumed', entityType: 'Clinic', entityId: clinic._id, metadata: { actorEmail: req.user.email, ip: req.ip } }).catch(() => undefined);
  res.json({ success: true, data: { resumed: true } });
}));

/**
 * POST /api/billing/portal
 * Generates a Stripe Customer Portal link so clinics can update card, change plans, or cancel.
 */
router.post(
  '/portal',
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.clinicId) {
      throw Errors.Unauthorized('Clinic context required');
    }

    const clinic = await Clinic.findById(req.user.clinicId);
    if (!clinic) throw Errors.NotFound('Clinic not found');

    let customerId = clinic.stripeCustomerId;
    const user = req.user.id ? await User.findById(req.user.id) : null;
    if (!customerId && user) {
      customerId = user.stripeCustomerId || null;
    }

    if (!customerId && user && paymentService.isConfigured()) {
      try {
        const customer = await paymentService.createCustomer({
          email: user.email,
          name: clinic.name || user.fullName,
          phone: clinic.phone || user.phone,
          metadata: { clinicId: clinic._id.toString(), userId: user._id.toString() },
        });
        customerId = customer.id;
        clinic.stripeCustomerId = customerId;
        user.stripeCustomerId = customerId;
        await Promise.all([clinic.save(), user.save()]);
      } catch (err: any) {
        logger.warn('Failed to auto-create customer for portal:', err?.message);
      }
    }

    if (!customerId) {
      throw Errors.BadRequest(
        'No Stripe customer account found for this clinic. Please start checkout first.'
      );
    }

    const returnUrl = req.body.returnUrl || `${process.env.FRONTEND_URL || 'http://localhost:3000'}/dashboard`;

    try {
      const session = await paymentService.createCustomerPortalSession(customerId, returnUrl);
      res.json({
        success: true,
        data: { url: session.url },
      });
    } catch (err: any) {
      logger.error('Failed to create customer portal session:', err);
      throw Errors.BadRequest(err?.message || 'Could not create billing portal session');
    }
  })
);

/**
 * POST /api/billing/checkout
 * Generates a Stripe Checkout session for the authenticated clinic to subscribe.
 */
router.post(
  '/checkout',
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.clinicId || !req.user.id) {
      throw Errors.Unauthorized('Clinic context required');
    }

    const plan = String(req.body.plan || '');
    // Validates that the plan exists, is active and is offered for self-service; creates its Stripe prices if needed.
    const pricing = await checkoutPricing(plan);

    const clinic = await Clinic.findById(req.user.clinicId);
    if (!clinic) throw Errors.NotFound('Clinic not found');

    const user = await User.findById(req.user.id);
    if (!user) throw Errors.NotFound('User not found');

    if (clinic.stripeSubscriptionId) {
      const idempotencyKey = String(req.headers['idempotency-key'] || randomUUID()).slice(0, 200);
      const subscription = await paymentService.changeSubscriptionPlan(
        clinic.stripeSubscriptionId,
        plan,
        pricing.priceId,
        `plan-change:${clinic._id}:${plan}:${idempotencyKey}`
      );
      clinic.plan = plan;
      await clinic.save();
      // The new plan includes a different number of locations: re-bill the add-on.
      await syncLocationBilling(String(clinic._id));
      return res.json({
        success: true,
        data: { action: 'updated', plan, subscriptionId: subscription.id },
      });
    }

    let customerId = clinic.stripeCustomerId || user.stripeCustomerId;
    if (!customerId) {
      const customer = await paymentService.createCustomer({
        email: user.email,
        name: clinic.name || user.fullName,
        phone: clinic.phone || user.phone,
        metadata: { clinicId: clinic._id.toString(), userId: user._id.toString() },
      });
      customerId = customer.id;
      clinic.stripeCustomerId = customerId;
      user.stripeCustomerId = customerId;
      await Promise.all([clinic.save(), user.save()]);
    }

    const successUrl = `${process.env.FRONTEND_URL || 'http://localhost:3000'}/dashboard?session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = `${process.env.FRONTEND_URL || 'http://localhost:3000'}/billing?canceled=true`;

    try {
      const session = await paymentService.createCheckoutSession({
        customerId: customerId!,
        userId: user._id.toString(),
        clinicId: clinic._id.toString(),
        plan,
        priceId: pricing.priceId,
        extraPriceId: pricing.extraPriceId,
        trialDays: pricing.trialDays,
        extraLocations: extraLocations(pricing.plan, (await usageFor(String(clinic._id))).locations),
        successUrl,
        cancelUrl,
      });

      return res.json({
        success: true,
        data: { url: session.url, sessionId: session.id },
      });
    } catch (err: any) {
      logger.error('Failed to create checkout session:', err);
      throw Errors.BadRequest(err?.message || 'Could not create Stripe checkout session');
    }
  })
);

/** GET /api/billing/subscription-invoices — the clinic's own Stripe subscription invoices (receipts). */
router.get('/subscription-invoices', asyncHandler(async (req: Request, res: Response) => {
  const clinic = await Clinic.findById(req.user!.clinicId).select('stripeCustomerId').lean();
  if (!clinic?.stripeCustomerId || !paymentService.isConfigured()) { res.json({ success: true, data: [] }); return; }
  const list = await paymentService.listInvoices(clinic.stripeCustomerId, 24);
  res.json({ success: true, data: list.data.map((i: any) => ({ id: i.id, number: i.number, status: i.status, totalCents: i.total, currency: String(i.currency || 'usd').toUpperCase(), created: new Date(i.created * 1000), periodEnd: i.period_end ? new Date(i.period_end * 1000) : null, hostedInvoiceUrl: i.hosted_invoice_url || null, pdf: i.invoice_pdf || null })) });
}));

/**
 * GET /api/billing/invoices
 * Returns tenant-scoped service invoices without exposing another clinic's records.
 */
router.get(
  '/invoices',
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.clinicId) throw Errors.Unauthorized('Clinic context required');
    const invoices = await ServiceInvoice.find({ clinicId: req.user.clinicId })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json({ success: true, data: invoices });
  })
);

/**
 * POST /api/billing/invoices
 * Creates and emails a tax-aware Stripe invoice with a Hosted Invoice Page.
 */
router.post(
  '/invoices',
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.clinicId || !req.user.id) throw Errors.Unauthorized('Clinic context required');
    const parsed = invoiceSchema.safeParse(req.body);
    if (!parsed.success) {
      throw Errors.BadRequest(parsed.error.issues.map(issue => issue.message).join('; '));
    }

    const clinic = await Clinic.findById(req.user.clinicId);
    if (!clinic) throw Errors.NotFound('Clinic not found');
    const owner = await User.findById(req.user.id);
    if (!owner) throw Errors.NotFound('User not found');

    let customerId = clinic.stripeCustomerId || owner.stripeCustomerId;
    if (!customerId) {
      const customer = await paymentService.createCustomer({
        email: owner.email,
        name: clinic.name || owner.fullName,
        phone: clinic.phone || owner.phone,
        metadata: { clinicId: clinic._id.toString(), userId: owner._id.toString() },
      });
      customerId = customer.id;
      clinic.stripeCustomerId = customerId;
      owner.stripeCustomerId = customerId;
      await Promise.all([clinic.save(), owner.save()]);
    }

    if (!customerId) throw Errors.ServiceUnavailable('Unable to establish Stripe customer');
    const billingCustomerId = customerId;

    const idempotencyKey = String(req.headers['idempotency-key'] || randomUUID()).slice(0, 200);
    const stripeInvoice = await paymentService.createAndSendInvoice({
      customerId: billingCustomerId,
      clinicId: clinic._id.toString(),
      createdByUserId: owner._id.toString(),
      currency: parsed.data.currency || clinic.currency,
      dueDays: parsed.data.dueDays,
      description: parsed.data.description,
      footer: parsed.data.footer,
      idempotencyKey,
      lineItems: parsed.data.lineItems,
    });

    const record = await ServiceInvoice.findOneAndUpdate(
      { clinicId: clinic._id, stripeInvoiceId: stripeInvoice.id },
      {
        clinicId: clinic._id,
        createdByUserId: owner._id,
        stripeCustomerId: billingCustomerId,
        stripeInvoiceId: stripeInvoice.id,
        number: stripeInvoice.number || null,
        status: stripeInvoice.status === 'paid' ? 'paid' : 'open',
        currency: stripeInvoice.currency.toUpperCase(),
        subtotalCents: stripeInvoice.subtotal,
        taxCents: stripeInvoice.total_taxes?.reduce((sum: number, tax: { amount: number }) => sum + tax.amount, 0) || 0,
        totalCents: stripeInvoice.total,
        amountPaidCents: stripeInvoice.amount_paid,
        hostedInvoiceUrl: stripeInvoice.hosted_invoice_url || null,
        invoicePdf: stripeInvoice.invoice_pdf || null,
        dueAt: stripeInvoice.due_date ? new Date(stripeInvoice.due_date * 1000) : null,
        paidAt: stripeInvoice.status_transitions?.paid_at ? new Date(stripeInvoice.status_transitions.paid_at * 1000) : null,
        lastError: null,
      },
      { upsert: true, new: true, runValidators: true }
    );

    res.status(201).json({ success: true, data: record });
  })
);

/**
 * POST /api/billing/refresh
 * Re-checks Stripe subscription status and updates clinic record
 */
router.post(
  '/refresh',
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.user?.clinicId) {
      throw Errors.Unauthorized('Clinic context required');
    }

    const clinic = await Clinic.findById(req.user.clinicId);
    if (!clinic) throw Errors.NotFound('Clinic not found');

    if (!clinic.stripeSubscriptionId) {
      return res.json({
        success: true,
        data: { status: clinic.subscriptionStatus, refreshed: false },
      });
    }

    try {
      const sub = await paymentService.retrieveSubscription(clinic.stripeSubscriptionId);
      let newStatus: 'trialing' | 'active' | 'paused' | 'past_due' | 'canceled' | 'unpaid' = clinic.subscriptionStatus;

      if (sub.status === 'active') newStatus = 'active';
      else if (sub.status === 'trialing') newStatus = 'trialing';
      else if (sub.status === 'past_due') newStatus = 'past_due';
      else if (sub.status === 'unpaid') newStatus = 'paused';
      else if (sub.status === 'canceled') newStatus = 'canceled';

      const plan = resolvePlanFromStripe(sub);
      clinic.plan = plan;
      clinic.subscriptionStatus = newStatus;
      if (sub.trial_end) clinic.trialEndsAt = new Date(sub.trial_end * 1000);
      await clinic.save();

      return res.json({
        success: true,
        data: {
          subscriptionStatus: clinic.subscriptionStatus,
          plan: clinic.plan,
          refreshed: true,
        },
      });
    } catch (err: any) {
      logger.warn('Failed to refresh Stripe subscription:', err?.message);
      return res.json({
        success: true,
        data: { subscriptionStatus: clinic.subscriptionStatus, refreshed: false },
      });
    }
  })
);

export default router;
