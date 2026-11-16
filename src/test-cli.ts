import { scrapeUrlToMarkdown } from "./engine.js";

async function main() {
  const targetUrl = process.argv[2] || "https://example.com";
  console.log(`\n🔍 Scraping URL: ${targetUrl} ...`);

  const startTime = Date.now();
  const result = await scrapeUrlToMarkdown(targetUrl);
  const elapsed = Date.now() - startTime;

  console.log("\n==================================================");
  console.log(`📄 Title: ${result.title}`);
  console.log(`⏱️ Elapsed: ${elapsed}ms`);
  console.log(`📊 Word Count: ${result.wordCount} words`);
  console.log(`🔢 Estimated Tokens: ${result.estimatedTokens} tokens`);
  console.log("==================================================");
  console.log("\n--- Extracted Markdown Preview ---\n");
  console.log(result.markdown.slice(0, 500) + (result.markdown.length > 500 ? "\n\n...[truncated]..." : ""));
  console.log("\n==================================================");
}

main().catch(console.error);
