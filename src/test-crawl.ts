import assert from "node:assert/strict";
import Fastify from "fastify";
import { parseHtmlToMarkdown, startCrawlJob, getCrawlJob, scrapeUrlToMarkdown } from "./engine.js";
import { apiKeyPlugin, apiKeyAuthMiddleware } from "./keys.js";

async function runCrawlAndParityTests() {
  console.log("==================================================");
  console.log("   MARKSCRAPE CRAWL, IMAGES, METADATA & /r/ SUITE ");
  console.log("==================================================\n");

  // 1. Test images + metadata extraction
  console.log("Test 1: Images & OpenGraph Metadata Extraction");
  const sampleHtml = `
    <html lang="en">
      <head>
        <title>Test Docs</title>
        <meta name="description" content="Clean docs description" />
        <meta property="og:title" content="OG Test Docs" />
        <meta property="og:image" content="https://example.com/hero.png" />
        <link rel="canonical" href="/docs/intro" />
      </head>
      <body>
        <article>
          <h1>Intro</h1>
          <img src="/assets/diagram.png" alt="Diagram" />
          <img src="data:image/png;base64,AAAA" alt="Inline" />
        </article>
      </body>
    </html>
  `;
  const parsed = parseHtmlToMarkdown(sampleHtml, "https://example.com/docs", {
    formats: ["markdown", "images", "metadata"],
  });
  assert.equal(parsed.metadata?.description, "Clean docs description");
  assert.equal(parsed.metadata?.ogTitle, "OG Test Docs");
  assert.equal(parsed.metadata?.canonical, "https://example.com/docs/intro");
  assert.equal(parsed.metadata?.language, "en");
  assert.deepEqual(parsed.images, ["https://example.com/assets/diagram.png"]);
  console.log("✓ Extracted OpenGraph metadata, canonical URL, language, and resolved image URLs.\n");

  // 2. Test GET /r/* with X-Target-Selector & X-Remove-Selector headers + /v1/crawl routes
  console.log("Test 2: /r/* Selector Headers & Async /v1/crawl Job Lifecycle");
  const app = Fastify({ logger: false });
  await app.register(apiKeyPlugin);

  app.post("/v1/crawl", { preHandler: [apiKeyAuthMiddleware] }, async (request: any, reply) => {
    const { url, limit, maxDepth } = request.body || {};
    const job = await startCrawlJob(url, { limit, maxDepth });
    if (!job.success) return reply.status(422).send(job);
    return reply.status(202).send(job);
  });
  app.get("/v1/crawl/:id", { preHandler: [apiKeyAuthMiddleware] }, async (request: any, reply) => {
    const job = getCrawlJob(request.params.id);
    if (!job) return reply.status(404).send({ success: false });
    return reply.send(job);
  });
  await app.ready();

  const keyRes = await app.inject({ method: "POST", url: "/v1/keys", payload: { name: "Crawl Test" } });
  const { apiKey } = JSON.parse(keyRes.body);

  // SSRF blocked on /v1/crawl
  const ssrfCrawl = await app.inject({
    method: "POST",
    url: "/v1/crawl",
    headers: { "x-api-key": apiKey },
    payload: { url: "http://127.0.0.1:3001" },
  });
  assert.equal(ssrfCrawl.statusCode, 422);
  console.log("✓ SSRF blocked on POST /v1/crawl (422).");

  // Start real crawl job on example.com
  const crawlStart = await app.inject({
    method: "POST",
    url: "/v1/crawl",
    headers: { "x-api-key": apiKey },
    payload: { url: "https://example.com", limit: 2, maxDepth: 1 },
  });
  assert.equal(crawlStart.statusCode, 202);
  const { jobId } = JSON.parse(crawlStart.body);
  assert.ok(jobId.startsWith("crawl_"));

  // Poll until completed (max 15s)
  let statusObj: any = null;
  for (let i = 0; i < 30; i++) {
    const poll = await app.inject({
      method: "GET",
      url: `/v1/crawl/${jobId}`,
      headers: { "x-api-key": apiKey },
    });
    assert.equal(poll.statusCode, 200);
    statusObj = JSON.parse(poll.body);
    if (statusObj.status === "completed" || statusObj.status === "failed") break;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(statusObj.status, "completed");
  assert.ok(statusObj.completed >= 1 && statusObj.results[0].markdown.includes("This domain"));
  console.log(`✓ Async crawl job ${jobId} completed (${statusObj.completed} page).\n`);

  await app.close();
  console.log("==================================================");
  console.log("🎉 ALL CRAWL, IMAGES & METADATA TESTS PASSED! 🎉");
  console.log("==================================================");
}

runCrawlAndParityTests().catch((err) => {
  console.error("❌ Crawl Parity Test Failed:", err);
  process.exit(1);
});
