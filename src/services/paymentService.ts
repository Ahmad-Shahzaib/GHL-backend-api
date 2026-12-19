import Stripe from 'stripe';
import { config } from '../config';
import { Errors } from '../middleware/errorHandler';

const stripe = config.STRIPE_SECRET_KEY
  ? new Stripe(config.STRIPE_SECRET_KEY, { apiVersion: '2026-03-25.dahlia' })
  : undefined;

class PaymentService {
  isConfigured(): boolean {
    const key = config.STRIPE_SECRET_KEY || '';
    return Boolean(key && !key.includes('xxxxxxxx') && (key.startsWith('sk_test_') || key.startsWith('sk_live_')));
  }

  private ensureStripe(): any {
    if (!stripe || !this.isConfigured()) {
      throw Errors.ServiceUnavailable('Stripe is not configured for payments. Please configure a valid STRIPE_SECRET_KEY.');
    }
    return stripe;
  }

  async retrieveCustomer(customerId: string) {
    const stripeClient = this.ensureStripe();
    try {
      const customer = await stripeClient.customers.retrieve(customerId);
      if (customer.deleted) throw Errors.NotFound('Stripe customer not found');
      return customer;
    } catch (error: any) {
      if (error instanceof Error && error.message.includes('not found')) throw Errors.NotFound('Stripe customer not found');
      if (error?.type === 'StripeInvalidRequestError') throw Errors.NotFound('Stripe customer not found');
      throw Errors.BadRequest(error?.message || 'Failed to retrieve Stripe customer');
    }
  }

  async createCustomer(data: { email: string; name: string; phone?: string; metadata?: Record<string, string> }) {
    const stripeClient = this.ensureStripe();
    try {
      return await stripeClient.customers.create({
        email: data.email,
        name: data.name,
        phone: data.phone,
        metadata: data.metadata || {},
      });
    } catch (error: any) {
      throw Errors.BadRequest(error?.message || 'Failed to create Stripe customer');
    }
  }

  async createCheckoutSession(data: {
    customerId: string;
    userId: string;
    clinicId?: string;
    /** Plan key, stored in metadata so webhooks know which plan was bought. */
    plan: string;
    /** Stripe Price of the plan (from planService.ensureStripePrices). */
    priceId: string;
    /** Per-location add-on Price, with how many extra locations to bill. */
    extraPriceId?: string | null;
    extraLocations?: number;
    /** Free-trial days from the plan; 0 starts billing at once. */
    trialDays: number;
    successUrl?: string;
    cancelUrl?: string;
  }) {
    const stripeClient = this.ensureStripe();
    try {
      return await stripeClient.checkout.sessions.create({
        customer:             data.customerId,
        client_reference_id:  data.userId,
        payment_method_types: ['card'],
        payment_method_collection: 'always',
        billing_address_collection: 'required',
        customer_update: { address: 'auto', name: 'auto' },
        tax_id_collection: { enabled: true },
        automatic_tax: { enabled: config.STRIPE_TAX_ENABLED },
        allow_promotion_codes: true,
        subscription_data: {
          ...(data.trialDays > 0 ? { trial_period_days: data.trialDays } : {}),
          metadata: {
            userId: data.userId,
            clinicId: data.clinicId || '',
            plan: data.plan,
          },
        },
        line_items: [{ price: data.priceId, quantity: 1 }, ...(data.extraLocations && data.extraPriceId ? [{ price: data.extraPriceId, quantity: data.extraLocations }] : [])],
        mode:        'subscription',
        success_url: data.successUrl || config.STRIPE_SUCCESS_URL,
        cancel_url:  data.cancelUrl || config.STRIPE_CANCEL_URL,
        metadata: {
          userId: data.userId,
          clinicId: data.clinicId || '',
          plan: data.plan,
        },
      });
    } catch (error: any) {
      throw Errors.BadRequest(error?.message || 'Failed to create Stripe checkout session');
    }
  }

