import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import Fastify from "fastify";
import {
  extractToc,
  filterMarkdownSection,
  trimToTokenBudget,
  detectAntiBotOrJsShell,
  scrapeUrlToMarkdown,
} from "./engine.js";
import { apiKeyPlugin, apiKeyAuthMiddleware } from "./keys.js";

async function runAiDxTests() {
  console.log("==================================================");
  console.log("   MARKSCRAPE AI DX (DIFF, TOC, BOT, MCP) SUITE   ");
  console.log("==================================================\n");

  // 1. TOC, Section Filtering & Token Budget
  console.log("Test 1: TOC Extraction, Section Filtering & Token Budget");
  const sampleMd = "# Title\n\nIntro paragraph.\n\n## Installation\n\nRun `pnpm install`.\n\n## Usage\n\n" + "Lorem ipsum dolor sit amet. ".repeat(40);
  const toc = extractToc(sampleMd);
  assert.equal(toc.length, 3);
  assert.equal(toc[1].heading, "Installation");

  const sectionOnly = filterMarkdownSection(sampleMd, "installation");
  assert.ok(sectionOnly.includes("pnpm install") && !sectionOnly.includes("Lorem ipsum"));

  const trimmed = trimToTokenBudget(sampleMd, 40);
  assert.ok(trimmed.includes("[truncated to ~40 tokens]") && trimmed.length <= 250);
  console.log("✓ TOC, section filtering, and token budget trimming verified.\n");

  // 2. Anti-Bot / CAPTCHA / JS-Shell Detection
  console.log("Test 2: Anti-Bot, CAPTCHA & Empty SPA Shell Detection");
  const cf = detectAntiBotOrJsShell("<html><body>Just a moment... cf-browser-verification</body></html>", 403, "", false);
  assert.equal(cf?.errorCode, "CAPTCHA_DETECTED");

  const blocked = detectAntiBotOrJsShell("<html><body>Forbidden</body></html>", 403, "", false);
  assert.equal(blocked?.errorCode, "BOT_BLOCKED");

  const spa = detectAntiBotOrJsShell('<html><body><div id="root"></div></body></html>', 200, "", false);
  assert.equal(spa?.errorCode, "JS_RENDER_REQUIRED");
  console.log("✓ Structured errorCodes (CAPTCHA_DETECTED, BOT_BLOCKED, JS_RENDER_REQUIRED) verified.\n");

  // 3. Diff Snapshot Tracking (POST /v1/diff)
  console.log("Test 3: SQLite Snapshot Diff Tracking (POST /v1/diff)");
  const app = Fastify({ logger: false });
  await app.register(apiKeyPlugin);
  app.post("/v1/diff", { preHandler: [apiKeyAuthMiddleware] }, async (request: any, reply) => {
    const res = await scrapeUrlToMarkdown(request.body.url, { diff: true, maxAge: 0 });
    return reply.status(res.success ? 200 : 422).send(res);
  });
  await app.ready();

  const { apiKey } = JSON.parse((await app.inject({ method: "POST", url: "/v1/keys", payload: { name: "Diff" } })).body);
  const origFetch = globalThis.fetch;
  const testDiffUrl = `https://93.184.216.34/diff-test-${Date.now()}`;
  globalThis.fetch = (async () =>
    new Response("<html><head><title>Diff Test</title></head><body><main><h1>Doc</h1><p>Stable body content for diff snapshot.</p></main></body></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    })) as typeof fetch;

  try {
    const diff1 = JSON.parse((await app.inject({
      method: "POST",
      url: "/v1/diff",
      headers: { "x-api-key": apiKey },
      payload: { url: testDiffUrl },
    })).body);
    assert.equal(diff1.success, true);
    assert.ok(diff1.diff);
    assert.equal(diff1.diff.isFirstSnapshot, true);

    const diff2 = JSON.parse((await app.inject({
      method: "POST",
      url: "/v1/diff",
      headers: { "x-api-key": apiKey },
      payload: { url: testDiffUrl },
    })).body);
    assert.equal(diff2.diff.changed, false, "Second identical diff must report changed: false");
    assert.equal(diff2.diff.isFirstSnapshot, false);
    console.log("✓ Diff tracking verified (unchanged second call -> changed: false).\n");
  } finally {
    globalThis.fetch = origFetch;
    await app.close();
  }

  // 4. Stdio MCP Server JSON-RPC Test
  console.log("Test 4: Built-in Stdio MCP Server (dist/mcp.js)");
  const mcpProc = spawn("node", ["dist/mcp.js"], { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] });
  const responses: any[] = [];
  let buf = "";
  mcpProc.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const line of lines) {
      if (line.trim()) responses.push(JSON.parse(line));
    }
  });

  mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
  mcpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
  mcpProc.stdin.write(JSON.stringify({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "markscrape_scrape", arguments: { url: "http://127.0.0.1", maxTokens: 100 } },
  }) + "\n");

  for (let i = 0; i < 100; i++) {
    if (responses.length >= 3) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  mcpProc.kill();

  assert.equal(responses.length, 3, `Expected 3 MCP responses, got ${responses.length}`);
  assert.equal(responses[0].result.serverInfo.name, "markscrape-mcp");
  assert.equal(responses[1].result.tools.length, 3);
  const scrapedToolJson = JSON.parse(responses[2].result.content[0].text);
  assert.equal(scrapedToolJson.url, "http://127.0.0.1");
  assert.equal(scrapedToolJson.success, false);
  assert.match(scrapedToolJson.error, /prohibited/i);
  console.log("✓ Stdio MCP server responded to initialize, tools/list (3 tools), and tools/call.\n");

  console.log("==================================================");
  console.log("🎉 ALL AI DX (DIFF, TOC, BOT, MCP) TESTS PASSED! 🎉");
  console.log("==================================================");
}

runAiDxTests().catch((err) => {
  console.error("❌ AI DX Test Failed:", err);
  process.exit(1);
});
