import assert from "node:assert";
import Fastify from "fastify";
import {
  SUBSCRIPTION_TIERS,
  normalizeTier,
  createCheckoutSession,
  handleWebhookEvent,
  constructWebhookEvent,
  onBillingEvent,
  billingPlugin,
} from "./billing.js";

async function runTests() {
  console.log("--- Starting Billing Tests ---");

  // 1. Check tiers
  console.log("Test 1: Verify tiers configuration");
  assert.strictEqual(SUBSCRIPTION_TIERS.starter.amount, 2900);
  assert.strictEqual(SUBSCRIPTION_TIERS.starter.name, "Starter");
  assert.strictEqual(SUBSCRIPTION_TIERS.growth.amount, 7900);
  assert.strictEqual(SUBSCRIPTION_TIERS.growth.name, "Growth");
  assert.strictEqual(SUBSCRIPTION_TIERS.scale.amount, 19900);
  assert.strictEqual(SUBSCRIPTION_TIERS.scale.name, "Scale");

  assert.strictEqual(normalizeTier("starter"), "starter");
  assert.strictEqual(normalizeTier("GROWTH"), "growth");
  assert.strictEqual(normalizeTier("Scale"), "scale");
  assert.throws(() => normalizeTier("enterprise"), /Invalid subscription tier/);

  // 2. Checkout session creation with mock Stripe client
  console.log("Test 2: Create checkout session");
  const mockStripe: any = {
    checkout: {
      sessions: {
        create: async (params: any) => {
          return {
            id: "cs_test_mock_123456",
            url: "https://checkout.stripe.com/pay/cs_test_mock_123456",
            customer_email: params.customer_email,
            metadata: params.metadata,
          };
        },
      },
    },
  };

  const starterSession = await createCheckoutSession({
    tier: "starter",
    customerEmail: "user@example.com",
    stripe: mockStripe,
  });
  assert.strictEqual(starterSession.sessionId, "cs_test_mock_123456");
  assert.strictEqual(starterSession.tier, "starter");
  assert.strictEqual(starterSession.amount, 2900);
  assert.strictEqual(starterSession.customerEmail, "user@example.com");

  const scaleSession = await createCheckoutSession({
    tier: "Scale",
    stripe: mockStripe,
  });
  assert.strictEqual(scaleSession.tier, "scale");
  assert.strictEqual(scaleSession.amount, 19900);

  // 3. Webhook handling: checkout.session.completed
  console.log("Test 3: Webhook event - checkout.session.completed");
  let listenerCalled = false;
  let receivedPayload: any = null;
  const unsubscribe = onBillingEvent("checkout.session.completed", async (payload) => {
    listenerCalled = true;
    receivedPayload = payload;
  });

  const checkoutEvent = {
    id: "evt_test_checkout",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_mock_123456",
        customer: "cus_123",
        subscription: "sub_456",
        customer_email: "customer@example.com",
        customer_details: { email: "customer@example.com" },
        metadata: { tier: "growth" },
        client_reference_id: "ref_user_789",
      },
    },
  };

  const checkoutResult = await handleWebhookEvent(checkoutEvent);
  assert.strictEqual(checkoutResult.success, true);
  assert.strictEqual(checkoutResult.action, "subscription_created");
  assert.strictEqual(checkoutResult.data?.tier, "growth");
  assert.strictEqual(checkoutResult.data?.customerId, "cus_123");
  assert.strictEqual(checkoutResult.data?.subscriptionId, "sub_456");
  assert.strictEqual(listenerCalled, true);
  assert.strictEqual(receivedPayload?.tier, "growth");
  unsubscribe();

  // 4. Webhook handling: customer.subscription.deleted
  console.log("Test 4: Webhook event - customer.subscription.deleted");
  let deletedListenerCalled = false;
  onBillingEvent("customer.subscription.deleted", async (payload) => {
    deletedListenerCalled = true;
  });

  const deleteEvent = {
    id: "evt_test_deleted",
    type: "customer.subscription.deleted",
    data: {
      object: {
        id: "sub_456",
        customer: "cus_123",
        metadata: { tier: "growth" },
        canceled_at: 1700000000,
      },
    },
  };

  const deleteResult = await handleWebhookEvent(deleteEvent);
  assert.strictEqual(deleteResult.success, true);
  assert.strictEqual(deleteResult.action, "subscription_deleted");
  assert.strictEqual(deleteResult.data?.customerId, "cus_123");
  assert.strictEqual(deleteResult.data?.status, "canceled");
  assert.strictEqual(deletedListenerCalled, true);

  // 5. Webhook construction
  console.log("Test 5: Webhook payload parsing");
  const parsedEvent = constructWebhookEvent(JSON.stringify(checkoutEvent), undefined, undefined);
  assert.strictEqual(parsedEvent.type, "checkout.session.completed");

  // 6. Fastify plugin integration
  console.log("Test 6: Fastify routes integration");
  const app = Fastify();
  await app.register(billingPlugin);

  // Test GET /v1/billing/plans
  const plansRes = await app.inject({
    method: "GET",
    url: "/v1/billing/plans",
  });
  assert.strictEqual(plansRes.statusCode, 200);
  const plansJson = plansRes.json();
  assert.strictEqual(plansJson.success, true);
  assert.strictEqual(plansJson.plans.length, 3);
  assert.strictEqual(plansJson.plans[0].priceUsd, 29);
  assert.strictEqual(plansJson.plans[1].priceUsd, 79);
  assert.strictEqual(plansJson.plans[2].priceUsd, 199);

  // Test POST /v1/billing/webhook
  const webhookRes = await app.inject({
    method: "POST",
    url: "/v1/billing/webhook",
    payload: checkoutEvent,
  });
  assert.strictEqual(webhookRes.statusCode, 200);
  const webhookJson = webhookRes.json();
  assert.strictEqual(webhookJson.success, true);
  assert.strictEqual(webhookJson.action, "subscription_created");

  console.log("--- All Billing Tests Passed Successfully! ---");
}

runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
