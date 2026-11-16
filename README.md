# ⚡ MarkScrape — High-Speed Web-to-Markdown Scraper API for AI

MarkScrape extracts clean, LLM-optimized Markdown from any web page, automatically stripping ads, tracking scripts, and navigation clutter to save token costs and prevent AI hallucinations.

---

## 🚀 Quick Start

### 1. Install Dependencies
```bash
npm install
```

### 2. Test the Engine Locally (CLI)
Scrape any website and see the Markdown output in your terminal:
```bash
npx tsx src/test-cli.ts https://example.com
```

### 3. Start the API Server
```bash
npm run dev
```
The server will start on `http://localhost:3001`.

---

## 📡 API Reference

### Extract Markdown
`POST /v1/scrape`

#### Request:
```bash
curl -X POST http://localhost:3001/v1/scrape \
  -H "Content-Type: application/json" \
  -d '{"url": "https://news.ycombinator.com"}'
```

#### Response:
```json
{
  "success": true,
  "url": "https://news.ycombinator.com",
  "title": "Hacker News",
  "markdown": "# Hacker News\n\n1. Example story title...",
  "textLength": 1420,
  "wordCount": 240,
  "estimatedTokens": 355,
  "extractedAt": "2026-11-17T01:10:00.000Z"
}
```

---

## 💰 Monetization & Pricing Strategy

| Plan | Price | Monthly Scrapes | Target Customer |
| :--- | :--- | :--- | :--- |
| **Starter** | **$29 / month** | 15,000 requests | Solo developers & hobby AI builders |
| **Growth** | **$79 / month** | 75,000 requests | AI startups & niche RAG applications |
| **Scale** | **$199 / month** | 300,000 requests | Established agencies & data teams |

---

## 🗺️ Execution Roadmap

- [x] **Phase 1:** Core scraping engine with JSDOM, Readability & Turndown.
- [x] **Phase 1:** Fastify API endpoints (`/health` and `/v1/scrape`).
- [ ] **Phase 2:** PostgreSQL + Supabase for API Key generation and usage metering.
- [ ] **Phase 2:** Stripe Billing integration for automated recurring payments.
- [ ] **Phase 3:** Next.js Landing page with live URL test playground.
- [ ] **Phase 4:** Distribution launch on Hacker News, Product Hunt, and Reddit.
