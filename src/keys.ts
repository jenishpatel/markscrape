import crypto from "node:crypto";
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";
import { ApiKeyRepository, type DbApiKeyRecord } from "./db.js";

/** Timing-safe string comparison to prevent secret enumeration via timing attacks */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch {
    return false;
  }
}

/**
 * Supported API subscription tiers and their monthly request quotas
 */
export type Tier = "free" | "starter" | "growth" | "scale";

export const TIER_LIMITS: Record<Tier, number> = {
  free: 1_000_000_000,
  starter: 15000,
  growth: 50000,
  scale: 200000,
};

/**
 * In-memory / Application record for an API key
 */
export interface ApiKeyRecord {
  id: string;
  name: string;
  keyPrefix: string;
  hashedKey: string;
  tier: Tier;
  requestLimit: number;
  requestsUsed: number;
  periodStart: string; // ISO timestamp
  createdAt: string;   // ISO timestamp
  updatedAt: string;   // ISO timestamp
  active: boolean;
  customerEmail?: string;
  customerId?: string;
}

export type PublicApiKeyRecord = Omit<ApiKeyRecord, "hashedKey">;

export interface CreateKeyOptions {
  name?: string;
  tier?: Tier | string;
  customLimit?: number;
  customerEmail?: string;
  customerId?: string;
}

export interface ValidateResult {
  valid: boolean;
  record?: ApiKeyRecord;
  error?: string;
  statusCode?: number;
  remaining?: number;
}

export interface MeterResult {
  success: boolean;
  remaining: number;
  used: number;
  limit: number;
}

// Augment FastifyRequest
declare module "fastify" {
  interface FastifyRequest {
    apiKey?: ApiKeyRecord;
    apiKeyRemaining?: number;
  }
}

/**
 * Maps a SQLite database row to the ApiKeyRecord model
 */
function toModel(row: DbApiKeyRecord): ApiKeyRecord {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.key_prefix,
    hashedKey: row.hashed_key,
    tier: (row.tier as Tier) || "free",
    requestLimit: row.request_limit,
    requestsUsed: row.requests_used,
    periodStart: row.billing_cycle_start,
    createdAt: row.created_at,
    updatedAt: row.created_at,
    active: row.is_active === 1,
    customerEmail: row.customer_email || undefined,
    customerId: row.customer_id || undefined,
  };
}

/**
 * Cryptographically hashes an API key with SHA-256
 */
export function hashApiKey(key: string): string {
  return crypto.createHash("sha256").update(key.trim()).digest("hex");
}

/**
 * Normalizes input tier — defaults to "free" (no paid plans)
 */
export function normalizeKeyTier(tierInput?: string): Tier {
  if (!tierInput) return "free";
  const normalized = tierInput.trim().toLowerCase();
  if (normalized === "free" || normalized === "starter" || normalized === "growth" || normalized === "scale") {
    return normalized as Tier;
  }
  return "free";
}

/**
 * Resets monthly usage if 30 days or calendar month cycle has rolled over
 */
export function checkAndResetPeriod(record: ApiKeyRecord): boolean {
  const start = new Date(record.periodStart).getTime();
  const now = Date.now();
  const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

  if (now - start >= THIRTY_DAYS_MS) {
    const newStart = new Date(now).toISOString();
    record.requestsUsed = 0;
    record.periodStart = newStart;
    ApiKeyRepository.resetUsage(record.id, newStart);
    return true;
  }
  return false;
}

/**
 * Generates a new API key, stores it in SQLite, and returns the raw key once.
 */
export async function generateApiKey(options: CreateKeyOptions = {}): Promise<{
  rawKey: string;
  record: ApiKeyRecord;
}> {
  const rawSecret = crypto.randomBytes(24).toString("hex");
  const rawKey = `mk_live_${rawSecret}`;
  const hashedKey = hashApiKey(rawKey);

  const tier = normalizeKeyTier(options.tier);
  const requestLimit = options.customLimit || TIER_LIMITS[tier];
  const now = new Date().toISOString();
  const id = `key_${crypto.randomUUID()}`;
  const keyPrefix = `mk_live_${rawSecret.slice(0, 6)}...${rawSecret.slice(-4)}`;

  ApiKeyRepository.create({
    id,
    name: options.name || `${tier.toUpperCase()} Key`,
    key_prefix: keyPrefix,
    hashed_key: hashedKey,
    tier,
    request_limit: requestLimit,
    requests_used: 0,
    billing_cycle_start: now,
    is_active: true,
    customer_id: options.customerId || null,
    customer_email: options.customerEmail || null,
    created_at: now,
  });

  const record: ApiKeyRecord = {
    id,
    name: options.name || `${tier.toUpperCase()} Key`,
    keyPrefix,
    hashedKey,
    tier,
    requestLimit,
    requestsUsed: 0,
    periodStart: now,
    createdAt: now,
    updatedAt: now,
    active: true,
    customerEmail: options.customerEmail,
    customerId: options.customerId,
  };

  return { rawKey, record };
}

