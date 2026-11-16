import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";

/**
 * Supported API subscription tiers and their monthly request quotas
 */
export type Tier = "free" | "starter" | "growth" | "scale";

export const TIER_LIMITS: Record<Tier, number> = {
  free: 1000,
  starter: 15000,
  growth: 50000,
  scale: 200000,
};

/**
 * Storage record for an API key (hashed)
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
 * Configuration for the key store
 */
let storeFilePath = process.env.API_KEYS_FILE || path.resolve(process.cwd(), "data", "keys.json");
let inMemoryStore: Map<string, ApiKeyRecord> | null = null;
let writeLock: Promise<void> = Promise.resolve();

export function setStoreFilePath(customPath: string): void {
  storeFilePath = customPath;
  inMemoryStore = null; // force reload
}

/**
 * Cryptographically hashes an API key with SHA-256
 */
export function hashApiKey(key: string): string {
  return crypto.createHash("sha256").update(key.trim()).digest("hex");
}

/**
 * Normalizes input tier
 */
export function normalizeKeyTier(tierInput?: string): Tier {
  if (!tierInput) return "starter";
  const normalized = tierInput.trim().toLowerCase();
  if (normalized === "free" || normalized === "starter" || normalized === "growth" || normalized === "scale") {
    return normalized as Tier;
  }
  return "starter";
}

/**
 * Ensure storage directory and file exist
 */
function ensureStorageSync(): void {
  const dir = path.dirname(storeFilePath);
  if (!fsSync.existsSync(dir)) {
    fsSync.mkdirSync(dir, { recursive: true });
  }
  if (!fsSync.existsSync(storeFilePath)) {
    fsSync.writeFileSync(storeFilePath, JSON.stringify({ keys: {} }, null, 2), "utf-8");
  }
}

/**
 * Loads store into memory
 */
export async function loadKeyStore(): Promise<Map<string, ApiKeyRecord>> {
  if (inMemoryStore) {
    return inMemoryStore;
  }

  ensureStorageSync();

  try {
    const raw = await fs.readFile(storeFilePath, "utf-8");
    const data = JSON.parse(raw);
    const map = new Map<string, ApiKeyRecord>();
    if (data && typeof data.keys === "object") {
      for (const [id, record] of Object.entries(data.keys)) {
        map.set(id, record as ApiKeyRecord);
      }
    }
    inMemoryStore = map;
    return map;
  } catch (err) {
    console.warn(`[APIKeys] Failed to read ${storeFilePath}, initializing fresh store:`, err);
    inMemoryStore = new Map<string, ApiKeyRecord>();
    return inMemoryStore;
  }
}

/**
 * Persists in-memory store to disk atomically
 */
async function persistKeyStore(): Promise<void> {
  const op = async () => {
    if (!inMemoryStore) return;
    const dir = path.dirname(storeFilePath);
    await fs.mkdir(dir, { recursive: true });

    const obj: { keys: Record<string, ApiKeyRecord> } = { keys: {} };
    for (const [id, record] of inMemoryStore.entries()) {
      obj.keys[id] = record;
    }

    const tempFile = `${storeFilePath}.${Date.now()}.${Math.random().toString(36).substring(2, 8)}.tmp`;
    await fs.writeFile(tempFile, JSON.stringify(obj, null, 2), "utf-8");
    await fs.rename(tempFile, storeFilePath);
  };

  writeLock = writeLock.then(op, op);
  return writeLock;
}

/**
 * Resets monthly usage if 30 days or calendar month cycle has rolled over
 */
export function checkAndResetPeriod(record: ApiKeyRecord): boolean {
  const start = new Date(record.periodStart).getTime();
  const now = Date.now();
  const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

  if (now - start >= THIRTY_DAYS_MS) {
    record.requestsUsed = 0;
    record.periodStart = new Date(now).toISOString();
    record.updatedAt = new Date(now).toISOString();
    return true;
  }
  return false;
}

/**
 * Generates a new API key and stores its record
 */
