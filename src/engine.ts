import crypto from "node:crypto";
import fs from "node:fs";
import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { extractText } from "unpdf";
import { chromium } from "playwright-core";
import { validateTargetUrl } from "./security.js";
import { ScrapeCacheRepository, CrawlJobRepository, SnapshotRepository } from "./db.js";

export type ScrapeFormat = "markdown" | "html" | "links" | "images" | "metadata" | "toc";
export type ScrapeErrorCode = "CAPTCHA_DETECTED" | "BOT_BLOCKED" | "JS_RENDER_REQUIRED";

export interface TocItem {
  level: number;
  heading: string;
}

export interface DiffResult {
  changed: boolean;
  isFirstSnapshot: boolean;
  previousCapturedAt?: string;
  addedLines: string[];
  removedLines: string[];
}

export interface PageMetadata {
  title?: string;
  description?: string;
  ogTitle?: string;
  ogDescription?: string;
  ogImage?: string;
  canonical?: string;
  language?: string;
}

export interface MarkdownChunk {
  heading: string;
  content: string;
  estimatedTokens: number;
}

export interface ScrapeOptions {
  formats?: ScrapeFormat[];
  onlyMainContent?: boolean;
  renderJs?: boolean;
  maxAge?: number; // Cache TTL in seconds (default 300; 0 bypasses cache)
  includeSelector?: string;
  excludeSelectors?: string[];
  chunkSize?: number; // Optional max chars per heading-aware chunk
  section?: string;   // Optional heading name to extract only that section
  maxTokens?: number; // Optional token budget cap (trims cleanly on paragraph boundaries)
  diff?: boolean;     // Compare against previous SQLite snapshot and record new snapshot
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
  images?: string[];
  metadata?: PageMetadata;
  toc?: TocItem[];
  chunks?: MarkdownChunk[];
  diff?: DiffResult;
  contentType?: "html" | "pdf";
  cached?: boolean;
  renderedWithJs?: boolean;
  textLength: number;
  wordCount: number;
  estimatedTokens: number;
  extractedAt: string;
  error?: string;
  errorCode?: ScrapeErrorCode;
}

const MAX_PAYLOAD_BYTES = 10 * 1024 * 1024; // 10 MB limit
const MAX_REDIRECTS = 5;

async function safeFetch(initialUrl: string, accept: string, timeoutMs = 25000): Promise<Response> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await validateTargetUrl(currentUrl);
    const res = await fetch(currentUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Accept: accept,
        "Accept-Language": "en-US,en;q=0.9",
        "Cache-Control": "no-cache",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) break;
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    return res;
  }
  throw new Error(`Too many HTTP redirects (max ${MAX_REDIRECTS}).`);
}
const DEFAULT_NOISE_SELECTORS = [
  '[class*="cookie-banner"]',
  '[id*="cookie-banner"]',
  '[id*="onetrust"]',
  '[aria-label*="cookie" i]',
];

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
  hr: "---",
});
turndown.use(gfm);
turndown.remove(["script", "style", "noscript", "iframe", "svg"] as any);

// Preserve syntax-highlighting language hints on <pre><code> blocks even when inner spans exist
turndown.addRule("fencedCodeWithLang", {
  filter: (node: any) => node.nodeName === "PRE" && node.querySelector("code"),
  replacement: (_content: string, node: any) => {
    const codeEl = node.querySelector("code");
    const classStr = `${codeEl?.className || ""} ${node.className || ""}`;
    const langMatch = classStr.match(/(?:language-|lang-)([a-z0-9_+-]+)/i);
    const lang = langMatch ? langMatch[1].toLowerCase() : "";
    const codeText = (codeEl?.textContent || node.textContent || "").replace(/\n$/, "");
    return `\n\n\`\`\`${lang}\n${codeText}\n\`\`\`\n\n`;
  },
});

// Convert non-GFM layout tables (no <thead> or <th>, e.g. Hacker News) into clean text instead of raw HTML
function isLayoutTable(node: any): boolean {
  if (node.nodeName !== "TABLE") return false;
  if (node.querySelector("thead")) return false;
  const firstRow = node.querySelector("tr");
  return !firstRow || !firstRow.querySelector("th");
}

turndown.addRule("layoutTable", {
  filter: (node: any) => isLayoutTable(node),
  replacement: (content: string) => `\n\n${content.replace(/\n{3,}/g, "\n\n").trim()}\n\n`,
});

