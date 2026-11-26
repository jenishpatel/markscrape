# Security Policy

## Supported Versions

MarkScrape is currently in active development. Security fixes are applied to the `main` branch only.

| Version | Supported |
|---------|-----------|
| latest (main) | ✅ |

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Instead, report them privately via one of these channels:

1. **GitHub Security Advisories** (preferred): Go to [Security → Advisories](https://github.com/your-org/markscrape/security/advisories/new) and open a draft advisory.
2. **Email**: Send details to `security@your-org.example.com` with subject `[SECURITY] MarkScrape: <brief description>`.

### What to include

- A clear description of the vulnerability
- Steps to reproduce or a proof-of-concept
- Affected versions/commits
- Potential impact assessment

### Response timeline

- **Acknowledgement**: within 48 hours
- **Initial assessment**: within 7 days
- **Fix & disclosure**: coordinated with reporter, typically within 30 days

We follow responsible disclosure and will credit researchers in release notes unless you request otherwise.

## Scope

In-scope vulnerabilities include:
- SSRF bypass in `validateTargetUrl` (`src/security.ts`)
- Authentication bypass in API key management
- SQL injection in `src/db.ts`
- XSS in the playground (`public/index.html`)
- Remote code execution via any attack surface

Out of scope:
- Rate limit bypass via self-hosted misconfiguration
- Vulnerabilities requiring attacker control of the host server
- Dependencies with no known exploit path against MarkScrape
