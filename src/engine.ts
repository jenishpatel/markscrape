import crypto from "node:crypto";
import fs from "node:fs";
import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import { extractText } from "unpdf";
import { chromium } from "playwright-core";
import { validateTargetUrl } from "./security.js";
import { ScrapeCacheRepository } from "./db.js";

export type ScrapeFormat = "markdown" | "html" | "links";

export interface ScrapeOptions {
  formats?: ScrapeFormat[];
  onlyMainContent?: boolean;
  renderJs?: boolean;
  maxAge?: number; // Cache TTL in seconds (default 300; 0 bypasses cache)
}

export interface ScrapeResult {
  success: boolean;
  url: string;
  title: string;
  byline?: string;
  excerpt?: string;
  markdown: string;
  html?: string;
  links?: string[];
  contentType?: "html" | "pdf";
  cached?: boolean;
  renderedWithJs?: boolean;
  textLength: number;
  wordCount: number;
  estimatedTokens: number;
  extractedAt: string;
  error?: string;
}

const MAX_PAYLOAD_BYTES = 10 * 1024 * 1024; // 10 MB limit

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
  hr: "---",
});
turndown.remove(["script", "style", "noscript", "iframe", "svg"] as any);

function findBrowserExecutable(): string | undefined {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ].filter(Boolean) as string[];

  return candidates.find((p) => fs.existsSync(p));
}

async function fetchHtmlWithBrowser(url: string): Promise<string> {
  const executablePath = findBrowserExecutable();
  if (!executablePath) {
    throw new Error(
      "JS rendering requested (renderJs: true), but no Chrome/Edge executable was found. Set CHROME_PATH."
    );
  }

  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
  });

  try {
    const page = await browser.newPage({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 });
    await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {});
    const html = await page.content();
    if (html.length > MAX_PAYLOAD_BYTES) {
      throw new Error("Rendered DOM exceeded 10 MB limit.");
    }
    return html;
  } finally {
    await browser.close();
  }
}

function extractCleanLinks(doc: Document, baseUrl: string): string[] {
  const seen = new Set<string>();
  const anchors = doc.querySelectorAll("a[href]");
  for (const anchor of anchors) {
    const rawHref = anchor.getAttribute("href")?.trim();
    if (!rawHref || rawHref.startsWith("#") || rawHref.startsWith("javascript:") || rawHref.startsWith("mailto:")) {
      continue;
    }
    try {
      const resolved = new URL(rawHref, baseUrl);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        resolved.hash = "";
        seen.add(resolved.toString());
      }
    } catch {
      // Ignore malformed hrefs
    }
  }
  return Array.from(seen);
}

/**
 * Scrapes a web page or PDF, strips boilerplate, and returns clean Markdown, HTML, and/or links.
 * Protected with SSRF defense, 10 MB payload bounds, SQLite caching, and optional JS rendering.
 */
