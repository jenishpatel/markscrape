import Stripe from "stripe";
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";

/**
 * Supported subscription plans and their configurations
 */
export type SubscriptionTier = "starter" | "growth" | "scale";

export interface TierConfig {
  id: SubscriptionTier;
  name: string;
  amount: number; // in cents USD
  currency: string;
  interval: "month";
  requestsPerMonth: number;
  description: string;
}

export const SUBSCRIPTION_TIERS: Record<SubscriptionTier, TierConfig> = {
  starter: {
    id: "starter",
    name: "Starter",
    amount: 2900, // $29.00/mo
    currency: "usd",
    interval: "month",
    requestsPerMonth: 15000,
    description: "Starter plan: Up to 15,000 scrape requests per month",
  },
  growth: {
    id: "growth",
    name: "Growth",
    amount: 7900, // $79.00/mo
    currency: "usd",
    interval: "month",
    requestsPerMonth: 50000,
    description: "Growth plan: Up to 50,000 scrape requests per month with priority queue",
  },
  scale: {
    id: "scale",
    name: "Scale",
    amount: 19900, // $199.00/mo
    currency: "usd",
    interval: "month",
    requestsPerMonth: 200000,
    description: "Scale plan: Up to 200,000 scrape requests per month with dedicated concurrency",
  },
};

/**
 * Normalizes input tier string to SubscriptionTier enum
 */
export function normalizeTier(tierInput: string): SubscriptionTier {
  const normalized = (tierInput || "").trim().toLowerCase();
  if (normalized === "starter" || normalized === "growth" || normalized === "scale") {
    return normalized as SubscriptionTier;
  }
  throw new Error(
    `Invalid subscription tier: "${tierInput}". Valid tiers are: starter ($29/mo), growth ($79/mo), scale ($199/mo).`
  );
}

/**
 * Stripe Client configuration
 */
let stripeInstance: Stripe | null = null;

export function getStripeClient(apiKey?: string): Stripe {
  if (apiKey) {
    return new Stripe(apiKey, {
      apiVersion: "2025-02-24.acacia" as any,
    });
  }
  if (!stripeInstance) {
    const key = process.env.STRIPE_SECRET_KEY || "sk_test_placeholder_markscrape";
    stripeInstance = new Stripe(key, {
      apiVersion: "2025-02-24.acacia" as any,
    });
  }
  return stripeInstance;
}

export function setStripeClient(client: Stripe): void {
  stripeInstance = client;
}

/**
 * Options for creating a checkout session
 */
export interface CreateCheckoutSessionOptions {
  tier: SubscriptionTier | string;
  customerEmail?: string;
  customerId?: string;
  successUrl?: string;
  cancelUrl?: string;
  clientReferenceId?: string;
  metadata?: Record<string, string>;
  stripe?: Stripe;
}

export interface CheckoutSessionResult {
  sessionId: string;
  url: string | null;
  tier: SubscriptionTier;
  amount: number;
  currency: string;
  customerEmail?: string | null;
}

/**
 * Creates a Stripe Checkout Session for subscription
 */
export async function createCheckoutSession(
  options: CreateCheckoutSessionOptions
): Promise<CheckoutSessionResult> {
  const tier = normalizeTier(options.tier);
  const tierConfig = SUBSCRIPTION_TIERS[tier];
  const stripe = options.stripe || getStripeClient();

  const baseUrl = process.env.APP_BASE_URL || "http://localhost:3001";
  const successUrl = options.successUrl || `${baseUrl}/billing/success?session_id={CHECKOUT_SESSION_ID}`;
  const cancelUrl = options.cancelUrl || `${baseUrl}/billing/cancel`;

  const sessionParams: Stripe.Checkout.SessionCreateParams = {
    mode: "subscription",
    line_items: [
      {
        price_data: {
          currency: tierConfig.currency,
          product_data: {
            name: `MarkScrape ${tierConfig.name} Plan`,
            description: tierConfig.description,
            metadata: {
              tier: tierConfig.id,
              requestsPerMonth: String(tierConfig.requestsPerMonth),
            },
          },
          unit_amount: tierConfig.amount,
          recurring: {
            interval: tierConfig.interval,
          },
        },
        quantity: 1,
      },
    ],
    metadata: {
      tier: tierConfig.id,
      requestsPerMonth: String(tierConfig.requestsPerMonth),
      ...(options.metadata || {}),
    },
    success_url: successUrl,
    cancel_url: cancelUrl,
  };

  if (options.customerEmail) {
    sessionParams.customer_email = options.customerEmail;
  }
  if (options.customerId) {
    sessionParams.customer = options.customerId;
  }
  if (options.clientReferenceId) {
    sessionParams.client_reference_id = options.clientReferenceId;
  }

  const session = await stripe.checkout.sessions.create(sessionParams);

  return {
    sessionId: session.id,
    url: session.url,
    tier,
    amount: tierConfig.amount,
    currency: tierConfig.currency,
    customerEmail: session.customer_email || options.customerEmail || null,
  };
}