turndown.addRule("layoutTableRow", {
  filter: (node: any) => node.nodeName === "TR" && isLayoutTable(node.closest("table")),
  replacement: (content: string) => {
    const clean = content.replace(/\s+/g, " ").trim();
    return clean ? `${clean}\n` : "";
  },
});

turndown.addRule("layoutTableCell", {
  filter: (node: any) => (node.nodeName === "TD" || node.nodeName === "TH") && isLayoutTable(node.closest("table")),
  replacement: (content: string) => {
    const clean = content.replace(/\n+/g, " ").trim();
    return clean ? `${clean} ` : "";
  },
});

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
    // Skip heavy non-text assets and enforce SSRF validation on all subrequests/redirects
    await page.route("**/*", async (route) => {
      const req = route.request();
      if (["image", "media", "font"].includes(req.resourceType())) {
        return route.abort();
      }
      const reqUrl = req.url();
      if (reqUrl === "about:blank") {
        return route.continue();
      }
      try {
        await validateTargetUrl(reqUrl);
        return route.continue();
      } catch {
        return route.abort();
      }
    });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 });
    await page.waitForTimeout(400);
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

function extractCleanImages(doc: Document, baseUrl: string): string[] {
  const seen = new Set<string>();
  const imgs = doc.querySelectorAll("img[src]");
  for (const img of imgs) {
    const rawSrc = img.getAttribute("src")?.trim();
    if (!rawSrc || rawSrc.startsWith("data:")) continue;
    try {
      const resolved = new URL(rawSrc, baseUrl);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        seen.add(resolved.toString());
      }
    } catch {}
  }
  return Array.from(seen);
}

function extractMetadata(doc: Document, baseUrl: string): PageMetadata {
  const getMeta = (attr: string, val: string): string | undefined =>
    doc.querySelector(`meta[${attr}="${val}"]`)?.getAttribute("content")?.trim() || undefined;

  const canonicalRaw = doc.querySelector('link[rel="canonical"]')?.getAttribute("href")?.trim();
  let canonical: string | undefined;
  if (canonicalRaw) {
    try {
      canonical = new URL(canonicalRaw, baseUrl).toString();
    } catch {}
  }

  return {
    title: doc.title?.trim() || undefined,
    description: getMeta("name", "description"),
    ogTitle: getMeta("property", "og:title"),
    ogDescription: getMeta("property", "og:description"),
    ogImage: getMeta("property", "og:image"),
    canonical,
    language: doc.documentElement?.getAttribute("lang")?.trim() || undefined,
  };
}