  /**
   * Make sure Stripe has a Product and recurring Prices matching a plan's current amounts. A price is only created when
   * the amount differs from the one already recorded; the replaced price is archived (existing subscribers keep paying
   * the amount they signed up for). Returns the updated Stripe block to store on the plan.
   */
  async ensurePlanPrices(plan: {
    key: string; name: string; description?: string; monthlyCents: number; extraLocationCents: number;
    stripe?: { productId?: string | null; priceId?: string | null; priceCents?: number | null; extraPriceId?: string | null; extraPriceCents?: number | null };
  }) {
    const stripeClient = this.ensureStripe();
    const cur = plan.stripe || {};
    let productId = cur.productId || null;
    let priceId = cur.priceId || null;
    let priceCents = cur.priceCents ?? null;
    let extraPriceId = cur.extraPriceId || null;
    let extraPriceCents = cur.extraPriceCents ?? null;
    try {
      if (plan.monthlyCents > 0) {
        if (!productId) {
          const product = await stripeClient.products.create({ name: plan.name, description: plan.description || undefined, metadata: { adgenix_plan: plan.key } });
          productId = product.id;
        } else {
          await stripeClient.products.update(productId, { name: plan.name, description: plan.description || undefined }).catch(() => undefined);
        }
        if (!priceId || priceCents !== plan.monthlyCents) {
          const created = await stripeClient.prices.create({ product: productId, currency: 'usd', unit_amount: plan.monthlyCents, recurring: { interval: 'month' }, metadata: { adgenix_plan: plan.key, adgenix_kind: 'plan' } });
          if (priceId) await stripeClient.prices.update(priceId, { active: false }).catch(() => undefined);
          priceId = created.id;
          priceCents = plan.monthlyCents;
        }
      }
      if (plan.extraLocationCents > 0) {
        if (!extraPriceId || extraPriceCents !== plan.extraLocationCents) {
          const created = await stripeClient.prices.create({ currency: 'usd', unit_amount: plan.extraLocationCents, recurring: { interval: 'month' }, product_data: { name: `Extra location (${plan.name})` }, metadata: { adgenix_plan: plan.key, adgenix_kind: 'extra_location' } });
          if (extraPriceId) await stripeClient.prices.update(extraPriceId, { active: false }).catch(() => undefined);
          extraPriceId = created.id;
          extraPriceCents = plan.extraLocationCents;
        }
      } else {
        extraPriceId = null;
        extraPriceCents = null;
      }
    } catch (error: any) {
      throw Errors.BadRequest(error?.message || 'Failed to create the Stripe price for this plan');
    }
    return { productId, priceId, priceCents, extraPriceId, extraPriceCents };
  }

  async createAndSendInvoice(data: {
    customerId: string;
    clinicId: string;
    createdByUserId: string;
    currency: string;
    dueDays: number;
    description?: string;
    footer?: string;
    idempotencyKey: string;
    lineItems: Array<{ description: string; quantity: number; unitAmountCents: number; taxCode?: string }>;
  }) {
    const stripeClient = this.ensureStripe();
    const metadata = { clinicId: data.clinicId, createdByUserId: data.createdByUserId };
    try {
      const invoice = await stripeClient.invoices.create({
        customer: data.customerId,
        collection_method: 'send_invoice',
        days_until_due: data.dueDays,
        auto_advance: false,
        automatic_tax: { enabled: config.STRIPE_TAX_ENABLED },
        description: data.description,
        footer: data.footer,
        metadata,
      }, { idempotencyKey: `${data.idempotencyKey}:invoice` });

      for (let index = 0; index < data.lineItems.length; index += 1) {
        const item = data.lineItems[index];
        await stripeClient.invoiceItems.create({
          customer: data.customerId,
          invoice: invoice.id,
          currency: data.currency.toLowerCase(),
          quantity: item.quantity,
          unit_amount_decimal: String(item.unitAmountCents),
          description: item.description,
          tax_code: item.taxCode || config.STRIPE_DEFAULT_TAX_CODE,
          metadata,
        }, { idempotencyKey: `${data.idempotencyKey}:item:${index}` });
      }

      const finalized = await stripeClient.invoices.finalizeInvoice(invoice.id, { auto_advance: false }, {
        idempotencyKey: `${data.idempotencyKey}:finalize`,
      });
      return await stripeClient.invoices.sendInvoice(finalized.id, {}, {
        idempotencyKey: `${data.idempotencyKey}:send`,
      });
    } catch (error: any) {
      throw Errors.BadRequest(error?.message || 'Failed to create and send Stripe invoice');
    }
  }

