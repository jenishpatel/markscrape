import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrapeUrlToMarkdown } from "./engine.js";
import {
  apiKeyPlugin,
  apiKeyAuthMiddleware,
  generateApiKey,
  updateApiKeyTier,
  findKeyByCustomer,
} from "./keys.js";
import { billingPlugin, onBillingEvent } from "./billing.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicPath = path.resolve(__dirname, "../public");

export const server = Fastify({
  logger: {
    transport: {
      target: "pino-pretty",
      options: {
        colorize: true,
      },
    },
  },
});

// Serve UI & Landing Page from /public
await server.register(fastifyStatic, {
  root: publicPath,
  prefix: "/",
});

// Register CORS for frontend & API clients
await server.register(cors, {
  origin: "*",
  methods: ["GET", "POST", "DELETE"],
});

// Basic rate limiting to prevent abuse
await server.register(rateLimit, {
  max: 100,
  timeWindow: "1 minute",
});

// Register API key management plugin
await server.register(apiKeyPlugin);

// Register Stripe billing plugin
await server.register(billingPlugin);

// Wire up Stripe webhook lifecycle events with API key provisioning
onBillingEvent("checkout.session.completed", async (payload) => {
  try {
    const customerEmail = payload.customerEmail || undefined;
    const customerId = payload.customerId || undefined;
    const tier = payload.tier || "starter";

    server.log.info({ customerEmail, customerId, tier }, "Processing subscription key provisioning");

    let existingKey = customerId ? await findKeyByCustomer(customerId) : null;
    if (!existingKey && customerEmail) {
      existingKey = await findKeyByCustomer(customerEmail);
    }

    if (existingKey) {
      await updateApiKeyTier(existingKey.id, tier);
      server.log.info({ keyId: existingKey.id, tier }, "Upgraded existing API key tier");
    } else {
      const { rawKey, record } = await generateApiKey({
        name: `${tier.toUpperCase()} Subscription Key`,
        tier,
        customerEmail,
        customerId,
      });
      server.log.info(
        { keyId: record.id, keyPrefix: record.keyPrefix, tier },
        `Generated new API key for subscriber: ${rawKey}`
      );
    }
  } catch (err) {
    server.log.error(err, "Failed to provision/upgrade API key from billing event");
  }
});

onBillingEvent("customer.subscription.deleted", async (payload) => {
  try {
    const customerId = payload.customerId;
    if (customerId) {
      const key = await findKeyByCustomer(customerId);
      if (key) {
        await updateApiKeyTier(key.id, "free");
        server.log.info({ keyId: key.id }, "Downgraded API key to free tier after subscription cancellation");
      }
    }
  } catch (err) {
    server.log.error(err, "Failed to downgrade API key after subscription cancellation");
  }
});

// Health check endpoint
server.get("/health", async () => {
  return {
    status: "healthy",
    service: "MarkScrape API",
    version: "1.0.0",
    uptime: process.uptime(),
  };
});

interface ScrapeBody {
  url: string;
}

// Main Scrape Endpoint - Protected with API Key Auth & Usage Metering
server.post<{ Body: ScrapeBody }>(
  "/v1/scrape",
  { preHandler: [apiKeyAuthMiddleware] },
  async (request, reply) => {
    const { url } = request.body || {};

    if (!url) {
      return reply.status(400).send({
        success: false,
        error: "Missing required field: 'url'. Please provide a valid web address.",
      });
    }

    server.log.info(
      {
        url,
        keyId: request.apiKey?.id,
        tier: request.apiKey?.tier,
        remaining: request.apiKeyRemaining,
      },
      "Authenticated scraping request received and metered"
    );

    const result = await scrapeUrlToMarkdown(url);

    if (!result.success) {
      return reply.status(422).send(result);
    }

    return reply.send({
      ...result,
      usage: {
        tier: request.apiKey?.tier,
        limit: request.apiKey?.requestLimit,
        remaining: request.apiKeyRemaining,
      },
    });
  }
);

// Start the server if directly executed
const PORT = Number(process.env.PORT) || 3001;
const HOST = process.env.HOST || "0.0.0.0";

try {
  await server.listen({ port: PORT, host: HOST });
  console.log(`\n🚀 MarkScrape API is running on http://localhost:${PORT}`);
  console.log(`📖 Scrape: POST http://localhost:${PORT}/v1/scrape`);
  console.log(`🔑 Keys:   POST http://localhost:${PORT}/v1/keys`);
  console.log(`💳 Billing: GET http://localhost:${PORT}/v1/billing/plans`);
} catch (err) {
  server.log.error(err);
  process.exit(1);
}
