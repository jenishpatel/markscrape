import assert from "node:assert/strict";
import Fastify from "fastify";
import { apiKeyPlugin, apiKeyAuthMiddleware } from "./keys.js";
import { scrapeUrlToMarkdown, mapSiteUrls, batchScrapeUrls } from "./engine.js";

async function runFreemiumTests() {
  console.log("==================================================");
  console.log("   MARKSCRAPE FREEMIUM (/r/*, /map, /batch) SUITE ");
  console.log("==================================================\n");

  const app = Fastify({ logger: false });
  await app.register(apiKeyPlugin);

  app.get("/r/*", async (request, reply) => {
    const rawSuffix = (request.raw.url || "").replace(/^\/r\//, "");
    const targetUrl = decodeURIComponent(rawSuffix).trim();
    const result = await scrapeUrlToMarkdown(targetUrl, {
      formats: ["markdown"],
      onlyMainContent: true,
      renderJs: false,
      maxAge: 300,
    });
    if (!result.success) {
      return reply.status(422).type("text/plain; charset=utf-8").send(`Error: ${result.error}`);
    }
    const doc = `Title: ${result.title}\n\nURL Source: ${result.url}\n\nMarkdown Content:\n${result.markdown}\n`;
    return reply.type("text/markdown; charset=utf-8").send(doc);
  });

  app.post("/v1/map", { preHandler: [apiKeyAuthMiddleware] }, async (request: any, reply) => {
    const { url, limit } = request.body || {};
    const result = await mapSiteUrls(url, limit);
    if (!result.success) return reply.status(422).send(result);
    return reply.send(result);
  });

  app.post("/v1/batch/scrape", { preHandler: [apiKeyAuthMiddleware] }, async (request: any, reply) => {
    const { urls } = request.body || {};
    if (!Array.isArray(urls) || urls.length === 0) return reply.status(400).send({ success: false });
    if (urls.length > 25) return reply.status(400).send({ success: false, error: "Batch limit is 25 URLs per request." });
    return reply.send(await batchScrapeUrls(urls));
  });

  await app.ready();

  // 1. Keyless GET /r/*
  console.log("Test 1: Keyless GET /r/https://example.com");
  const rRes = await app.inject({ method: "GET", url: "/r/https://example.com" });
  assert.equal(rRes.statusCode, 200);
  assert.ok(String(rRes.headers["content-type"]).includes("text/markdown"));
  assert.ok(rRes.body.includes("Example Domain"));
  console.log("✓ GET /r/https://example.com returned text/markdown cleanly.");

  // 2. SSRF block on GET /r/*
  const ssrfRes = await app.inject({ method: "GET", url: "/r/http://127.0.0.1:3001" });
  assert.equal(ssrfRes.statusCode, 422);
  console.log("✓ GET /r/http://127.0.0.1:3001 blocked by SSRF firewall.\n");

  // Generate free key for /v1/map & /v1/batch/scrape
  const keyRes = await app.inject({ method: "POST", url: "/v1/keys", payload: { name: "Freemium Test" } });
  const { apiKey } = JSON.parse(keyRes.body);

  // 3. POST /v1/map
  console.log("Test 2: Site Mapper POST /v1/map");
  const mapRes = await app.inject({
    method: "POST",
    url: "/v1/map",
    headers: { "x-api-key": apiKey },
    payload: { url: "https://news.ycombinator.com", limit: 20 },
  });
  assert.equal(mapRes.statusCode, 200);
  const mapData = JSON.parse(mapRes.body);
  assert.equal(mapData.success, true);
  assert.ok(mapData.count >= 2 && mapData.count <= 20);
  console.log(`✓ POST /v1/map discovered ${mapData.count} same-domain URLs.\n`);

  // 4. POST /v1/batch/scrape
  console.log("Test 3: Batch Scrape POST /v1/batch/scrape + 25-URL cap");
  const batchRes = await app.inject({
    method: "POST",
    url: "/v1/batch/scrape",
    headers: { "x-api-key": apiKey },
    payload: { urls: ["https://example.com", "https://news.ycombinator.com"] },
  });
  assert.equal(batchRes.statusCode, 200);
  const batchData = JSON.parse(batchRes.body);
  assert.equal(batchData.total, 2);
  assert.equal(batchData.succeeded, 2);

  const overCapRes = await app.inject({
    method: "POST",
    url: "/v1/batch/scrape",
    headers: { "x-api-key": apiKey },
    payload: { urls: Array(26).fill("https://example.com") },
  });
  assert.equal(overCapRes.statusCode, 400);
  console.log("✓ POST /v1/batch/scrape succeeded (2/2) and enforced 25-URL cap.\n");

  await app.close();
  console.log("==================================================");
  console.log("🎉 ALL FREEMIUM FEATURE TESTS PASSED CLEANLY! 🎉");
  console.log("==================================================");
}

runFreemiumTests().catch((err) => {
  console.error("❌ Freemium Test Failed:", err);
  process.exit(1);
});