  async listInvoices(customerId: string, limit = 25) {
    return this.ensureStripe().invoices.list({ customer: customerId, limit });
  }

  async retrieveSession(sessionId: string) {
    const stripeClient = this.ensureStripe();
    return stripeClient.checkout.sessions.retrieve(sessionId, { expand: ['customer', 'subscription'] });
  }

  async retrieveSubscription(subscriptionId: string) {
    const stripeClient = this.ensureStripe();
    return stripeClient.subscriptions.retrieve(subscriptionId);
  }

  /** A subscription item is the per-location add-on when its price is tagged so (or is the legacy env add-on). */
  private isAddOnItem(i: { price?: { id?: string; metadata?: Record<string, string> } }): boolean {
    return i.price?.metadata?.adgenix_kind === 'extra_location' || (Boolean(config.STRIPE_PRICE_EXTRA_LOCATION) && i.price?.id === config.STRIPE_PRICE_EXTRA_LOCATION);
  }

  async changeSubscriptionPlan(
    subscriptionId: string,
    plan: string,
    priceId: string,
    idempotencyKey: string
  ) {
    const stripeClient = this.ensureStripe();
    const subscription = await stripeClient.subscriptions.retrieve(subscriptionId);
    // The plan item is the one that is not the extra-location add-on.
    const item = subscription.items?.data?.find((i: any) => !this.isAddOnItem(i)) || subscription.items?.data?.[0];
    if (!item?.id) throw Errors.BadRequest('Stripe subscription has no billable item');
    return stripeClient.subscriptions.update(subscriptionId, {
      items: [{ id: item.id, price: priceId, quantity: 1 }],
      proration_behavior: 'create_prorations',
      metadata: { ...subscription.metadata, plan },
    }, { idempotencyKey });
  }

  /**
   * Keep the per-location add-on quantity equal to the clinic's extra locations. Adds, updates, swaps (when the plan's
   * add-on price changed) or removes the add-on item; prorated. `addOnPriceId` is null when the plan has no extra-location fee.
   */
  async syncExtraLocations(subscriptionId: string, addOnPriceId: string | null, quantity: number) {
    const stripeClient = this.ensureStripe();
    const subscription = await stripeClient.subscriptions.retrieve(subscriptionId);
    const item = subscription.items?.data?.find((i: any) => this.isAddOnItem(i));
    const want = addOnPriceId ? quantity : 0;
    if (!item && want <= 0) return subscription;
    if (item && item.price?.id === addOnPriceId && item.quantity === want) return subscription;
    let items: Array<Record<string, unknown>>;
    if (!item) items = [{ price: addOnPriceId, quantity: want }];
    else if (want <= 0) items = [{ id: item.id, deleted: true }];
    else if (item.price?.id === addOnPriceId) items = [{ id: item.id, quantity: want }];
    else items = [{ id: item.id, deleted: true }, { price: addOnPriceId, quantity: want }];
    return stripeClient.subscriptions.update(subscriptionId, { items, proration_behavior: 'create_prorations' });
  }

  /** Stop renewing at the end of the paid period (account deletion), or undo that. */
  async setCancelAtPeriodEnd(subscriptionId: string, cancel: boolean) {
    return this.ensureStripe().subscriptions.update(subscriptionId, { cancel_at_period_end: cancel });
  }

  async createCustomerPortalSession(customerId: string, returnUrl?: string) {
    const stripeClient = this.ensureStripe();
    return stripeClient.billingPortal.sessions.create({
      customer: customerId,
      return_url: returnUrl || `${config.FRONTEND_URL}/billing`,
    });
  }

  constructWebhookEvent(payload: Buffer | string, signature: string, secret?: string) {
    const stripeClient = this.ensureStripe();
    const webhookSecret = secret || process.env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) {
      throw Errors.ServiceUnavailable('Stripe webhook secret is not configured');
    }
    return stripeClient.webhooks.constructEvent(payload, signature, webhookSecret);
  }
}

export const paymentService = new PaymentService();
