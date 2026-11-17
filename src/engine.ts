import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import { validateTargetUrl, SSRFError } from "./security.js";

export interface ScrapeResult {
  success: boolean;
  url: string;
  title: string;
  byline?: string;
  excerpt?: string;
  markdown: string;
  textLength: number;
  wordCount: number;
  estimatedTokens: number;
  extractedAt: string;
  error?: string;
}

const MAX_PAYLOAD_BYTES = 10 * 1024 * 1024; // 10 MB limit

// Configure Turndown service to produce clean, well-formatted Markdown
const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
  hr: "---",
});

// Remove unnecessary elements before converting to markdown
turndown.remove(["script", "style", "noscript", "iframe", "svg"] as any);

/**
 * Scrapes a web page, strips boilerplate/navigation/ads, and returns clean Markdown for LLMs.
 * Protected with strict SSRF defense, payload size bounds, and timeout controls.
 */
export async function scrapeUrlToMarkdown(targetUrl: string): Promise<ScrapeResult> {
  const extractedAt = new Date().toISOString();

  try {
    // 1. Strict SSRF validation and DNS check
    const safeUrl = await validateTargetUrl(targetUrl);
    const normalizedUrl = safeUrl.toString();

    // 2. Fetch HTML with realistic browser headers & timeout
    const response = await fetch(normalizedUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Cache-Control": "no-cache",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(15000), // 15-second timeout
    });

    if (!response.ok) {
      throw new Error(`Target returned HTTP status ${response.status}: ${response.statusText}`);
    }

    // 3. Payload size check
    const contentLength = response.headers.get("content-length");
    if (contentLength && parseInt(contentLength, 10) > MAX_PAYLOAD_BYTES) {
      throw new Error(`Target payload exceeds maximum allowed size of 10 MB (${contentLength} bytes).`);
    }

    const html = await response.text();
    if (html.length > MAX_PAYLOAD_BYTES) {
      throw new Error("Target response body exceeded 10 MB limit.");
    }

    // 4. Parse DOM with JSDOM
    const dom = new JSDOM(html, { url: normalizedUrl });
    const reader = new Readability(dom.window.document, {
      charThreshold: 20,
    });
    const article = reader.parse();

    let contentHtml = article?.content || dom.window.document.body.innerHTML;
    let title = article?.title || dom.window.document.title || "Untitled";

    // 5. Convert Clean HTML to Markdown
    const markdown = turndown.turndown(contentHtml).trim();

    // 6. Calculate Metrics (Words & Estimated Tokens)
    const words = markdown ? markdown.split(/\s+/).filter(Boolean).length : 0;
    // Standard rule-of-thumb: ~1 token ≈ 4 characters or ~0.75 words
    const estimatedTokens = Math.ceil(markdown.length / 4);

    return {
      success: true,
      url: targetUrl,
      title: title.trim(),
      byline: article?.byline?.trim() || undefined,
      excerpt: article?.excerpt?.trim() || undefined,
      markdown,
      textLength: markdown.length,
      wordCount: words,
      estimatedTokens,
      extractedAt,
    };
  } catch (err: any) {
    return {
      success: false,
      url: targetUrl,
      title: "Extraction Failed",
      markdown: "",
      textLength: 0,
      wordCount: 0,
      estimatedTokens: 0,
      extractedAt,
      error: err.message || "Failed to extract content from target URL",
    };
  }
}