/**
 * Webhook event result structure
 */
export interface WebhookResult {
  success: boolean;
  received: boolean;
  eventType: string;
  action: "subscription_created" | "subscription_deleted" | "subscription_updated" | "ignored" | "error";
  data?: {
    customerId?: string | null;
    customerEmail?: string | null;
    subscriptionId?: string | null;
    tier?: SubscriptionTier | string | null;
    status?: string | null;
    [key: string]: any;
  };
  message?: string;
}

/**
 * Event listener callbacks for lifecycle events
 */
export type BillingEventListener = (payload: any) => Promise<void> | void;

const eventListeners: {
  "checkout.session.completed": BillingEventListener[];
  "customer.subscription.deleted": BillingEventListener[];
  [event: string]: BillingEventListener[];
} = {
  "checkout.session.completed": [],
  "customer.subscription.deleted": [],
};

export function onBillingEvent(
  event: "checkout.session.completed" | "customer.subscription.deleted" | string,
  listener: BillingEventListener
): () => void {
  if (!eventListeners[event]) {
    eventListeners[event] = [];
  }
  eventListeners[event].push(listener);
  return () => {
    const idx = eventListeners[event].indexOf(listener);
    if (idx !== -1) {
      eventListeners[event].splice(idx, 1);
    }
  };
}

/**
 * Verifies webhook signature or returns mock event if configured
 */
export function constructWebhookEvent(
  rawBody: string | Buffer,
  signature: string | string[] | undefined,
  webhookSecret?: string,
  stripe?: Stripe
): Stripe.Event {
  const secret = webhookSecret || process.env.STRIPE_WEBHOOK_SECRET;
  const client = stripe || getStripeClient();

  // If secret is set, ALWAYS require cryptographic Stripe signature verification
  if (secret) {
    if (!signature || typeof signature !== "string") {
      throw new Error("Missing stripe-signature header");
    }
    return client.webhooks.constructEvent(rawBody, signature, secret);
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error("STRIPE_WEBHOOK_SECRET is required in production");
  }

  // Fallback for local mock/test environments without active webhook secret
  if (typeof rawBody === "string") {
    try {
      return JSON.parse(rawBody) as Stripe.Event;
    } catch {
      throw new Error("Invalid webhook payload format");
    }
  } else if (Buffer.isBuffer(rawBody)) {
    try {
      return JSON.parse(rawBody.toString("utf-8")) as Stripe.Event;
    } catch {
      throw new Error("Invalid webhook payload format");
    }
  }

  throw new Error("Missing webhook signature or invalid payload");
}

/**
 * Handles Stripe webhook events with full payment lifecycle logic
 */
export async function handleWebhookEvent(event: Stripe.Event | any): Promise<WebhookResult> {
  const eventType = event.type;

  switch (eventType) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      const tier = session.metadata?.tier || "starter";
      const customerEmail = session.customer_details?.email || session.customer_email || null;
      const customerId = (typeof session.customer === "string" ? session.customer : session.customer?.id) || null;
      const subscriptionId =
        (typeof session.subscription === "string" ? session.subscription : session.subscription?.id) || null;

      const payload = {
        customerId,
        customerEmail,
        subscriptionId,
        tier,
        status: "active",
        clientReferenceId: session.client_reference_id || null,
        metadata: session.metadata,
      };

      // Notify registered listeners
      const listeners = eventListeners["checkout.session.completed"] || [];
      for (const listener of listeners) {
        try {
          await listener(payload);
        } catch (err) {
          console.error("[Billing] Listener error on checkout.session.completed:", err);
        }
      }

      return {
        success: true,
        received: true,
        eventType,
        action: "subscription_created",
        data: payload,
      };
    }

    case "customer.subscription.deleted": {
      const subscription = event.data.object as Stripe.Subscription;
      const customerId =
        typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id || null;
      const subscriptionId = subscription.id;
      const tier = subscription.metadata?.tier || null;

      const payload = {
        customerId,
        subscriptionId,
        tier,
        status: "canceled",
        canceledAt: subscription.canceled_at || Math.floor(Date.now() / 1000),
      };

      // Notify registered listeners
      const listeners = eventListeners["customer.subscription.deleted"] || [];
      for (const listener of listeners) {
        try {
          await listener(payload);
        } catch (err) {
          console.error("[Billing] Listener error on customer.subscription.deleted:", err);
        }
      }

      return {
        success: true,
        received: true,
        eventType,
        action: "subscription_deleted",
        data: payload,
      };
    }

    case "customer.subscription.updated": {
      const subscription = event.data.object as Stripe.Subscription;
      const customerId =
        typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id || null;
      const subscriptionId = subscription.id;
      const tier = subscription.metadata?.tier || null;

      const payload = {
        customerId,
        subscriptionId,
        tier,
        status: subscription.status,
      };

      return {
        success: true,
        received: true,
        eventType,
        action: "subscription_updated",
        data: payload,
      };
    }

    default: {
      return {
        success: true,
        received: true,
        eventType,
        action: "ignored",
        message: `Unhandled event type: ${eventType}`,
      };
    }
  }
}

