# ⚡ MarkScrape

Fast, self-hostable **Web-to-Markdown, PDF & `llms.txt` API** for AI agents and RAG pipelines.

Built with TypeScript, Fastify, Mozilla Readability, `turndown-plugin-gfm`, SQLite WAL caching, and an SSRF security firewall—with **zero credit multipliers**.

---

## ✨ Features

* **Clean GFM Markdown:** Preserves Markdown tables (`| col | col |`) and `<pre><code>` language fences (` ```typescript `, ` ```python `).
* **Zero-Friction `GET /r/*`:** Hit `GET /r/https://example.com` in any browser or `curl` to get raw `text/markdown` instantly.
* **Custom CSS Selectors:** Pass `includeSelector` / `excludeSelectors` (and auto-strips common cookie banners).
* **Headless JS & PDF Support:** Optional `renderJs: true` via `playwright-core` for SPAs, plus automatic PDF-to-text via `unpdf`.
* **Site Mapper, Batch & Auto-`llms.txt`:** `POST /v1/map`, `POST /v1/batch/scrape` (up to 25 URLs), and `POST /v1/llms-txt` (`llms.txt` + `llms-full.txt`).
* **Heading-Aware RAG Chunking:** Pass `chunkSize` to get clean chunks split on `#` / `##` / `###` boundaries.
* **Security Hardened:** DNS-resolving SSRF firewall (blocks loopback, private LANs, cloud metadata `169.254.169.254`, and unsafe redirects), 10 MB payload cap, SHA-256 hashed API keys, and DOMPurify-sanitized playground preview.

---

## 🚀 Quick Start

```bash
pnpm install
pnpm run dev
```

Open **[http://localhost:3001](http://localhost:3001)** for the interactive Playground UI.

### Docker (1-Command Run)
```bash
docker build -t markscrape .
docker run -p 3001:3001 -e ADMIN_SECRET=your_secret markscrape
```

---

## 📡 API Reference

### 1. Instant URL Reader (Keyless)
```bash
curl http://localhost:3001/r/https://example.com
# Optional Jina-style selector headers:
# -H "X-Target-Selector: article.docs" -H "X-Remove-Selector: nav, footer"
```

### 2. Full Scrape (`POST /v1/scrape`)
```bash
curl -X POST http://localhost:3001/v1/scrape \
  -H "Content-Type: application/json" \
  -H "X-API-Key: mk_live_..." \
  -d '{
    "url": "https://example.com",
    "formats": ["markdown", "links", "images", "metadata"],
    "onlyMainContent": true,
    "renderJs": false,
    "chunkSize": 1000,
    "maxAge": 300
  }'
```

### 3. Site Crawler, Mapper, Batch & `llms.txt`
* `POST /v1/crawl` — `{ "url": "https://docs.example.com", "limit": 20, "maxDepth": 2 }` -> returns `jobId` (`202 Accepted`)
* `GET /v1/crawl/:id` — Poll crawl job status (`running` / `completed`) and results
* `POST /v1/map` — `{ "url": "https://docs.example.com", "limit": 100 }`
* `POST /v1/batch/scrape` — `{ "urls": ["https://...", "https://..."] }` *(max 25)*
* `POST /v1/llms-txt` — `{ "url": "https://docs.example.com", "limit": 15 }`

---

## 🔒 Production Security Checklist

Before exposing MarkScrape on the public internet:
1. Set `NODE_ENV=production` and a strong `ADMIN_SECRET` in `.env` (locks down `POST /v1/keys` to `free` tier only and requires `x-admin-secret` on `GET /v1/keys` and `DELETE /v1/keys/:id`).
2. Lower the global IP rate limit in `src/index.ts` (e.g. `60/min`) and put Cloudflare in front of your domain.

---

## 🧪 Tests

```bash
pnpm run build
pnpm run test
pnpm run test:e2e
pnpm exec tsx src/test-ab-pro.ts
pnpm exec tsx src/test-p2-freemium.ts
```

## 📄 License
[MIT](LICENSE)
