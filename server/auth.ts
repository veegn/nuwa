import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { SaasConfig } from "./config.js";

export interface AuthContext {
  tenantId: string;
  authenticated: boolean;
}

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs = 60_000,
  ) {}

  check(key: string): { allowed: boolean; remaining: number; retryAfterSec: number } {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const prev = this.hits.get(key) || [];
    const recent = prev.filter((ts) => ts > cutoff);

    if (recent.length >= this.maxRequests) {
      this.hits.set(key, recent);
      const oldest = recent[0] ?? now;
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000)),
      };
    }

    recent.push(now);
    this.hits.set(key, recent);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - recent.length),
      retryAfterSec: 0,
    };
  }
}

function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Extract API key from `x-api-key`, `Authorization: Bearer <key>`, or `?apiKey=` (for EventSource SSE).
 */
export function extractApiKey(req: IncomingMessage, url: URL): string | null {
  const headerKey = req.headers["x-api-key"];
  if (typeof headerKey === "string" && headerKey.trim()) return headerKey.trim();

  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  const queryKey = url.searchParams.get("apiKey");
  if (queryKey && queryKey.trim()) return queryKey.trim();

  return null;
}

export function authenticateRequest(
  req: IncomingMessage,
  url: URL,
  config: SaasConfig,
): AuthContext | null {
  if (!config.authRequired) {
    // Open demo mode: allow optional x-tenant-id for local multi-tenant testing, sanitized strictly
    const rawTenant = req.headers["x-tenant-id"];
    const sanitized =
      typeof rawTenant === "string"
        ? rawTenant.trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40)
        : "";
    return {
      tenantId: sanitized || "public",
      authenticated: false,
    };
  }

  const presented = extractApiKey(req, url);
  if (!presented) return null;

  for (const entry of config.apiKeys) {
    if (timingSafeEquals(presented, entry.key)) {
      return {
        tenantId: entry.tenantId,
        authenticated: true,
      };
    }
  }
  return null;
}

/**
 * Basic SSRF guard for third-party webhook URLs: only allow public http(s) endpoints.
 */
export function validateWebhookUrl(rawUrl: string): { valid: boolean; error?: string } {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { valid: false, error: "Webhook URL must use http or https protocol" };
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "0.0.0.0" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return { valid: false, error: "Webhook URL cannot target loopback or private network addresses" };
    }
    return { valid: true };
  } catch {
    return { valid: false, error: "Invalid webhook URL format" };
  }
}