export function extractToc(markdown: string): TocItem[] {
  const toc: TocItem[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const m = line.match(/^(#{1,3})\s+(.+)$/);
    if (m) toc.push({ level: m[1].length, heading: m[2].trim() });
  }
  return toc;
}

export function filterMarkdownSection(markdown: string, sectionQuery: string): string {
  const query = sectionQuery.trim().toLowerCase();
  if (!query) return markdown;
  const lines = markdown.split(/\r?\n/);
  let captureLevel = 0;
  const captured: string[] = [];

  for (const line of lines) {
    const m = line.match(/^(#{1,6})\s+(.+)$/);
    if (m) {
      const level = m[1].length;
      const title = m[2].trim().toLowerCase();
      if (captureLevel === 0 && title.includes(query)) {
        captureLevel = level;
        captured.push(line);
        continue;
      }
      if (captureLevel > 0 && level <= captureLevel) {
        break;
      }
    }
    if (captureLevel > 0) captured.push(line);
  }
  return captured.length > 0 ? captured.join("\n").trim() : markdown;
}

export function trimToTokenBudget(markdown: string, maxTokens: number): string {
  const maxChars = Math.max(100, maxTokens * 4);
  if (markdown.length <= maxChars) return markdown;
  const paras = markdown.split(/\n\n+/);
  let out = "";
  for (const p of paras) {
    if (out && out.length + p.length + 2 > maxChars) break;
    if (!out && p.length > maxChars) {
      out = p.slice(0, maxChars);
      break;
    }
    out = out ? `${out}\n\n${p}` : p;
  }
  return `${out.trim()}\n\n...[truncated to ~${maxTokens} tokens]`;
}

function computeLineDiff(prevMarkdown: string, nextMarkdown: string): { addedLines: string[]; removedLines: string[] } {
  const prevSet = new Set(prevMarkdown.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  const nextSet = new Set(nextMarkdown.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  const addedLines = [...nextSet].filter((l) => !prevSet.has(l)).slice(0, 100);
  const removedLines = [...prevSet].filter((l) => !nextSet.has(l)).slice(0, 100);
  return { addedLines, removedLines };
}

export function detectAntiBotOrJsShell(
  html: string,
  statusCode: number,
  markdown: string,
  renderJs: boolean
): { errorCode: ScrapeErrorCode; error: string } | null {
  if (/cf-browser-verification|cf_chl_opt|g-recaptcha|hcaptcha\.com\/1\/api\.js|challenges\.cloudflare\.com\/turnstile/i.test(html) ||
      (/Just a moment\.\.\./i.test(html) && html.length < 30000)) {
    return {
      errorCode: "CAPTCHA_DETECTED",
      error: "Target page presented a CAPTCHA or Cloudflare bot challenge (CAPTCHA_DETECTED).",
    };
  }
  if (statusCode === 403 || statusCode === 429) {
    return {
      errorCode: "BOT_BLOCKED",
      error: `Target blocked the request with HTTP ${statusCode} (BOT_BLOCKED).`,
    };
  }
  if (
    !renderJs &&
    markdown.length < 60 &&
    (/<div[^>]+id=["'](?:root|app|__next)["'][^>]*>\s*<\/div>/i.test(html) || /enable javascript to run this app/i.test(html))
  ) {
    return {
      errorCode: "JS_RENDER_REQUIRED",
      error: "Target returned an empty JavaScript SPA shell. Retry with renderJs: true (JS_RENDER_REQUIRED).",
    };
  }
  return null;
}

/**
 * Splits Markdown cleanly along #, ##, ### heading boundaries for RAG vector indexing.
 */
export function chunkMarkdownByHeading(markdown: string, maxChunkSize = 1000): MarkdownChunk[] {
  const limit = Math.max(200, maxChunkSize);
  const lines = markdown.split(/\r?\n/);
  const sections: { heading: string; text: string }[] = [];
  let currentHeading = "Introduction";
  let buffer: string[] = [];

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const text = buffer.join("\n").trim();
      if (text) sections.push({ heading: currentHeading, text });
      currentHeading = headingMatch[2].trim();
      buffer = [line];
    } else {
      buffer.push(line);
    }
  }
  const tail = buffer.join("\n").trim();
  if (tail) sections.push({ heading: currentHeading, text: tail });

  const chunks: MarkdownChunk[] = [];
  for (const sec of sections) {
    if (sec.text.length <= limit) {
      chunks.push({
        heading: sec.heading,
        content: sec.text,
        estimatedTokens: Math.ceil(sec.text.length / 4),
      });
      continue;
    }
    // Split oversized section on paragraph boundaries while keeping Markdown tables intact
    const paragraphs = sec.text.split(/\n\n+/);
    let current = "";
    const pushChunk = (text: string) => {
      const trimmed = text.trim();
      if (trimmed) {
        chunks.push({
          heading: sec.heading,
          content: trimmed,
          estimatedTokens: Math.ceil(trimmed.length / 4),
        });
      }
    };

    for (const para of paragraphs) {
      const paraLines = para.split("\n");
      const isTable = paraLines.length >= 2 && paraLines[0].trim().startsWith("|") && /^\|[\s:-]+\|/.test(paraLines[1].trim());

      if (isTable && para.length > limit) {
        if (current) {
          pushChunk(current);
          current = "";
        }
        // Repeat table header + separator on every split table chunk so no row is orphaned
        const tableHeader = `${paraLines[0]}\n${paraLines[1]}`;
        let tableBuf = tableHeader;
        for (const row of paraLines.slice(2)) {
          if (tableBuf.length + row.length + 1 > limit && tableBuf !== tableHeader) {
            pushChunk(tableBuf);
            tableBuf = `${tableHeader}\n${row}`;
          } else {
            tableBuf += `\n${row}`;
          }
        }
        pushChunk(tableBuf);
        continue;
      }

      if (current && current.length + para.length + 2 > limit) {
        pushChunk(current);
        current = para;
      } else {
        current = current ? `${current}\n\n${para}` : para;
      }
    }
    pushChunk(current);
  }
  return chunks;
}

/**
 * Converts raw HTML into clean GFM Markdown with selector filtering and Readability.
 */
export function parseHtmlToMarkdown(
  html: string,
  baseUrl: string,
  options: Pick<
    ScrapeOptions,
    "formats" | "onlyMainContent" | "includeSelector" | "excludeSelectors" | "chunkSize" | "section" | "maxTokens"
  > = {}
): {
  title: string;
  byline?: string;
  excerpt?: string;
  contentHtml: string;
  markdown: string;
  links?: string[];
  images?: string[];
  metadata?: PageMetadata;
  toc?: TocItem[];
  chunks?: MarkdownChunk[];
} {
  const formats = options.formats?.length ? options.formats : ["markdown"];
  const onlyMainContent = options.onlyMainContent !== false;
  const dom = new JSDOM(html, { url: baseUrl });
  const doc = dom.window.document;
  const metadata = formats.includes("metadata") ? extractMetadata(doc, baseUrl) : undefined;

  // Strip cookie banners + caller-provided excludeSelectors
  const toRemove = [...DEFAULT_NOISE_SELECTORS, ...(options.excludeSelectors || [])];
  for (const sel of toRemove) {
    try {
      doc.querySelectorAll(sel).forEach((el) => el.remove());
    } catch {
      // Ignore invalid CSS selector syntax from caller
    }
  }

  let links: string[] | undefined;
  let images: string[] | undefined;
  let contentHtml = doc.body?.innerHTML || html;
  let title = doc.title || "Untitled";
  let byline: string | undefined;
  let excerpt: string | undefined;

  if (options.includeSelector) {
    try {
      const matched = Array.from(doc.querySelectorAll(options.includeSelector));
      if (matched.length > 0) {
        contentHtml = matched.map((el) => el.outerHTML).join("\n");
        if (formats.includes("links") || formats.includes("images")) {
          const subDom = new JSDOM(contentHtml, { url: baseUrl });
          if (formats.includes("links")) links = extractCleanLinks(subDom.window.document, baseUrl);
          if (formats.includes("images")) images = extractCleanImages(subDom.window.document, baseUrl);
        }
      }
    } catch {
      // Ignore invalid includeSelector
    }
  } else if (onlyMainContent) {
    // Clone doc BEFORE passing to Readability — it mutates the DOM in-place
    // which would strip links/images needed by extractCleanLinks/extractCleanImages
    const reader = new Readability(doc.cloneNode(true) as Document, { charThreshold: 20 });
    const article = reader.parse();
    if (article?.content) {
      contentHtml = article.content;
      title = article.title || title;
      byline = article.byline?.trim() || undefined;
      excerpt = article.excerpt?.trim() || undefined;
    }
  }

  if (formats.includes("links") && !links) {
    links = extractCleanLinks(doc, baseUrl);
  }
  if (formats.includes("images") && !images) {
    images = extractCleanImages(doc, baseUrl);
  }

  let markdown = formats.includes("markdown") ? turndown.turndown(contentHtml).trim() : "";
  const toc = markdown && (formats.includes("toc") || options.section || options.maxTokens)
    ? extractToc(markdown)
    : undefined;
  if (options.section && markdown) {
    markdown = filterMarkdownSection(markdown, options.section);
  }
  if (options.maxTokens && options.maxTokens > 0 && markdown) {
    markdown = trimToTokenBudget(markdown, options.maxTokens);
  }
  const chunks = options.chunkSize && markdown ? chunkMarkdownByHeading(markdown, options.chunkSize) : undefined;

  return { title: title.trim(), byline, excerpt, contentHtml, markdown, links, images, metadata, toc, chunks };
}

/**
 * Scrapes a web page or PDF, strips boilerplate, and returns clean Markdown, HTML, links, and/or RAG chunks.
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
    const safeUrl = await validateTargetUrl(targetUrl);
    const normalizedUrl = safeUrl.toString();

    const maxAge = options.diff ? 0 : (typeof options.maxAge === "number" ? options.maxAge : 300);

    const cacheKey = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          url: normalizedUrl,
          formats: [...formats].sort(),
          onlyMainContent,
          renderJs,
          includeSelector: options.includeSelector || null,
          excludeSelectors: options.excludeSelectors || null,
          chunkSize: options.chunkSize || null,
          section: options.section || null,
          maxTokens: options.maxTokens || null,
        })
      )
      .digest("hex");

    if (maxAge > 0) {
      const cached = ScrapeCacheRepository.get<ScrapeResult>(cacheKey, maxAge);
      if (cached) {
        return { ...cached, cached: true };
      }
    }

    let html = "";
    let httpStatus = 200;
    let pdfBuffer: Uint8Array | null = null;

    if (renderJs) {
      html = await fetchHtmlWithBrowser(normalizedUrl);
    } else {
      const response = await safeFetch(
        normalizedUrl,
        "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,*/*;q=0.8",
        25000
      );
      httpStatus = response.status;

      if (!response.ok) {
        const errBody = await response.text().catch(() => "");
        const blockCheck = detectAntiBotOrJsShell(errBody, httpStatus, "", false);
        if (blockCheck) {
          const err = new Error(blockCheck.error) as any;
          err.errorCode = blockCheck.errorCode;
          throw err;
        }
        throw new Error(`Target returned HTTP status ${response.status}: ${response.statusText}`);
      }

      const contentLength = response.headers.get("content-length");
      if (contentLength && parseInt(contentLength, 10) > MAX_PAYLOAD_BYTES) {
        throw new Error(`Target payload exceeds maximum allowed size of 10 MB (${contentLength} bytes).`);
      }

      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      if (contentType.includes("application/pdf") || safeUrl.pathname.toLowerCase().endsWith(".pdf")) {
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

    if (pdfBuffer) {
      const { text, totalPages } = await extractText(pdfBuffer, { mergePages: true });
      let cleanText = (text || "").trim();
      if (options.maxTokens && options.maxTokens > 0 && cleanText) {
        cleanText = trimToTokenBudget(cleanText, options.maxTokens);
      }
      let titleFromUrl = "PDF Document";
      try {
        titleFromUrl = decodeURIComponent(safeUrl.pathname.split("/").pop() || "PDF Document");
      } catch {
        titleFromUrl = safeUrl.pathname.split("/").pop() || "PDF Document";
      }
      const words = cleanText ? cleanText.split(/\s+/).filter(Boolean).length : 0;
      const chunks =
        options.chunkSize && cleanText ? chunkMarkdownByHeading(cleanText, options.chunkSize) : undefined;

      const result: ScrapeResult = {
        success: true,
        url: targetUrl,
        title: titleFromUrl,
        excerpt: `PDF Document (${totalPages} page${totalPages === 1 ? "" : "s"})`,
        markdown: formats.includes("markdown") ? cleanText : "",
        ...(chunks ? { chunks } : {}),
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

    const parsed = parseHtmlToMarkdown(html, normalizedUrl, options);
    const blockCheck = detectAntiBotOrJsShell(html, httpStatus, parsed.markdown, renderJs);
    if (blockCheck) {
      const err = new Error(blockCheck.error) as any;
      err.errorCode = blockCheck.errorCode;
      throw err;
    }

    let diffResult: DiffResult | undefined;
    if (options.diff) {
      // Include section/maxTokens in snapshot key so filtered/trimmed scrapes don't overwrite full-page snapshots
      const snapshotKey = `${normalizedUrl}|s=${options.section || ""}|t=${options.maxTokens || ""}`;
      const urlHash = crypto.createHash("sha256").update(snapshotKey).digest("hex");
      const contentHash = crypto.createHash("sha256").update(parsed.markdown).digest("hex");
      const prev = SnapshotRepository.get(urlHash);
      if (!prev) {
        diffResult = { changed: true, isFirstSnapshot: true, addedLines: [], removedLines: [] };
      } else if (prev.content_hash === contentHash) {
        diffResult = {
          changed: false,
          isFirstSnapshot: false,
          previousCapturedAt: prev.captured_at,
          addedLines: [],
          removedLines: [],
        };
      } else {
        const { addedLines, removedLines } = computeLineDiff(prev.markdown, parsed.markdown);
        diffResult = {
          changed: true,
          isFirstSnapshot: false,
          previousCapturedAt: prev.captured_at,
          addedLines,
          removedLines,
        };
      }
      SnapshotRepository.save(urlHash, normalizedUrl, contentHash, parsed.markdown);
    }

    const words = parsed.markdown ? parsed.markdown.split(/\s+/).filter(Boolean).length : 0;

    const result: ScrapeResult = {
      success: true,
      url: targetUrl,
      title: parsed.title,
      byline: parsed.byline,
      excerpt: parsed.excerpt,
      markdown: parsed.markdown,
      ...(formats.includes("html") ? { html: parsed.contentHtml } : {}),
      ...(parsed.links ? { links: parsed.links } : {}),
      ...(parsed.images ? { images: parsed.images } : {}),
      ...(parsed.metadata ? { metadata: parsed.metadata } : {}),
      ...(parsed.toc ? { toc: parsed.toc } : {}),
      ...(parsed.chunks ? { chunks: parsed.chunks } : {}),
      ...(diffResult ? { diff: diffResult } : {}),
      contentType: "html",
      cached: false,
      renderedWithJs: renderJs,
      textLength: parsed.markdown.length,
      wordCount: words,
      estimatedTokens: Math.ceil(parsed.markdown.length / 4),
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
      ...(err.errorCode ? { errorCode: err.errorCode } : {}),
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

    try {
      const sitemapUrl = `${safeUrl.origin}/sitemap.xml`;
      const res = await safeFetch(sitemapUrl, "application/xml,text/xml,*/*;q=0.8", 5000);
      if (res.ok) {
        const xml = await res.text();
        const matches = xml.matchAll(/<loc>\s*(https?:\/\/[^<\s]+)\s*<\/loc>/gi);
        for (const m of matches) {
          if (discovered.size >= maxLinks) break;
          try {
            const u = new URL(m[1]);
            if (u.hostname === originHost) discovered.add(u.toString());
          } catch {}
        }
      }
    } catch {}

    const page = await scrapeUrlToMarkdown(safeUrl.toString(), {
      formats: ["links"],
      onlyMainContent: false,
    });
    if (page.links) {
      for (const link of page.links) {
        if (discovered.size >= maxLinks) break;
        try {
          if (new URL(link).hostname === originHost) discovered.add(link);
        } catch {}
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

export interface LlmsTxtResult {
  success: boolean;
  url: string;
  pageCount: number;
  llmsTxt: string;
  llmsFullTxt: string;
  error?: string;
}

/**
 * Generates standard llms.txt index and llms-full.txt combined Markdown for a site (capped at 25 pages).
 */
export async function generateLlmsTxt(targetUrl: string, limit = 15): Promise<LlmsTxtResult> {
  const maxPages = Math.min(Math.max(1, limit), MAX_BATCH_URLS);
  const mapped = await mapSiteUrls(targetUrl, maxPages);
  if (!mapped.success) {
    return { success: false, url: targetUrl, pageCount: 0, llmsTxt: "", llmsFullTxt: "", error: mapped.error };
  }

  const batch = await batchScrapeUrls(mapped.links.slice(0, maxPages), {
    formats: ["markdown"],
    onlyMainContent: true,
    maxAge: 300,
  });

  const validPages = batch.results.filter((r) => r.success && r.markdown);
  const siteTitle = validPages[0]?.title || new URL(targetUrl).hostname;
  const siteSummary = validPages[0]?.excerpt || `Documentation & content indexed from ${targetUrl}`;

  const indexLines = [
    `# ${siteTitle}`,
    "",
    `> ${siteSummary}`,
    "",
    "## Pages",
    ...validPages.map((p) => {
      const desc = (p.excerpt || p.markdown.slice(0, 120)).replace(/\s+/g, " ").trim();
      return `- [${p.title}](${p.url}): ${desc}`;
    }),
  ];

  const fullSections = validPages.map(
    (p) => `# ${p.title}\nSource: ${p.url}\n\n${p.markdown}`
  );

  return {
    success: true,
    url: targetUrl,
    pageCount: validPages.length,
    llmsTxt: indexLines.join("\n"),
    llmsFullTxt: fullSections.join("\n\n---\n\n"),
  };
}

export interface CrawlOptions {
  limit?: number;
  maxDepth?: number;
  includePaths?: string[];
  excludePaths?: string[];
  scrapeOptions?: ScrapeOptions;
  apiKeyId?: string;
}

export interface CrawlJobStatus {
  success: boolean;
  jobId: string;
  url: string;
  apiKeyId?: string;
  status: "running" | "completed" | "failed";
  total: number;
  completed: number;
  results: ScrapeResult[];
  error?: string;
}

const MAX_CRAWL_PAGES = 50;
const MAX_CRAWL_DEPTH = 3;
const MAX_CONCURRENT_CRAWLS = 3;
let activeCrawlJobs = 0;

function matchesPathFilters(pathname: string, includePaths?: string[], excludePaths?: string[]): boolean {
  if (excludePaths?.some((p) => pathname.includes(p))) return false;
  if (includePaths && includePaths.length > 0) {
    return includePaths.some((p) => pathname.includes(p));
  }
  return true;
}

/**
 * Starts an async SQLite-backed BFS site crawl job and returns its jobId immediately.
 */
export async function startCrawlJob(targetUrl: string, options: CrawlOptions = {}): Promise<{
  success: boolean;
  jobId?: string;
  status?: "running";
  url: string;
  error?: string;
}> {
  try {
    if (activeCrawlJobs >= MAX_CONCURRENT_CRAWLS) {
      return {
        success: false,
        url: targetUrl,
        error: `Too many concurrent crawl jobs running (max ${MAX_CONCURRENT_CRAWLS}). Please retry shortly.`,
      };
    }

    const safeRoot = await validateTargetUrl(targetUrl);
    const rootStr = safeRoot.toString();
    const limit = Math.min(Math.max(1, options.limit || 10), MAX_CRAWL_PAGES);
    const maxDepth = Math.min(Math.max(0, options.maxDepth ?? 2), MAX_CRAWL_DEPTH);
    const jobId = `crawl_${crypto.randomUUID()}`;

    CrawlJobRepository.create(jobId, rootStr, options.apiKeyId);
    activeCrawlJobs++;

    // Run BFS crawl in background without blocking HTTP response
    void (async () => {
      const visited = new Set<string>([rootStr]);
      const queue: Array<{ url: string; depth: number }> = [{ url: rootStr, depth: 0 }];
      const results: ScrapeResult[] = [];

      try {
        while (queue.length > 0 && results.length < limit) {
          const batchSize = Math.min(3, limit - results.length, queue.length);
          const batch = queue.splice(0, batchSize);

          const scraped = await Promise.all(
            batch.map((item) =>
              scrapeUrlToMarkdown(item.url, {
                ...options.scrapeOptions,
                formats: ["markdown", "links", "metadata"],
                renderJs: false,
              }).then((res) => ({ res, depth: item.depth }))
            )
          );

          for (const { res, depth } of scraped) {
            results.push(res);
            if (res.success && depth < maxDepth && res.links) {
              for (const nextLink of res.links) {
                if (visited.size >= limit * 2) break;
                try {
                  const u = new URL(nextLink);
                  if (
                    u.hostname === safeRoot.hostname &&
                    !visited.has(u.toString()) &&
                    matchesPathFilters(u.pathname, options.includePaths, options.excludePaths)
                  ) {
                    visited.add(u.toString());
                    queue.push({ url: u.toString(), depth: depth + 1 });
                  }
                } catch {}
              }
            }
          }

          CrawlJobRepository.update(jobId, "running", Math.min(visited.size, limit), results.length, results);
        }

        CrawlJobRepository.update(jobId, "completed", results.length, results.length, results);
      } catch (err: any) {
        CrawlJobRepository.update(jobId, "failed", results.length, results.length, results, err.message);
      } finally {
        activeCrawlJobs = Math.max(0, activeCrawlJobs - 1);
      }
    })();

    return { success: true, jobId, status: "running", url: rootStr };
  } catch (err: any) {
    return { success: false, url: targetUrl, error: err.message || "Invalid crawl target URL" };
  }
}

export function getCrawlJob(jobId: string): CrawlJobStatus | null {
  const row = CrawlJobRepository.findById(jobId);
  if (!row) return null;
  let results: ScrapeResult[] = [];
  try {
    results = JSON.parse(row.results_json);
  } catch {}
  return {
    success: true,
    jobId: row.id,
    url: row.root_url,
    ...(row.api_key_id ? { apiKeyId: row.api_key_id } : {}),
    status: row.status,
    total: row.total,
    completed: row.completed,
    results,
    ...(row.error ? { error: row.error } : {}),
  };
}
