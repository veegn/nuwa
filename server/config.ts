import path from "node:path";

export interface TenantApiKey {
  tenantId: string;
  key: string;
}

export interface SaasConfig {
  port: number;
  host: string;
  dataDir: string;
  webDistDir: string;
  publicDir: string;
  scultaDir: string;
  publicBaseUrl: string;
  corsOrigins: string[];
  apiKeys: TenantApiKey[];
  authRequired: boolean;
  rateLimitRpm: number;
  maxConcurrentJobs: number;
  jobTimeoutMs: number;
  maxRequestBodyBytes: number;
  enablePiAgent: boolean;
  piModel: string | undefined;
  scultaBin: string;
  browserExecutable: string | undefined;
}

function parseApiKeys(raw: string | undefined): TenantApiKey[] {
  if (!raw || !raw.trim()) return [];
  const entries: TenantApiKey[] = [];
  for (const token of raw.split(",")) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx > 0) {
      const tenantId = trimmed.slice(0, colonIdx).trim();
      const key = trimmed.slice(colonIdx + 1).trim();
      if (tenantId && key) entries.push({ tenantId, key });
    } else {
      entries.push({ tenantId: `tenant_${entries.length + 1}`, key: trimmed });
    }
  }
  return entries;
}

export function loadConfig(cwd = process.cwd()): SaasConfig {
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || "0.0.0.0";
  const apiKeys = parseApiKeys(process.env.SAAS_API_KEYS);
  const corsRaw = (process.env.CORS_ORIGINS || "*").trim();
  const corsOrigins = corsRaw === "*" ? ["*"] : corsRaw.split(",").map((s) => s.trim()).filter(Boolean);

  return {
    port,
    host,
    dataDir: path.resolve(cwd, process.env.DATA_DIR || "data"),
    webDistDir: path.resolve(cwd, process.env.WEB_DIST_DIR || "dist"),
    publicDir: path.resolve(cwd, "public"),
    scultaDir: path.resolve(cwd, "sculta"),
    publicBaseUrl: (process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${port}`).replace(/\/+$/, ""),
    corsOrigins,
    apiKeys,
    authRequired: apiKeys.length > 0,
    rateLimitRpm: Math.max(1, Number(process.env.RATE_LIMIT_RPM || 30)),
    maxConcurrentJobs: Math.max(1, Number(process.env.MAX_CONCURRENT_JOBS || 2)),
    jobTimeoutMs: Math.max(10000, Number(process.env.JOB_TIMEOUT_MS || 180000)),
    maxRequestBodyBytes: Math.max(32 * 1024, Number(process.env.MAX_BODY_BYTES || 512 * 1024)),
    enablePiAgent: process.env.ENABLE_PI_AGENT !== "false",
    piModel: process.env.PI_MODEL || undefined,
    scultaBin: process.env.SCULTA_BIN || "sculta-3d",
    browserExecutable: process.env.REMOTION_BROWSER_EXECUTABLE || process.env.CHROME_PATH || undefined,
  };
}
