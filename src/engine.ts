import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";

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
 */
export async function scrapeUrlToMarkdown(targetUrl: string): Promise<ScrapeResult> {
  const extractedAt = new Date().toISOString();

  try {
    // 1. Validate URL
    const parsedUrl = new URL(targetUrl);
    if (!["http:", "https:"].includes(parsedUrl.protocol)) {
      throw new Error("Invalid URL protocol. Only HTTP and HTTPS are supported.");
    }

    // 2. Fetch HTML with realistic browser headers
    const response = await fetch(targetUrl, {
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

    const html = await response.text();

    // 3. Parse DOM with JSDOM
    const dom = new JSDOM(html, { url: targetUrl });
    const reader = new Readability(dom.window.document, {
      charThreshold: 20,
    });
    const article = reader.parse();

    let contentHtml = article?.content || dom.window.document.body.innerHTML;
    let title = article?.title || dom.window.document.title || "Untitled";

    // 4. Convert Clean HTML to Markdown
    const markdown = turndown.turndown(contentHtml).trim();

    // 5. Calculate Metrics (Words & Estimated Tokens)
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
