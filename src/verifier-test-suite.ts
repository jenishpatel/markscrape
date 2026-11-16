import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import {
  TIER_LIMITS,
  generateApiKey,
  validateApiKey,
  recordUsage,
  decrementUsage,
  revokeApiKey,
  updateApiKeyTier,
  findKeyByCustomer,
  listApiKeys,
  setStoreFilePath,
  apiKeyAuthMiddleware,
  apiKeyPlugin,
  checkAndResetPeriod,
  hashApiKey,
  type Tier,
} from "./keys.js";
import {
  SUBSCRIPTION_TIERS,
  createCheckoutSession,
  handleWebhookEvent,
  onBillingEvent,
  billingPlugin,
  setStripeClient,
  type SubscriptionTier,
} from "./billing.js";

async function runVerifierSuite() {
  console.log("==================================================");
  console.log("   MARKSCRAPE FULL MONETIZATION VERIFICATION SUITE");
  console.log("==================================================\n");

  const testStorePath = path.resolve("./data/test-verifier-keys.json");
  if (fs.existsSync(testStorePath)) {
    fs.unlinkSync(testStorePath);
  }
  setStoreFilePath(testStorePath);

  // ----------------------------------------------------
  // TEST GROUP 1: Tier Configuration Verification
  // ----------------------------------------------------
  console.log("--- Group 1: Tier Configuration Verification ---");
  assert.equal(SUBSCRIPTION_TIERS.starter.amount, 2900, "Starter must be $29 (2900 cents)");
  assert.equal(SUBSCRIPTION_TIERS.growth.amount, 7900, "Growth must be $79 (7900 cents)");
  assert.equal(SUBSCRIPTION_TIERS.scale.amount, 19900, "Scale must be $199 (19900 cents)");
  assert.equal(SUBSCRIPTION_TIERS.starter.requestsPerMonth, 15000, "Starter quota is 15,000 req/mo");
  assert.equal(SUBSCRIPTION_TIERS.growth.requestsPerMonth, 50000, "Growth quota is 50,000 req/mo");
  assert.equal(SUBSCRIPTION_TIERS.scale.requestsPerMonth, 200000, "Scale quota is 200,000 req/mo");

  assert.equal(TIER_LIMITS.starter, 15000);
  assert.equal(TIER_LIMITS.growth, 50000);
  assert.equal(TIER_LIMITS.scale, 200000);
  assert.equal(TIER_LIMITS.free, 1000);
  console.log("✓ Tier configurations match requirements perfectly.\n");

  // ----------------------------------------------------
  // TEST GROUP 2: API Key Generation & Hashing Security
  // ----------------------------------------------------
  console.log("--- Group 2: API Key Generation & Hashing Security ---");
  const { rawKey: starterRaw, record: starterRecord } = await generateApiKey({
    name: "Starter Key",
    tier: "starter",
    customerEmail: "user1@example.com",
    customerId: "cus_mock_user1",
  });

  assert.ok(starterRaw.startsWith("mk_live_"), "Raw key must start with prefix 'mk_live_'");
  assert.equal(starterRecord.tier, "starter");
  assert.equal(starterRecord.requestLimit, 15000);
  assert.equal(starterRecord.requestsUsed, 0);
  assert.equal(starterRecord.active, true);
  assert.equal(starterRecord.customerEmail, "user1@example.com");
  assert.equal(starterRecord.customerId, "cus_mock_user1");
  // Security check: raw plaintext key must NOT be stored in record
  assert.ok(!("rawKey" in starterRecord), "Record must not contain plaintext key");
  assert.equal(starterRecord.hashedKey, hashApiKey(starterRaw), "Stored hashedKey must match SHA-256 of rawKey");
  console.log("✓ Key generation and cryptographic hashing verified.\n");

  // ----------------------------------------------------
  // TEST GROUP 3: Validation, Usage Decrement & Quota Exceeded
  // ----------------------------------------------------
  console.log("--- Group 3: Validation, Usage & Quota Exceeded ---");
  const val1 = await validateApiKey(starterRaw);
  assert.equal(val1.valid, true);
  assert.equal(val1.remaining, 15000);

  // Decrement usage
  const decRes = await decrementUsage(starterRecord.id, 5);
  assert.equal(decRes.success, true);
  assert.equal(decRes.used, 5);
  assert.equal(decRes.remaining, 14995);

  const val2 = await validateApiKey(starterRaw);
  assert.equal(val2.valid, true);
  assert.equal(val2.remaining, 14995);

  // Test quota exceeded
  const { rawKey: freeRaw, record: freeRecord } = await generateApiKey({
    name: "Free Key",
    tier: "free",
  });
  assert.equal(freeRecord.requestLimit, 1000);

  // Simulate exhausting all quota
  await recordUsage(freeRecord.id, 1000);
  const valExhausted = await validateApiKey(freeRaw);
  assert.equal(valExhausted.valid, false, "Exhausted key must be invalid");
  assert.equal(valExhausted.statusCode, 429, "Exhausted key returns HTTP 429");
  assert.equal(valExhausted.remaining, 0);
  console.log("✓ Quota validation and 429 exhaustion verified.\n");

  // ----------------------------------------------------
  // TEST GROUP 4: Key Revocation & Invalid Key Handling
  // ----------------------------------------------------
  console.log("--- Group 4: Key Revocation & Invalid Keys ---");
  const revSuccess = await revokeApiKey(starterRecord.id);
  assert.equal(revSuccess, true);

  const valRevoked = await validateApiKey(starterRaw);
  assert.equal(valRevoked.valid, false, "Revoked key must be invalid");
  assert.equal(valRevoked.statusCode, 401, "Revoked key returns HTTP 401");

  const valBogus = await validateApiKey("mk_live_invalid_bogus_key");
  assert.equal(valBogus.valid, false);
  assert.equal(valBogus.statusCode, 401);
  console.log("✓ Key revocation and invalid key rejection verified.\n");

  // ----------------------------------------------------
  // TEST GROUP 5: Tier Upgrade, Downgrade & Rollover
  // ----------------------------------------------------
  console.log("--- Group 5: Tier Upgrade, Downgrade & Rollover ---");
  const { rawKey: upgradeRaw, record: upgradeRecord } = await generateApiKey({
    name: "Upgradeable Key",
    tier: "starter",
    customerId: "cus_upgrade_test",
  });
  assert.equal(upgradeRecord.requestLimit, 15000);

  // Upgrade to Growth
  const upgraded = await updateApiKeyTier(upgradeRecord.id, "growth");
  assert.equal(upgraded?.tier, "growth");
  assert.equal(upgraded?.requestLimit, 50000);

  const valGrowth = await validateApiKey(upgradeRaw);
  assert.equal(valGrowth.valid, true);
  assert.equal(valGrowth.remaining, 50000);

  // Upgrade to Scale
  const scaled = await updateApiKeyTier(upgradeRecord.id, "scale");
  assert.equal(scaled?.tier, "scale");
  assert.equal(scaled?.requestLimit, 200000);

  // Downgrade to Free
  const downgraded = await updateApiKeyTier(upgradeRecord.id, "free");
  assert.equal(downgraded?.tier, "free");
  assert.equal(downgraded?.requestLimit, 1000);

  // Test 30-day rollover
  await recordUsage(downgraded!.id, 500);
  const beforeRollover = await validateApiKey(upgradeRaw);
  assert.equal(beforeRollover.remaining, 500);

  // Mock old period start (> 30 days ago)
  downgraded!.periodStart = new Date(Date.now() - 35 * 24 * 60 * 60 * 1000).toISOString();
  checkAndResetPeriod(downgraded!);
  assert.equal(downgraded!.requestsUsed, 0, "Requests used should reset after 30 days");
  console.log("✓ Tier transitions and 30-day rollover verified.\n");

  // ----------------------------------------------------
  // TEST GROUP 6: Mock Stripe Checkout Flow & Webhook Handling
  // ----------------------------------------------------
  console.log("--- Group 6: Stripe Checkout & Webhook Lifecycle ---");
  const mockStripe = {
    checkout: {
      sessions: {
        async create(params: any) {
          return {
            id: "cs_test_" + Math.random().toString(36).substring(7),
            url: "https://checkout.stripe.com/test_session",
            amount_total: params.line_items[0].price_data.unit_amount,
            currency: params.line_items[0].price_data.currency,
            customer_email: params.customer_email || "test@example.com",
            customer: params.customer || "cus_stripe_mock_123",
            metadata: params.metadata,
          };
        },
      },
    },
    webhooks: {
      constructEvent(payload: string, header: string, secret: string) {
        return JSON.parse(payload);
      },
    },
  };
  setStripeClient(mockStripe as any);

  // Create checkout session for Growth tier
  const session = await createCheckoutSession({
    tier: "growth",
    customerEmail: "subscriber@company.com",
    customerId: "cus_growth_sub_999",
  });
  assert.equal(session.tier, "growth");
  assert.equal(session.amount, 7900);
  assert.equal(session.customerEmail, "subscriber@company.com");
  assert.ok(session.sessionId.startsWith("cs_test_"));

  // Track billing events
  let checkoutEventTriggered = false;
  let deletedEventTriggered = false;

  onBillingEvent("checkout.session.completed", async (event) => {
    checkoutEventTriggered = true;
  });

  onBillingEvent("customer.subscription.deleted", async (event) => {
    deletedEventTriggered = true;
  });

  // Trigger checkout.session.completed webhook
  const checkoutPayload = {
    id: "evt_test_checkout",
    type: "checkout.session.completed",
    data: {
      object: {
        id: session.sessionId,
        customer: "cus_growth_sub_999",
        customer_details: { email: "subscriber@company.com" },
        metadata: { tier: "growth" },
      },
    },
  };

  const webhookResult1 = await handleWebhookEvent(checkoutPayload as any);
  assert.equal(webhookResult1.success, true);
  assert.equal(webhookResult1.eventType, "checkout.session.completed");
  assert.equal(checkoutEventTriggered, true, "Billing event checkout.session.completed fired");

  // Trigger customer.subscription.deleted webhook
  const subDeletedPayload = {
    id: "evt_test_deleted",
    type: "customer.subscription.deleted",
    data: {
      object: {
        id: "sub_mock_123",
        customer: "cus_growth_sub_999",
      },
    },
  };

  const webhookResult2 = await handleWebhookEvent(subDeletedPayload as any);
  assert.equal(webhookResult2.success, true);
  assert.equal(webhookResult2.eventType, "customer.subscription.deleted");
  assert.equal(deletedEventTriggered, true, "Billing event customer.subscription.deleted fired");
  console.log("✓ Stripe checkout session creation and webhook lifecycle verified.\n");

  // ----------------------------------------------------
  // TEST GROUP 7: Fastify Server & Middleware End-to-End
  // ----------------------------------------------------
  console.log("--- Group 7: Fastify Server & Middleware End-to-End ---");
  const testApp = Fastify();
  await testApp.register(apiKeyPlugin);
  await testApp.register(billingPlugin);

  // Add dummy protected scrape route using apiKeyAuthMiddleware
  testApp.post(
    "/v1/scrape",
    { preHandler: [apiKeyAuthMiddleware] },
    async (req, reply) => {
      return { success: true, markdown: "# Scraped Content", remaining: (req as any).apiKeyRemaining };
    }
  );

  await testApp.ready();

  // Test 1: No key -> 401
  const resNoKey = await testApp.inject({
    method: "POST",
    url: "/v1/scrape",
    payload: { url: "https://example.com" },
  });
  assert.equal(resNoKey.statusCode, 401, "Protected route without key must return 401");
  const resNoKeyJson = JSON.parse(resNoKey.body);
  assert.equal(resNoKeyJson.error, "Missing API key. Provide via 'X-API-Key' or 'Authorization: Bearer <key>' header.");

  // Test 2: Invalid key -> 401
  const resBadKey = await testApp.inject({
    method: "POST",
    url: "/v1/scrape",
    headers: { "x-api-key": "mk_live_nonexistent" },
    payload: { url: "https://example.com" },
  });
  assert.equal(resBadKey.statusCode, 401, "Protected route with bad key must return 401");

  // Test 3: Generate key via API endpoint POST /v1/keys
  const resGenKey = await testApp.inject({
    method: "POST",
    url: "/v1/keys",
    payload: { name: "Integration App Key", tier: "starter", customerEmail: "app@startup.io" },
  });
  assert.equal(resGenKey.statusCode, 201);
  const genJson = JSON.parse(resGenKey.body);
  assert.ok(genJson.apiKey, "Response must include apiKey");
  assert.equal(genJson.key.tier, "starter");
  assert.equal(genJson.key.requestLimit, 15000);
  const activeApiKey = genJson.apiKey;

  // Test 4: Use generated key on /v1/scrape -> 200 with headers
  const resScrape = await testApp.inject({
    method: "POST",
    url: "/v1/scrape",
    headers: { "x-api-key": activeApiKey },
    payload: { url: "https://example.com" },
  });
  assert.equal(resScrape.statusCode, 200);
  assert.equal(String(resScrape.headers["x-ratelimit-limit"]), "15000");
  assert.equal(String(resScrape.headers["x-ratelimit-remaining"]), "14999");
  assert.equal(String(resScrape.headers["x-ratelimit-used"]), "1");
  assert.equal(resScrape.headers["x-ratelimit-tier"], "starter");

  // Test 5: Check usage endpoint GET /v1/keys/usage
  const resUsage = await testApp.inject({
    method: "GET",
    url: "/v1/keys/usage",
    headers: { authorization: `Bearer ${activeApiKey}` },
  });
  assert.equal(resUsage.statusCode, 200);
  const usageJson = JSON.parse(resUsage.body);
  assert.equal(usageJson.usage.tier, "starter");
  assert.equal(usageJson.usage.used, 1);
  assert.equal(usageJson.usage.remaining, 14999);

  // Test 6: List keys GET /v1/keys
  const resList = await testApp.inject({
    method: "GET",
    url: "/v1/keys",
  });
  assert.equal(resList.statusCode, 200);
  const listJson = JSON.parse(resList.body);
  assert.ok(Array.isArray(listJson.keys));
  assert.ok(listJson.keys.length > 0);
  // Ensure no secret hashedKey exposed
  assert.ok(!("hashedKey" in listJson.keys[0]));

  // Test 7: Billing plans GET /v1/billing/plans
  const resPlans = await testApp.inject({
    method: "GET",
    url: "/v1/billing/plans",
  });
  assert.equal(resPlans.statusCode, 200);
  const plansJson = JSON.parse(resPlans.body);
  assert.ok(Array.isArray(plansJson.plans));
  assert.equal(plansJson.plans.length, 3);
  assert.equal(plansJson.plans.find((p: any) => p.id === "starter")?.priceUsd, 29);
  assert.equal(plansJson.plans.find((p: any) => p.id === "growth")?.priceUsd, 79);
  assert.equal(plansJson.plans.find((p: any) => p.id === "scale")?.priceUsd, 199);

  // Test 8: Billing checkout POST /v1/billing/checkout
  const resCheckout = await testApp.inject({
    method: "POST",
    url: "/v1/billing/checkout",
    payload: { tier: "scale", customerEmail: "enterprise@bigco.com" },
  });
  assert.equal(resCheckout.statusCode, 200);
  const checkoutJson = JSON.parse(resCheckout.body);
  assert.equal(checkoutJson.plan, "scale");
  assert.equal(checkoutJson.amount, 19900);
  assert.ok(checkoutJson.checkoutUrl);

  // Test 9: Webhook POST /v1/billing/webhook
  const resWebhook = await testApp.inject({
    method: "POST",
    url: "/v1/billing/webhook",
    payload: {
      type: "checkout.session.completed",
      data: {
        object: {
          customer: "cus_webhook_test",
          metadata: { tier: "growth" },
        },
      },
    },
  });
  assert.equal(resWebhook.statusCode, 200);

  // Test 10: Revoke key via DELETE /v1/keys/:id
  const resRevoke = await testApp.inject({
    method: "DELETE",
    url: `/v1/keys/${genJson.key.id}`,
  });
  assert.equal(resRevoke.statusCode, 200);

  // Test 11: Attempt to scrape again with revoked key -> 401
  const resScrapeRevoked = await testApp.inject({
    method: "POST",
    url: "/v1/scrape",
    headers: { "x-api-key": activeApiKey },
    payload: { url: "https://example.com" },
  });
  assert.equal(resScrapeRevoked.statusCode, 401);
  console.log("✓ Fastify server, middleware & full route lifecycle verified.\n");

  await testApp.close();

  // Clean up test file
  if (fs.existsSync(testStorePath)) {
    fs.unlinkSync(testStorePath);
  }

  console.log("==================================================");
  console.log("🎉 ALL VERIFICATION TESTS PASSED SUCCESSFULLY! 🎉");
  console.log("==================================================");
}

runVerifierSuite().catch((err) => {
  console.error("❌ VERIFICATION TEST FAILED:", err);
  process.exit(1);
});