/**
 * Validates a raw API key using SQLite index lookup
 */
export async function validateApiKey(rawKey: string): Promise<ValidateResult> {
  if (!rawKey || typeof rawKey !== "string") {
    return {
      valid: false,
      statusCode: 401,
      error: "Missing API key. Provide via 'X-API-Key' or 'Authorization: Bearer <key>' header.",
    };
  }

  const cleanKey = rawKey.startsWith("Bearer ") ? rawKey.replace("Bearer ", "").trim() : rawKey.trim();
  const hashed = hashApiKey(cleanKey);

  const row = ApiKeyRepository.findByHash(hashed);
  if (!row) {
    return {
      valid: false,
      statusCode: 401,
      error: "Invalid API key.",
    };
  }

  const record = toModel(row);

  if (!record.active) {
    return {
      valid: false,
      statusCode: 401,
      error: "This API key has been revoked or deactivated.",
    };
  }

  // Check 30-day billing rollover
  checkAndResetPeriod(record);

  const remaining = Math.max(0, record.requestLimit - record.requestsUsed);

  // In unrestricted free mode, free tier keys are never blocked by HTTP 429 quota exhaustion
  if (record.tier === "free") {
    return {
      valid: true,
      record,
      remaining: Math.max(remaining, 1_000_000_000),
    };
  }

  if (record.requestsUsed >= record.requestLimit) {
    return {
      valid: false,
      statusCode: 429,
      record,
      remaining: 0,
      error: `Monthly quota exceeded for ${record.tier.toUpperCase()} tier (${record.requestLimit} requests). Please upgrade your subscription.`,
    };
  }

  return {
    valid: true,
    record,
    remaining,
  };
}

/**
 * Atomically increments usage and decrements remaining quota in SQLite
 */
export async function recordUsage(keyId: string, amount = 1): Promise<MeterResult> {
  ApiKeyRepository.incrementUsage(keyId, amount);
  const row = ApiKeyRepository.findById(keyId);
  if (!row) {
    return { success: false, remaining: 0, used: 0, limit: 0 };
  }
  const remaining = Math.max(0, row.request_limit - row.requests_used);
  return {
    success: true,
    remaining,
    used: row.requests_used,
    limit: row.request_limit,
  };
}

/**
 * Revokes / deactivates an API key
 */
export async function revokeApiKey(keyId: string): Promise<boolean> {
  ApiKeyRepository.revoke(keyId);
  return true;
}

/**
 * Returns sanitized list of keys without hashed secrets
 */
export async function listApiKeys(): Promise<PublicApiKeyRecord[]> {
  const rows = ApiKeyRepository.listSanitized();
  return rows.map((r: any) => ({
    id: r.id,
    name: r.name,
    keyPrefix: r.key_prefix,
    tier: r.tier as Tier,
    requestLimit: r.request_limit,
    requestsUsed: r.requests_used,
    periodStart: r.billing_cycle_start,
    createdAt: r.created_at,
    updatedAt: r.created_at,
    active: r.is_active === 1,
  }));
}

/**
 * Fastify PreHandler Middleware for API Key verification & rate limiting
 */
export async function apiKeyAuthMiddleware(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const rawHeader = request.headers["x-api-key"] || request.headers["authorization"];
  const rawKey = typeof rawHeader === "string" ? rawHeader : undefined;

  if (!rawKey) {
    return reply.status(401).send({
      success: false,
      statusCode: 401,
      error: "Missing API key. Provide via 'X-API-Key' or 'Authorization: Bearer <key>' header.",
    });
  }

  const validation = await validateApiKey(rawKey);

  if (!validation.valid || !validation.record) {
    const code = validation.statusCode || 401;
    return reply.status(code).send({
      success: false,
      statusCode: code,
      error: validation.error,
    });
  }

  const record = validation.record;

  // Only meter/increment usage on actual extraction/action endpoints, not read-only usage inspect endpoints
  // Use routeOptions.url (the route pattern) to prevent ?x=/usage query string bypass
  const routePattern: string = (request as any).routeOptions?.url ?? "";
  const isReadOnly = routePattern.includes("/usage") || request.method === "GET";
  let remaining = Math.max(0, record.requestLimit - record.requestsUsed);
  let used = record.requestsUsed;

  if (!isReadOnly) {
    const meter = await recordUsage(record.id, 1);
    remaining = meter.remaining;
    used = meter.used;
  }

  // Set standard rate-limit headers
  const effectiveLimit = record.tier === "free"
    ? Math.max(record.requestLimit, 1_000_000_000)
    : record.requestLimit;
  const effectiveRemaining = record.tier === "free"
    ? Math.max(remaining, 1_000_000_000 - used)
    : remaining;

  reply.header("X-RateLimit-Limit", effectiveLimit);
  reply.header("X-RateLimit-Remaining", effectiveRemaining);
  reply.header("X-RateLimit-Used", used);
  reply.header("X-RateLimit-Tier", record.tier);

  request.apiKey = record;
  request.apiKeyRemaining = effectiveRemaining;
}

