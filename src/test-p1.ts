import assert from "node:assert/strict";
import Fastify from "fastify";
import { apiKeyPlugin, apiKeyAuthMiddleware } from "./keys.js";
import { scrapeUrlToMarkdown } from "./engine.js";

async function runP1Tests() {
  console.log("==================================================");
  console.log("   MARKSCRAPE PRIORITY 1 (P1) VERIFICATION SUITE  ");
  console.log("==================================================\n");

  // 1. Test POST /v1/keys security lock-down with ADMIN_SECRET
  console.log("Test 1: Key Provisioning Security (ADMIN_SECRET Lock-Down)");
  process.env.ADMIN_SECRET = "super_secret_p1_test";
  const app = Fastify({ logger: false });
  await app.register(apiKeyPlugin);
  await app.ready();

  const publicAttempt = await app.inject({
    method: "POST",
    url: "/v1/keys",
    payload: { name: "Attacker Key", tier: "scale", customLimit: 999999999 },
  });
  assert.equal(publicAttempt.statusCode, 201);
  const publicBody = JSON.parse(publicAttempt.body);
  assert.equal(publicBody.key.tier, "free", "Public caller must be forced to 'free' tier");
  console.log("✓ Public caller requesting 'scale' was safely forced to 'free'.");

  const adminAttempt = await app.inject({
    method: "POST",
    url: "/v1/keys",
    headers: { "x-admin-secret": "super_secret_p1_test" },
    payload: { name: "Admin Provisioned", tier: "scale" },
  });
  assert.equal(adminAttempt.statusCode, 201);
  const adminBody = JSON.parse(adminAttempt.body);
  assert.equal(adminBody.key.tier, "scale", "Authorized admin must be allowed to mint 'scale' key");
  console.log("✓ Authorized admin with x-admin-secret successfully minted 'scale' key.");

  const unauthList = await app.inject({ method: "GET", url: "/v1/keys" });
  assert.equal(unauthList.statusCode, 403, "GET /v1/keys must return 403 when ADMIN_SECRET is set");
  const unauthDel = await app.inject({ method: "DELETE", url: `/v1/keys/${adminBody.id}` });
  assert.equal(unauthDel.statusCode, 403, "DELETE /v1/keys/:id must return 403 when ADMIN_SECRET is set");
  console.log("✓ Unauthenticated GET /v1/keys and DELETE /v1/keys/:id blocked (403).\n");
  delete process.env.ADMIN_SECRET;

  // 2. Test formats (markdown, html, links) & SQLite cache
  console.log("Test 2: Formats (markdown, html, links) + SQLite Cache");
  const fresh = await scrapeUrlToMarkdown("https://news.ycombinator.com", {
    formats: ["markdown", "html", "links"],
    onlyMainContent: true,
    maxAge: 0,
  });
  assert.equal(fresh.success, true, `Fresh scrape failed: ${fresh.error}`);
  assert.equal(fresh.cached, false);
  assert.ok(fresh.markdown.length > 50, "Markdown should be non-empty");
  assert.ok(fresh.html && fresh.html.length > 20, "HTML format should be returned");
  assert.ok(Array.isArray(fresh.links) && fresh.links.length >= 5, "Links array should be extracted");
  console.log(`✓ Extracted markdown (${fresh.wordCount} words), HTML, and ${fresh.links.length} link(s).`);

  // Prime cache
  await scrapeUrlToMarkdown("https://news.ycombinator.com", {
    formats: ["markdown", "links"],
    maxAge: 300,
  });
  const cached = await scrapeUrlToMarkdown("https://news.ycombinator.com", {
    formats: ["markdown", "links"],
    maxAge: 300,
  });
  assert.equal(cached.success, true);
  assert.equal(cached.cached, true, "Second call within maxAge must hit SQLite cache");
  console.log("✓ SQLite response cache hit verified (cached: true).\n");

  // 3. Test Headless JS Rendering (renderJs: true)
  console.log("Test 3: Headless JS Rendering (renderJs: true)");
  const jsRendered = await scrapeUrlToMarkdown("https://example.com", {
    renderJs: true,
    maxAge: 0,
  });
  assert.equal(jsRendered.success, true, `JS render failed: ${jsRendered.error}`);
  assert.equal(jsRendered.renderedWithJs, true);
  assert.ok(jsRendered.wordCount > 10);
  console.log(`✓ Headless JS render succeeded (${jsRendered.wordCount} words).\n`);

  await app.close();
  console.log("==================================================");
  console.log("🎉 ALL PRIORITY 1 TESTS PASSED CLEANLY! 🎉");
  console.log("==================================================");
}

runP1Tests().catch((err) => {
  console.error("❌ P1 Test Failed:", err);
  process.exit(1);
});
