import Stripe from 'stripe';
import { config } from '../config';
import { Errors } from '../middleware/errorHandler';

const stripe = config.STRIPE_SECRET_KEY
  ? new Stripe(config.STRIPE_SECRET_KEY, { apiVersion: '2026-03-25.dahlia' })
  : undefined;

const planPriceMap: Record<'basic' | 'growth' | 'pro' | 'agency', string | undefined> = {
  basic:  config.STRIPE_PRICE_BASIC,
  growth: config.STRIPE_PRICE_GROWTH,
  pro:    config.STRIPE_PRICE_PRO,
  agency: config.STRIPE_PRICE_AGENCY,
};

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
    plan: 'basic' | 'growth' | 'pro' | 'agency';
    /** Locations beyond the plan's included ones (billed per unit when STRIPE_PRICE_EXTRA_LOCATION is set). */
    extraLocations?: number;
    successUrl?: string;
    cancelUrl?: string;
  }) {
    const stripeClient = this.ensureStripe();
    const priceId = planPriceMap[data.plan];
    if (!priceId || priceId.includes('id_here')) {
      throw Errors.ServiceUnavailable(`Stripe price ID is not configured for plan: ${data.plan}`);
    }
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
          trial_period_days: 7,
          metadata: {
            userId: data.userId,
            clinicId: data.clinicId || '',
            plan: data.plan,
          },
        },
        line_items: [{ price: priceId, quantity: 1 }, ...(data.extraLocations && config.STRIPE_PRICE_EXTRA_LOCATION ? [{ price: config.STRIPE_PRICE_EXTRA_LOCATION, quantity: data.extraLocations }] : [])],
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

  async changeSubscriptionPlan(
    subscriptionId: string,
    plan: 'basic' | 'growth' | 'pro' | 'agency',
    idempotencyKey: string
  ) {
    const stripeClient = this.ensureStripe();
    const priceId = planPriceMap[plan];
    if (!priceId || priceId.includes('id_here')) {
      throw Errors.ServiceUnavailable(`Stripe price ID is not configured for plan: ${plan}`);
    }
    const subscription = await stripeClient.subscriptions.retrieve(subscriptionId);
    // The plan item is the one that is not the extra-location add-on.
    const item = subscription.items?.data?.find((i: { price?: { id?: string } }) => i.price?.id !== config.STRIPE_PRICE_EXTRA_LOCATION) || subscription.items?.data?.[0];
    if (!item?.id) throw Errors.BadRequest('Stripe subscription has no billable item');
    return stripeClient.subscriptions.update(subscriptionId, {
      items: [{ id: item.id, price: priceId, quantity: 1 }],
      proration_behavior: 'create_prorations',
      metadata: { ...subscription.metadata, plan },
    }, { idempotencyKey });
  }

  /**
   * Keep the per-location add-on quantity equal to the clinic's extra locations (M5.1). Adds, updates or removes
   * the add-on item; prorated. No-op when no add-on price is configured.
   */
  async syncExtraLocations(subscriptionId: string, quantity: number) {
    const addOn = config.STRIPE_PRICE_EXTRA_LOCATION;
    if (!addOn) return null;
    const stripeClient = this.ensureStripe();
    const subscription = await stripeClient.subscriptions.retrieve(subscriptionId);
    const item = subscription.items?.data?.find((i: { price?: { id?: string }; id: string; quantity?: number }) => i.price?.id === addOn);
    if (!item && quantity <= 0) return subscription;
    if (item && item.quantity === quantity) return subscription;
    const items = item ? (quantity > 0 ? [{ id: item.id, quantity }] : [{ id: item.id, deleted: true }]) : [{ price: addOn, quantity }];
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