/**
 * Fastify Plugin providing API Key management endpoints
 */
export const apiKeyPlugin: FastifyPluginAsync = async (fastify: FastifyInstance) => {
  const registerRoutes = (prefix: string) => {
    // POST /keys: Create a new API key (public callers forced to 'free' when ADMIN_SECRET or production is active)
    fastify.post<{ Body: { name?: string; tier?: string; customLimit?: number; customerEmail?: string } }>(
      `${prefix}/keys`,
      async (request, reply) => {
        const { name, tier, customLimit, customerEmail } = request.body || {};
        const adminSecret = process.env.ADMIN_SECRET;
        const providedSecret = request.headers["x-admin-secret"];
        const isAuthorizedAdmin = Boolean(adminSecret) &&
          typeof providedSecret === "string" &&
          timingSafeEqual(adminSecret as string, providedSecret);
        // Always restrict to free tier unless caller is an authorized admin
        const effectiveTier = isAuthorizedAdmin ? tier : "free";
        const effectiveLimit = isAuthorizedAdmin ? customLimit : undefined;
        const { rawKey, record } = await generateApiKey({
          name,
          tier: effectiveTier,
          customLimit: effectiveLimit,
          customerEmail,
        });

        const { hashedKey: _omitted, ...publicRecord } = record;
        return reply.status(201).send({
          success: true,
          message: "API key generated successfully. Store this key safely; it will not be displayed again.",
          apiKey: rawKey,
          key: publicRecord,
          rawKey,
          id: record.id,
          name: record.name,
          keyPrefix: record.keyPrefix,
          tier: record.tier,
          requestLimit: record.requestLimit,
          requestsUsed: record.requestsUsed,
          createdAt: record.createdAt,
        });
      }
    );

    // GET /keys: List all keys (always requires admin secret)
    fastify.get(`${prefix}/keys`, async (request, reply) => {
      const adminSecret = process.env.ADMIN_SECRET;
      const providedSecret = request.headers["x-admin-secret"];
      if (!adminSecret || typeof providedSecret !== "string" || !timingSafeEqual(adminSecret as string, providedSecret)) {
        return reply.status(403).send({ success: false, error: "Forbidden: Admin secret required to list keys." });
      }
      const keys = await listApiKeys();
      return reply.send({ success: true, count: keys.length, keys });
    });

    // GET /keys/usage: Current usage for the caller's key
    fastify.get(`${prefix}/keys/usage`, { preHandler: [apiKeyAuthMiddleware] }, async (request, reply) => {
      const record = request.apiKey!;
      const effectiveLimit = record.tier === "free"
        ? Math.max(record.requestLimit, 1_000_000_000)
        : record.requestLimit;
      const effectiveRemaining = record.tier === "free"
        ? Math.max(request.apiKeyRemaining ?? 0, 1_000_000_000 - record.requestsUsed)
        : (request.apiKeyRemaining ?? Math.max(0, record.requestLimit - record.requestsUsed));

      return reply.send({
        success: true,
        usage: {
          tier: record.tier,
          used: record.requestsUsed,
          remaining: effectiveRemaining,
          limit: effectiveLimit,
          periodStart: record.periodStart,
        },
        keyId: record.id,
        name: record.name,
        tier: record.tier,
        limit: effectiveLimit,
        used: record.requestsUsed,
        remaining: effectiveRemaining,
        periodStart: record.periodStart,
      });
    });

    // DELETE /keys/:id: Revoke an API key (always requires admin secret)
    fastify.delete<{ Params: { id: string } }>(`${prefix}/keys/:id`, async (request, reply) => {
      const adminSecret = process.env.ADMIN_SECRET;
      const providedSecret = request.headers["x-admin-secret"];
      if (!adminSecret || typeof providedSecret !== "string" || !timingSafeEqual(adminSecret as string, providedSecret)) {
        return reply.status(403).send({ success: false, error: "Forbidden: Admin secret required to revoke keys." });
      }
      const { id } = request.params;
      await revokeApiKey(id);
      return reply.send({ success: true, message: `API key ${id} revoked successfully.` });
    });
  };

  registerRoutes("/v1");
  registerRoutes("/api");
};
