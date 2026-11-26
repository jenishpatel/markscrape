import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  scrapeUrlToMarkdown,
  mapSiteUrls,
  batchScrapeUrls,
  generateLlmsTxt,
  startCrawlJob,
  getCrawlJob,
  type ScrapeFormat,
} from "./engine.js";
import {
  apiKeyPlugin,
  apiKeyAuthMiddleware,
  generateApiKey,
  updateApiKeyTier,
  findKeyByCustomer,
  recordUsage,
} from "./keys.js";
import { billingPlugin, onBillingEvent } from "./billing.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicPath = path.resolve(__dirname, "../public");

export const server = Fastify({
  logger: true,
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

// Rate limiting with high headroom for evaluation and testing
await server.register(rateLimit, {
  max: 10000,
  timeWindow: "1 minute",
  allowList: (req) => {
    const ip = req.ip;
    return ip === "127.0.0.1" || ip === "::1" || ip === "localhost";
  },
});

// Register API key management plugin
await server.register(apiKeyPlugin);

// Refund optimistic API quota on failed requests (400/422/500) so users are only charged on success
server.addHook("onSend", async (request, reply) => {
  if (request.apiKey && reply.statusCode >= 400 && request.method !== "GET" && !request.url.includes("/usage")) {
    const meter = await recordUsage(request.apiKey.id, -1);
    reply.header("X-RateLimit-Remaining", meter.remaining);
    reply.header("X-RateLimit-Used", meter.used);
  }
});

// Register Stripe billing plugin only when Stripe is explicitly configured
const billingEnabled = Boolean(
  process.env.STRIPE_SECRET_KEY && !process.env.STRIPE_SECRET_KEY.includes("placeholder")
);
if (billingEnabled) {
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
}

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
  formats?: ScrapeFormat[];
  onlyMainContent?: boolean;
  renderJs?: boolean;
  maxAge?: number;
  includeSelector?: string;
  excludeSelectors?: string[];
  chunkSize?: number;
  section?: string;
  maxTokens?: number;
  diff?: boolean;
}

// Main Scrape Endpoint - Protected with API Key Auth & Usage Metering
const handleScrape = async (request: any, reply: any) => {
  const { url, formats, onlyMainContent, renderJs, maxAge, includeSelector, excludeSelectors, chunkSize, section, maxTokens, diff } =
    request.body || {};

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
      renderJs: Boolean(renderJs),
    },
    "Authenticated scraping request received and metered"
  );

  const result = await scrapeUrlToMarkdown(url, {
    formats,
    onlyMainContent,
    renderJs,
    maxAge,
    includeSelector,
    excludeSelectors,
    chunkSize,
    section,
    maxTokens,
    diff,
  });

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
};

server.post<{ Body: ScrapeBody }>("/v1/scrape", { preHandler: [apiKeyAuthMiddleware] }, handleScrape);
server.post<{ Body: ScrapeBody }>("/api/scrape", { preHandler: [apiKeyAuthMiddleware] }, handleScrape);

// Change-tracking shortcut: POST /v1/diff & /api/diff
const handleDiff = async (request: any, reply: any) => {
  request.body = { ...(request.body || {}), diff: true, maxAge: 0 };
  return handleScrape(request, reply);
};
server.post<{ Body: ScrapeBody }>("/v1/diff", { preHandler: [apiKeyAuthMiddleware] }, handleDiff);
server.post<{ Body: ScrapeBody }>("/api/diff", { preHandler: [apiKeyAuthMiddleware] }, handleDiff);