/**
 * Fastify Plugin for Billing routes
 */
/**
 * Creates a Stripe Customer Portal session so customers can self-manage subscriptions
 */
export async function createBillingPortalSession(options: {
  customerId: string;
  returnUrl?: string;
  stripe?: Stripe;
}): Promise<{ url: string }> {
  const stripe = options.stripe || getStripeClient();
  const returnUrl = options.returnUrl || `${process.env.BASE_URL || "http://localhost:3001"}/#pricing`;

  try {
    const session = await stripe.billingPortal.sessions.create({
      customer: options.customerId,
      return_url: returnUrl,
    });
    return { url: session.url };
  } catch (err: any) {
    // If running in development with mock/unconfigured Stripe, return helpful dev mock URL
    if (process.env.NODE_ENV !== "production" && (!process.env.STRIPE_SECRET_KEY || process.env.STRIPE_SECRET_KEY.includes("placeholder"))) {
      return { url: `https://billing.stripe.com/p/session/test_mock_portal_${options.customerId}` };
    }
    throw err;
  }
}

export const billingPlugin: FastifyPluginAsync = async (server: FastifyInstance) => {
  // GET /v1/billing/plans - List available pricing tiers
  server.get("/v1/billing/plans", async (_request, reply) => {
    return reply.send({
      success: true,
      plans: Object.values(SUBSCRIPTION_TIERS).map((plan) => ({
        id: plan.id,
        name: plan.name,
        priceUsd: plan.amount / 100,
        interval: plan.interval,
        requestsPerMonth: plan.requestsPerMonth,
        description: plan.description,
      })),
    });
  });

  // POST /v1/billing/checkout - Create checkout session
  server.post<{
    Body: {
      tier: string;
      customerEmail?: string;
      customerId?: string;
      successUrl?: string;
      cancelUrl?: string;
      clientReferenceId?: string;
      metadata?: Record<string, string>;
    };
  }>("/v1/billing/checkout", async (request, reply) => {
    const { tier, customerEmail, customerId, successUrl, cancelUrl, clientReferenceId, metadata } =
      request.body || {};

    if (!tier) {
      return reply.status(400).send({
        success: false,
        error: "Missing required field: 'tier'. Must be one of: starter, growth, scale.",
      });
    }

    try {
      const session = await createCheckoutSession({
        tier,
        customerEmail,
        customerId,
        successUrl,
        cancelUrl,
        clientReferenceId,
        metadata,
      });

      return reply.send({
        success: true,
        checkoutUrl: session.url,
        sessionId: session.sessionId,
        plan: session.tier,
        amount: session.amount,
        currency: session.currency,
      });
    } catch (err: any) {
      return reply.status(400).send({
        success: false,
        error: err.message || "Failed to create checkout session",
      });
    }
  });

  // POST /v1/billing/portal - Customer self-service portal
  server.post<{
    Body: { customerId: string; returnUrl?: string };
  }>("/v1/billing/portal", async (request, reply) => {
    const { customerId, returnUrl } = request.body || {};
    if (!customerId) {
      return reply.status(400).send({
        success: false,
        error: "Missing required field: 'customerId'.",
      });
    }

    try {
      const portal = await createBillingPortalSession({ customerId, returnUrl });
      return reply.send({ success: true, url: portal.url });
    } catch (err: any) {
      return reply.status(400).send({
        success: false,
        error: err.message || "Failed to create customer portal session",
      });
    }
  });

  // POST /v1/billing/webhook - Stripe Webhook handler
  server.post("/v1/billing/webhook", async (request: FastifyRequest, reply: FastifyReply) => {
    const signature = request.headers["stripe-signature"];
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    let event: Stripe.Event;

    try {
      // In Fastify, request.body could be parsed JSON or raw string/buffer
      const rawPayload = (request as any).rawBody || request.body;
      const payloadString =
        typeof rawPayload === "string" || Buffer.isBuffer(rawPayload)
          ? rawPayload
          : JSON.stringify(rawPayload);

      event = constructWebhookEvent(payloadString, signature, webhookSecret);
    } catch (err: any) {
      return reply.status(400).send({
        success: false,
        error: `Webhook Error: ${err.message}`,
      });
    }

    try {
      const result = await handleWebhookEvent(event);
      return reply.send(result);
    } catch (err: any) {
      return reply.status(500).send({
        success: false,
        error: `Handler Error: ${err.message}`,
      });
    }
  });
};
