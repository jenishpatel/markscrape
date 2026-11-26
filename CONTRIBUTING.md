# Contributing to MarkScrape

Thank you for your interest! MarkScrape is 100% free and open-source, and we welcome all contributions.

## Quick Start

```bash
git clone https://github.com/jenishpatel/markscrape.git
cd markscrape
pnpm install
pnpm run dev        # start dev server on http://localhost:3001
```

## Development Workflow

1. **Fork & branch** — create a feature branch from `main`
2. **Code** — TypeScript strict mode; no `any` without a comment
3. **Test** — run the test suite before opening a PR:
   ```bash
   pnpm run build
   pnpm exec tsx src/test-free-mode.ts
   pnpm exec tsx src/test-ssrf.ts
   pnpm exec tsx src/test-ai-dx.ts
   ```
4. **PR** — keep the description concise; link to any related issues

## Code Style

- **TypeScript strict**: no implicit `any`, no `!` without justification
- **ESM imports**: always include the `.js` extension
- **No paid-plan code**: MarkScrape is 100% free — do not add billing, Stripe, or tier-gating logic
- **Security first**: all external URLs must go through `validateTargetUrl` from `src/security.ts`

## Project Structure

```
src/
  index.ts       — Fastify server & routes
  engine.ts      — Core scraping engine (HTML→Markdown, PDF, crawl)
  security.ts    — SSRF firewall (validateTargetUrl)
  keys.ts        — API key management
  db.ts          — SQLite (better-sqlite3)
  mcp.ts         — Stdio MCP server (JSON-RPC)
public/
  index.html     — Interactive playground UI
```

## Reporting Bugs

Use [GitHub Issues](https://github.com/jenishpatel/markscrape/issues). Include:
- Node.js and pnpm versions
- Steps to reproduce
- Expected vs. actual behaviour
- Relevant logs

For security vulnerabilities, see [SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