// Zero-friction URL-to-Markdown endpoint (Jina Reader style: GET /r/https://example.com)
// Keyless for fast-HTTP + cache only (renderJs disabled to prevent CPU abuse)
server.get("/r/*", async (request, reply) => {
  const rawSuffix = (request.raw.url || "").replace(/^\/r\//, "");
  let targetUrl = "";
  try {
    targetUrl = decodeURIComponent(rawSuffix).trim();
  } catch {
    return reply.status(400).type("text/plain; charset=utf-8").send("Error: Malformed URL encoding.");
  }

  if (!targetUrl) {
    return reply.status(400).type("text/plain; charset=utf-8").send("Usage: GET /r/https://example.com");
  }

  const targetSel = typeof request.headers["x-target-selector"] === "string"
    ? request.headers["x-target-selector"].trim()
    : undefined;
  const removeSelHeader = typeof request.headers["x-remove-selector"] === "string"
    ? request.headers["x-remove-selector"].split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;

  const result = await scrapeUrlToMarkdown(targetUrl, {
    formats: ["markdown"],
    onlyMainContent: true,
    renderJs: false,
    maxAge: 300,
    includeSelector: targetSel,
    excludeSelectors: removeSelHeader,
  });

  if (!result.success) {
    return reply.status(422).type("text/plain; charset=utf-8").send(`Error: ${result.error}`);
  }

  const doc = `Title: ${result.title}\n\nURL Source: ${result.url}\n\nMarkdown Content:\n${result.markdown}\n`;
  return reply.header("X-MarkScrape-Cached", String(Boolean(result.cached))).type("text/markdown; charset=utf-8").send(doc);
});

// Site Mapper: POST /v1/map & /api/map
const handleMap = async (request: any, reply: any) => {
  const { url, limit } = request.body || {};
  if (!url) {
    return reply.status(400).send({ success: false, error: "Missing required field: 'url'." });
  }
  const result = await mapSiteUrls(url, limit);
  if (!result.success) return reply.status(422).send(result);
  return reply.send(result);
};

server.post("/v1/map", { preHandler: [apiKeyAuthMiddleware] }, handleMap);
server.post("/api/map", { preHandler: [apiKeyAuthMiddleware] }, handleMap);

// Batch Scrape: POST /v1/batch/scrape & /api/batch/scrape (max 25 URLs/request)
const handleBatchScrape = async (request: any, reply: any) => {
  const { urls, formats, onlyMainContent, renderJs, maxAge } = request.body || {};
  if (!Array.isArray(urls) || urls.length === 0) {
    return reply.status(400).send({ success: false, error: "Missing required non-empty array: 'urls'." });
  }
  if (urls.length > 25) {
    return reply.status(400).send({ success: false, error: "Batch limit is 25 URLs per request." });
  }
  const result = await batchScrapeUrls(urls, { formats, onlyMainContent, renderJs, maxAge });
  return reply.send(result);
};

server.post("/v1/batch/scrape", { preHandler: [apiKeyAuthMiddleware] }, handleBatchScrape);
server.post("/api/batch/scrape", { preHandler: [apiKeyAuthMiddleware] }, handleBatchScrape);

// Auto-llms.txt Generator: POST /v1/llms-txt & /api/llms-txt
const handleLlmsTxt = async (request: any, reply: any) => {
  const { url, limit } = request.body || {};
  if (!url) {
    return reply.status(400).send({ success: false, error: "Missing required field: 'url'." });
  }
  const result = await generateLlmsTxt(url, limit);
  if (!result.success) return reply.status(422).send(result);
  return reply.send(result);
};

server.post("/v1/llms-txt", { preHandler: [apiKeyAuthMiddleware] }, handleLlmsTxt);
server.post("/api/llms-txt", { preHandler: [apiKeyAuthMiddleware] }, handleLlmsTxt);

// Async Full-Site Crawler: POST /v1/crawl & GET /v1/crawl/:id
const handleStartCrawl = async (request: any, reply: any) => {
  const { url, limit, maxDepth, includePaths, excludePaths } = request.body || {};
  if (!url) {
    return reply.status(400).send({ success: false, error: "Missing required field: 'url'." });
  }
  const job = await startCrawlJob(url, {
    limit,
    maxDepth,
    includePaths,
    excludePaths,
    apiKeyId: request.apiKey?.id,
  });
  if (!job.success) {
    const status = job.error?.includes("Too many concurrent") ? 429 : 422;
    return reply.status(status).send(job);
  }
  return reply.status(202).send(job);
};

const handleGetCrawl = async (request: any, reply: any) => {
  const job = getCrawlJob(request.params.id);
  if (!job) {
    return reply.status(404).send({ success: false, error: "Crawl job not found." });
  }
  if (job.apiKeyId && request.apiKey?.id !== job.apiKeyId) {
    return reply.status(403).send({ success: false, error: "Forbidden: You do not own this crawl job." });
  }
  const { apiKeyId: _owner, ...publicJob } = job;
  return reply.send(publicJob);
};

server.post("/v1/crawl", { preHandler: [apiKeyAuthMiddleware] }, handleStartCrawl);
server.post("/api/crawl", { preHandler: [apiKeyAuthMiddleware] }, handleStartCrawl);
server.get("/v1/crawl/:id", { preHandler: [apiKeyAuthMiddleware] }, handleGetCrawl);
server.get("/api/crawl/:id", { preHandler: [apiKeyAuthMiddleware] }, handleGetCrawl);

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
