# ⚡ MarkScrape — High-Speed Web-to-Markdown Scraper API for AI

MarkScrape extracts clean, LLM-optimized Markdown from any web page, automatically stripping ads, tracking scripts, and navigation clutter to save token costs and prevent AI hallucinations.

---

## 🚀 Quick Start

### 1. Install Dependencies
```bash
pnpm install
```

### 2. Run Test Suites
```bash
# Verify billing & webhook lifecycle
pnpm exec tsx src/test-billing.ts

# Verify API key auth & quota enforcement
pnpm exec tsx src/verifier-test-suite.ts
```

### 3. Start the API Server
```bash
pnpm run dev
```
The server will start on `http://localhost:3001`.

---

## 📡 API Reference

### 1. Scrape Endpoint (Protected)
`POST /v1/scrape`

Headers:
- `X-API-Key: mk_live_...` (or `Authorization: Bearer mk_live_...`)

Request Body:
```json
{
  "url": "https://example.com"
}
```

Response:
```json
{
  "success": true,
  "url": "https://example.com",
  "title": "Example Domain",
  "markdown": "This domain is for use in documentation...",
  "textLength": 1420,
  "wordCount": 240,
  "estimatedTokens": 355,
  "extractedAt": "2026-11-17T02:00:00.000Z"
}
```

Rate Limit Response Headers:
- `X-RateLimit-Limit`: Total monthly quota (e.g. 15,000)
- `X-RateLimit-Remaining`: Requests remaining in the current billing cycle
- `X-RateLimit-Used`: Requests used so far
- `X-RateLimit-Tier`: Current plan (`starter`, `growth`, `scale`, `free`)

---

### 2. API Key Management
* `POST /v1/keys`: Create a new API key (`{ name: "My App", tier: "starter" }`)
* `GET /v1/keys`: List all keys (masked prefix only, hashed secrets protected)
* `GET /v1/keys/usage`: Inspect remaining monthly quota and billing cycle rollover
* `DELETE /v1/keys/:id`: Revoke an API key

---

### 3. Stripe Billing & Subscriptions
* `GET /v1/billing/plans`: View active subscription tiers and request allowances
* `POST /v1/billing/checkout`: Create a Stripe Checkout session (`{ tier: "starter", customerEmail: "user@example.com" }`)
* `POST /v1/billing/webhook`: Handles Stripe subscription events (`checkout.session.completed`, `customer.subscription.deleted`)

---

## 💰 Subscription Plans

| Plan | Price | Monthly Quota | Features |
| :--- | :--- | :--- | :--- |
| **Free** | **$0** | 1,000 requests | Community support, standard speed |
| **Starter** | **$29 / mo** | 15,000 requests | Full markdown extraction, token counters |
| **Growth** | **$79 / mo** | 50,000 requests | Priority processing, higher concurrency |
| **Scale** | **$199 / mo** | 200,000 requests | Dedicated rate limits, direct support |

---

## 🗺️ Project Milestones
- [x] **Phase 1:** Core web-to-markdown extraction engine (`src/engine.ts`).
- [x] **Phase 2:** API Key authentication, SHA-256 storage & monthly quota limiter (`src/keys.ts`).
- [x] **Phase 2:** Stripe Checkout sessions & subscription webhook listeners (`src/billing.ts`).
- [x] **Phase 2:** Automated end-to-end test suite (`src/verifier-test-suite.ts`).
- [ ] **Phase 3:** Developer landing page & live interactive demo playground.
- [ ] **Phase 4:** Production deployment to Vercel/Railway + Stripe live keys.