export async function scrapeUrlToMarkdown(
  targetUrl: string,
  options: ScrapeOptions = {}
): Promise<ScrapeResult> {
  const extractedAt = new Date().toISOString();
  const formats: ScrapeFormat[] = options.formats?.length ? options.formats : ["markdown"];
  const onlyMainContent = options.onlyMainContent !== false;
  const renderJs = Boolean(options.renderJs);
  const maxAge = typeof options.maxAge === "number" ? options.maxAge : 300;

  try {
    // 1. Strict SSRF validation and DNS check
    const safeUrl = await validateTargetUrl(targetUrl);
    const normalizedUrl = safeUrl.toString();

    // 2. Check SQLite response cache
    const cacheKey = crypto
      .createHash("sha256")
      .update(JSON.stringify({ url: normalizedUrl, formats: [...formats].sort(), onlyMainContent, renderJs }))
      .digest("hex");

    if (maxAge > 0) {
      const cached = ScrapeCacheRepository.get<ScrapeResult>(cacheKey, maxAge);
      if (cached) {
        return { ...cached, cached: true };
      }
    }

    // 3. Branch: Headless Browser JS rendering OR Fast HTTP Fetch
    let html = "";
    let pdfBuffer: Uint8Array | null = null;

    if (renderJs) {
      html = await fetchHtmlWithBrowser(normalizedUrl);
    } else {
      const response = await fetch(normalizedUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Cache-Control": "no-cache",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(15000),
      });

      if (!response.ok) {
        throw new Error(`Target returned HTTP status ${response.status}: ${response.statusText}`);
      }

      const contentLength = response.headers.get("content-length");
      if (contentLength && parseInt(contentLength, 10) > MAX_PAYLOAD_BYTES) {
        throw new Error(`Target payload exceeds maximum allowed size of 10 MB (${contentLength} bytes).`);
      }

      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      if (contentType.includes("application/pdf") || normalizedUrl.toLowerCase().endsWith(".pdf")) {
        const arrayBuf = await response.arrayBuffer();
        if (arrayBuf.byteLength > MAX_PAYLOAD_BYTES) {
          throw new Error("Target PDF exceeded 10 MB limit.");
        }
        pdfBuffer = new Uint8Array(arrayBuf);
      } else {
        html = await response.text();
        if (html.length > MAX_PAYLOAD_BYTES) {
          throw new Error("Target response body exceeded 10 MB limit.");
        }
      }
    }

    // 4A. Handle PDF Extraction
    if (pdfBuffer) {
      const { text, totalPages } = await extractText(pdfBuffer, { mergePages: true });
      const cleanText = (text || "").trim();
      const titleFromUrl = decodeURIComponent(safeUrl.pathname.split("/").pop() || "PDF Document");
      const words = cleanText ? cleanText.split(/\s+/).filter(Boolean).length : 0;

      const result: ScrapeResult = {
        success: true,
        url: targetUrl,
        title: titleFromUrl,
        excerpt: `PDF Document (${totalPages} page${totalPages === 1 ? "" : "s"})`,
        markdown: formats.includes("markdown") ? cleanText : "",
        contentType: "pdf",
        cached: false,
        renderedWithJs: false,
        textLength: cleanText.length,
        wordCount: words,
        estimatedTokens: Math.ceil(cleanText.length / 4),
        extractedAt,
      };
      if (maxAge > 0) ScrapeCacheRepository.set(cacheKey, result);
      return result;
    }

    // 4B. Handle HTML Extraction
    const dom = new JSDOM(html, { url: normalizedUrl });
    const doc = dom.window.document;
    const links = formats.includes("links") ? extractCleanLinks(doc, normalizedUrl) : undefined;

    let contentHtml = doc.body?.innerHTML || html;
    let title = doc.title || "Untitled";
    let byline: string | undefined;
    let excerpt: string | undefined;

    if (onlyMainContent) {
      const reader = new Readability(doc, { charThreshold: 20 });
      const article = reader.parse();
      if (article?.content) {
        contentHtml = article.content;
        title = article.title || title;
        byline = article.byline?.trim() || undefined;
        excerpt = article.excerpt?.trim() || undefined;
      }
    }

    const markdown = formats.includes("markdown") ? turndown.turndown(contentHtml).trim() : "";
    const words = markdown ? markdown.split(/\s+/).filter(Boolean).length : 0;

    const result: ScrapeResult = {
      success: true,
      url: targetUrl,
      title: title.trim(),
      byline,
      excerpt,
      markdown,
      ...(formats.includes("html") ? { html: contentHtml } : {}),
      ...(links ? { links } : {}),
      contentType: "html",
      cached: false,
      renderedWithJs: renderJs,
      textLength: markdown.length,
      wordCount: words,
      estimatedTokens: Math.ceil(markdown.length / 4),
      extractedAt,
    };

    if (maxAge > 0) {
      ScrapeCacheRepository.set(cacheKey, result);
    }
    return result;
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

export interface MapResult {
  success: boolean;
  url: string;
  count: number;
  links: string[];
  error?: string;
}

/**
 * Discovers same-domain URLs via sitemap.xml and page anchor extraction.
 */
export async function mapSiteUrls(targetUrl: string, limit = 100): Promise<MapResult> {
  const maxLinks = Math.min(Math.max(1, limit), 500);
  try {
    const safeUrl = await validateTargetUrl(targetUrl);
    const originHost = safeUrl.hostname;
    const discovered = new Set<string>([safeUrl.toString()]);

    // Best-effort sitemap.xml fetch
    try {
      const sitemapUrl = `${safeUrl.origin}/sitemap.xml`;
      await validateTargetUrl(sitemapUrl);
      const res = await fetch(sitemapUrl, {
        headers: { "User-Agent": "MarkScrape/1.0" },
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const xml = await res.text();
        const matches = xml.matchAll(/<loc>\s*(https?:\/\/[^<\s]+)\s*<\/loc>/gi);
        for (const m of matches) {
          if (discovered.size >= maxLinks) break;
          try {
            const u = new URL(m[1]);
            if (u.hostname === originHost) discovered.add(u.toString());
          } catch {
            // ignore malformed sitemap URLs
          }
        }
      }
    } catch {
      // Sitemap optional; fall back to page links
    }

    // Merge links extracted from the target page
    const page = await scrapeUrlToMarkdown(safeUrl.toString(), {
      formats: ["links"],
      onlyMainContent: false,
    });
    if (page.links) {
      for (const link of page.links) {
        if (discovered.size >= maxLinks) break;
        try {
          if (new URL(link).hostname === originHost) discovered.add(link);
        } catch {
          // ignore
        }
      }
    }

    const links = Array.from(discovered).slice(0, maxLinks);
    return { success: true, url: targetUrl, count: links.length, links };
  } catch (err: any) {
    return {
      success: false,
      url: targetUrl,
      count: 0,
      links: [],
      error: err.message || "Failed to map site URLs",
    };
  }
}

export interface BatchScrapeResult {
  success: boolean;
  total: number;
  succeeded: number;
  failed: number;
  results: ScrapeResult[];
}

const MAX_BATCH_URLS = 25;
const BATCH_CONCURRENCY = 5;

/**
 * Scrapes up to 25 URLs concurrently in batches of 5.
 */
export async function batchScrapeUrls(
  urls: string[],
  options: ScrapeOptions = {}
): Promise<BatchScrapeResult> {
  const capped = urls.slice(0, MAX_BATCH_URLS);
  const results: ScrapeResult[] = [];

  for (let i = 0; i < capped.length; i += BATCH_CONCURRENCY) {
    const chunk = capped.slice(i, i + BATCH_CONCURRENCY);
    const chunkResults = await Promise.all(chunk.map((u) => scrapeUrlToMarkdown(u, options)));
    results.push(...chunkResults);
  }

  const succeeded = results.filter((r) => r.success).length;
  return {
    success: true,
    total: results.length,
    succeeded,
    failed: results.length - succeeded,
    results,
  };
}