export async function generateApiKey(options: CreateKeyOptions = {}): Promise<{
  rawKey: string;
  record: ApiKeyRecord;
}> {
  const store = await loadKeyStore();
  const rawSecret = crypto.randomBytes(24).toString("hex");
  const rawKey = `mk_live_${rawSecret}`;
  const hashedKey = hashApiKey(rawKey);

  const tier = normalizeKeyTier(options.tier);
  const requestLimit = options.customLimit || TIER_LIMITS[tier];
  const now = new Date().toISOString();
  const id = `key_${crypto.randomUUID()}`;

  const record: ApiKeyRecord = {
    id,
    name: options.name || `${tier.toUpperCase()} Key`,
    keyPrefix: `mk_live_${rawSecret.slice(0, 6)}...${rawSecret.slice(-4)}`,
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

  store.set(id, record);
  await persistKeyStore();

  return { rawKey, record };
}

/**
 * Validates a raw API key and checks its status and usage limits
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
  const store = await loadKeyStore();

  let matchedRecord: ApiKeyRecord | null = null;
  for (const record of store.values()) {
    if (record.hashedKey === hashed) {
      matchedRecord = record;
      break;
    }
  }

  if (!matchedRecord) {
    return {
      valid: false,
      statusCode: 401,
      error: "Invalid API key.",
    };
  }

  if (!matchedRecord.active) {
    return {
      valid: false,
      statusCode: 401,
      error: "API key has been revoked or deactivated.",
    };
  }

  // Check period rollover
  const reset = checkAndResetPeriod(matchedRecord);
  if (reset) {
    await persistKeyStore();
  }

  const remaining = Math.max(0, matchedRecord.requestLimit - matchedRecord.requestsUsed);

  if (matchedRecord.requestsUsed >= matchedRecord.requestLimit) {
    return {
      valid: false,
      statusCode: 429,
      record: matchedRecord,
      remaining: 0,
      error: `API key monthly quota exceeded (${matchedRecord.requestsUsed}/${matchedRecord.requestLimit} requests used). Upgrade your tier to increase limits.`,
    };
  }

  return {
    valid: true,
    record: matchedRecord,
    remaining,
  };
}

/**
 * Increments requestsUsed count (metering / usage decrement)
 */
export async function recordUsage(keyId: string, amount: number = 1): Promise<MeterResult> {
  const store = await loadKeyStore();
  const record = store.get(keyId);

  if (!record) {
    throw new Error(`API Key not found: ${keyId}`);
  }

  checkAndResetPeriod(record);

  record.requestsUsed += amount;
  record.updatedAt = new Date().toISOString();
  await persistKeyStore();

  const remaining = Math.max(0, record.requestLimit - record.requestsUsed);
  return {
    success: true,
    remaining,
    used: record.requestsUsed,
    limit: record.requestLimit,
  };
}

/**
 * Decrement remaining usage alias for recordUsage
 */
export const decrementUsage = recordUsage;

/**
 * Revokes an API key
 */
export async function revokeApiKey(keyId: string): Promise<boolean> {
  const store = await loadKeyStore();
  const record = store.get(keyId);
  if (!record) return false;

  record.active = false;
  record.updatedAt = new Date().toISOString();
  await persistKeyStore();
  return true;
}

/**
 * Updates the tier of an existing API key
 */
export async function updateApiKeyTier(keyId: string, newTier: Tier): Promise<ApiKeyRecord | null> {
  const store = await loadKeyStore();
  const record = store.get(keyId);
  if (!record) return null;

  record.tier = newTier;
  record.requestLimit = TIER_LIMITS[newTier];
  record.updatedAt = new Date().toISOString();
  await persistKeyStore();
  return record;
}

/**
 * Finds key by customer ID or email
 */
export async function findKeyByCustomer(customerIdOrEmail: string): Promise<ApiKeyRecord | null> {
  const store = await loadKeyStore();
  for (const record of store.values()) {
    if (record.customerId === customerIdOrEmail || record.customerEmail === customerIdOrEmail) {
      return record;
    }
  }
  return null;
}

/**
 * Lists all keys (hashed secret stripped)
 */
export async function listApiKeys(): Promise<PublicApiKeyRecord[]> {
  const store = await loadKeyStore();
  return Array.from(store.values()).map(({ hashedKey, ...rest }) => rest);
}

/**
 * Fastify preHandler hook: Authentication and usage decrement middleware
 */
export async function apiKeyAuthMiddleware(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const header = request.headers["x-api-key"] || request.headers["authorization"];
  const rawKey = typeof header === "string" ? header : Array.isArray(header) ? header[0] : "";

  const validation = await validateApiKey(rawKey);

  if (!validation.valid || !validation.record) {
    reply.status(validation.statusCode || 401).send({
      success: false,
      error: validation.error || "Unauthorized",
    });
    return;
  }

  // Meter usage (decrement remaining quota)
  const meter = await recordUsage(validation.record.id, 1);

  // Attach key info to request
  request.apiKey = validation.record;
  request.apiKeyRemaining = meter.remaining;

  // Add rate limit headers
  reply.header("X-RateLimit-Limit", validation.record.requestLimit);
  reply.header("X-RateLimit-Remaining", meter.remaining);
  reply.header("X-RateLimit-Used", meter.used);
  reply.header("X-RateLimit-Tier", validation.record.tier);
}

/**
 * Fastify Plugin providing API key management endpoints
 */
export const apiKeyPlugin: FastifyPluginAsync = async (server: FastifyInstance) => {
  // POST /v1/keys - Generate a new API key
  server.post<{
    Body: {
      name?: string;
      tier?: string;
      customLimit?: number;
      customerEmail?: string;
      customerId?: string;
    };
  }>("/v1/keys", async (request, reply) => {
    const { name, tier, customLimit, customerEmail, customerId } = request.body || {};

    const { rawKey, record } = await generateApiKey({
      name,
      tier,
      customLimit,
      customerEmail,
      customerId,
    });

    return reply.status(201).send({
      success: true,
      apiKey: rawKey,
      key: {
        id: record.id,
        name: record.name,
        keyPrefix: record.keyPrefix,
        tier: record.tier,
        requestLimit: record.requestLimit,
        requestsUsed: record.requestsUsed,
        remaining: record.requestLimit - record.requestsUsed,
        createdAt: record.createdAt,
      },
      warning: "Store this API key safely; it cannot be retrieved again in plaintext.",
    });
  });

  // GET /v1/keys - List all keys (masked)
  server.get("/v1/keys", async (_request, reply) => {
    const keys = await listApiKeys();
    return reply.send({
      success: true,
      keys,
    });
  });

  // GET /v1/keys/usage - Get current usage and tier limits for caller's key
  server.get("/v1/keys/usage", async (request, reply) => {
    const header = request.headers["x-api-key"] || request.headers["authorization"];
    const rawKey = typeof header === "string" ? header : Array.isArray(header) ? header[0] : "";

    const validation = await validateApiKey(rawKey);
    if (!validation.valid || !validation.record) {
      return reply.status(validation.statusCode || 401).send({
        success: false,
        error: validation.error || "Unauthorized",
      });
    }

    const { hashedKey, ...sanitized } = validation.record;
    return reply.send({
      success: true,
      key: sanitized,
      usage: {
        limit: validation.record.requestLimit,
        used: validation.record.requestsUsed,
        remaining: Math.max(0, validation.record.requestLimit - validation.record.requestsUsed),
        tier: validation.record.tier,
        periodStart: validation.record.periodStart,
      },
    });
  });

  // DELETE /v1/keys/:id - Revoke an API key
  server.delete<{ Params: { id: string } }>("/v1/keys/:id", async (request, reply) => {
    const { id } = request.params;
    const success = await revokeApiKey(id);

    if (!success) {
      return reply.status(404).send({
        success: false,
        error: `API key with ID '${id}' not found.`,
      });
    }

    return reply.send({
      success: true,
      message: `API key '${id}' has been revoked.`,
    });
  });
};
