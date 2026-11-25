import assert from "node:assert/strict";
import Fastify from "fastify";
import { parseHtmlToMarkdown, chunkMarkdownByHeading, generateLlmsTxt } from "./engine.js";
import { apiKeyPlugin, apiKeyAuthMiddleware } from "./keys.js";

async function runPhaseABTests() {
  console.log("==================================================");
  console.log("   MARKSCRAPE PHASE A & B PRO VERIFICATION SUITE  ");
  console.log("==================================================\n");

  // 1. Phase A.1: GFM Tables + Code-Language Fences
  console.log("Test 1: GFM Tables & Code-Language Fence Preservation");
  const sampleHtml = `
    <html>
      <head><title>API Docs</title></head>
      <body>
        <div class="cookie-banner">Accept all cookies now!</div>
        <nav class="site-nav"><a href="/home">Home</a><a href="/pricing">Pricing</a></nav>
        <article class="docs-main">
          <h1>MarkScrape SDK</h1>
          <p>Fast extraction with pricing comparison:</p>
          <table>
            <thead><tr><th>Plan</th><th>Price</th></tr></thead>
            <tbody><tr><td>Free</td><td>$0</td></tr><tr><td>Pro</td><td>$29</td></tr></tbody>
          </table>
          <h2>Quick Example</h2>
          <pre><code class="language-typescript"><span>const</span> res = await scrape("https://example.com");</code></pre>
        </article>
      </body>
    </html>
  `;

  const parsed = parseHtmlToMarkdown(sampleHtml, "https://docs.example.com", {
    includeSelector: "article.docs-main",
    excludeSelectors: ["nav.site-nav"],
    chunkSize: 180,
  });

  assert.ok(!parsed.markdown.includes("Accept all cookies"), "Cookie banner must be stripped");
  assert.ok(!parsed.markdown.includes("Pricing"), "Excluded nav must be stripped");
  assert.ok(parsed.markdown.includes("| Plan | Price |"), "GFM table header must be preserved");
  assert.ok(parsed.markdown.includes("| Free | $0 |"), "GFM table row must be preserved");
  assert.ok(parsed.markdown.includes("```typescript\nconst res = await scrape"), "Code language fence must be preserved");
  console.log("✓ GFM tables, TypeScript code fence, cookie stripping, and CSS selectors verified.\n");

  // 2. Phase B.1: Heading-Aware RAG Chunking
  console.log("Test 2: Heading-Aware RAG Chunking (chunkSize)");
  assert.ok(parsed.chunks && parsed.chunks.length >= 2, "Should split into >= 2 heading chunks");
  assert.equal(parsed.chunks[0].heading, "MarkScrape SDK");
  assert.equal(parsed.chunks[1].heading, "Quick Example");
  console.log(`✓ Split cleanly into ${parsed.chunks.length} heading-aware chunks.`);

  // 2b. Layout table fallback (no <th>) must NOT leak raw <table>/<td> HTML
  const layoutHtml = `<html><body><table><tbody><tr><td>1.</td><td><a href="https://news.ycombinator.com/item?id=1">Show HN: MarkScrape</a></td></tr><tr><td>2.</td><td>Second item</td></tr></tbody></table></body></html>`;
  const layoutParsed = parseHtmlToMarkdown(layoutHtml, "https://news.ycombinator.com", { onlyMainContent: false });
  assert.ok(!/<table|<tr|<td/i.test(layoutParsed.markdown), `Layout table leaked raw HTML: ${layoutParsed.markdown}`);
  assert.ok(layoutParsed.markdown.includes("Show HN: MarkScrape"), "Layout table text must be preserved");
  console.log("✓ Layout <table> without <th> converted cleanly without raw HTML.");

  // 2c. Multi-row GFM table split preserves header in every table chunk
  const bigTableMd = "# Pricing\n\n| Tier | Limit |\n| --- | --- |\n" + Array.from({ length: 12 }, (_, i) => `| Tier-${i} | ${i * 1000} reqs |`).join("\n");
  const tableChunks = chunkMarkdownByHeading(bigTableMd, 200);
  assert.ok(tableChunks.length >= 2, "Large table should split into >= 2 chunks");
  for (const c of tableChunks) {
    if (c.content.includes("| ")) {
      assert.ok(c.content.includes("| Tier | Limit |"), `Table chunk missing header:\n${c.content}`);
    }
  }
  console.log(`✓ Split large GFM table across ${tableChunks.length} chunks with header preserved in each.\n`);

  // 3. Phase B.2: Auto-llms.txt Generator (Unit + Route)
  console.log("Test 3: Auto-llms.txt Generator (POST /v1/llms-txt)");
  const app = Fastify({ logger: false });
  await app.register(apiKeyPlugin);
  app.post("/v1/llms-txt", { preHandler: [apiKeyAuthMiddleware] }, async (request: any, reply) => {
    const { url, limit } = request.body || {};
    const result = await generateLlmsTxt(url, limit);
    if (!result.success) return reply.status(422).send(result);
    return reply.send(result);
  });
  await app.ready();

  const keyRes = await app.inject({ method: "POST", url: "/v1/keys", payload: { name: "AB Test" } });
  const keyBody = JSON.parse(keyRes.body);
  assert.equal("hashedKey" in keyBody.key, false, "POST /v1/keys must not expose hashedKey");
  const { apiKey } = keyBody;

  const llmsRes = await app.inject({
    method: "POST",
    url: "/v1/llms-txt",
    headers: { "x-api-key": apiKey },
    payload: { url: "https://example.com", limit: 3 },
  });
  assert.equal(llmsRes.statusCode, 200);
  const llmsData = JSON.parse(llmsRes.body);
  assert.equal(llmsData.success, true);
  assert.ok(llmsData.pageCount >= 1);
  assert.ok(llmsData.llmsTxt.includes("## Pages"), "llms.txt must contain ## Pages index");
  assert.ok(llmsData.llmsFullTxt.includes("Example Domain"), "llmsFullTxt must contain scraped content");
  console.log(`✓ POST /v1/llms-txt generated index + full text (${llmsData.pageCount} page).\n`);

  await app.close();
  console.log("==================================================");
  console.log("🎉 ALL PHASE A & B PRO TESTS PASSED CLEANLY! 🎉");
  console.log("==================================================");
}

runPhaseABTests().catch((err) => {
  console.error("❌ Phase A/B Test Failed:", err);
  process.exit(1);
});
