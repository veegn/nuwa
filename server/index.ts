import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { loadConfig, type SaasConfig } from "./config.js";
import { authenticateRequest, RateLimiter, validateWebhookUrl } from "./auth.js";
import { getArtifactContentType, SaasJobManager, type JobMode, type PartMaterialOverrideRecord } from "./services/jobManager.js";
import { getLlmRolesStatus, getLlmStatus } from "./services/piAgentRunner.js";
import { runAgentChatTurn, type AgentChatTurnInput, type AgentRigContext } from "./services/agentChatService.js";
import {
  parseIncomingReferenceAsset,
  searchReferencesWithConfig,
  type CcReferenceAsset,
  type RemixMode,
} from "./services/referenceSearch.js";
import {
  generateTurnaroundReference,
  isImageLlmConfigured,
  resolveImageLlmEndpoint,
  resolveLocalReferenceSheetPath,
} from "./services/turnaroundGenerator.js";

const STATIC_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".glb": "model/gltf-binary",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".woff2": "font/woff2",
};

function setCorsHeaders(req: IncomingMessage, res: ServerResponse, config: SaasConfig): void {
  const origin = req.headers.origin;
  if (config.corsOrigins.includes("*")) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else if (origin && config.corsOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-API-Key, X-Tenant-Id",
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`Request body exceeds limit (${maxBytes} bytes)`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          reject(new Error("Request body must be a JSON object"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });

    req.on("error", reject);
  });
}

function serveFile(res: ServerResponse, filePath: string, contentType: string, cacheControl?: string): void {
  const stat = fs.statSync(filePath);
  const headers: Record<string, string | number> = {
    "Content-Type": contentType,
    "Content-Length": stat.size,
  };
  if (cacheControl) headers["Cache-Control"] = cacheControl;
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

function tryServeStaticFrom(dir: string, reqPath: string, res: ServerResponse): boolean {
  if (!fs.existsSync(dir)) return false;
  const decoded = decodeURIComponent(reqPath).replace(/^\/+/, "");
  const relative = decoded === "" ? "index.html" : decoded;
  const resolvedRoot = path.resolve(dir);
  const fullPath = path.resolve(resolvedRoot, relative);
  if (!fullPath.startsWith(resolvedRoot + path.sep) && fullPath !== resolvedRoot) {
    return false;
  }
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
    return false;
  }
  const ext = path.extname(fullPath).toLowerCase();
  const mime = STATIC_MIME_TYPES[ext] || "application/octet-stream";
  const cacheControl =
    ext === ".html" ? "no-cache" : fullPath.includes(`${path.sep}assets${path.sep}`) ? "public, max-age=31536000, immutable" : "public, max-age=300";
  serveFile(res, fullPath, mime, cacheControl);
  return true;
}

export function createSaasServer(config: SaasConfig = loadConfig()) {
  const internalRenderToken = crypto.randomBytes(24).toString("hex");
  const jobs = new SaasJobManager(config, internalRenderToken);
  const rateLimiter = new RateLimiter(config.rateLimitRpm, 60_000);

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(req, res, config);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    // 1. Public Health / Readiness endpoint
    if (req.method === "GET" && (pathname === "/api/health" || pathname === "/healthz")) {
      const llm = getLlmStatus(config);
      const llmRoles = getLlmRolesStatus(config);
      sendJson(res, 200, {
        status: "ok",
        service: "nuwa-pi-3d-saas",
        version: "0.2.0",
        uptimeSec: Math.round(process.uptime()),
        authRequired: config.authRequired,
        piAgentEnabled: config.enablePiAgent,
        llmConfigured: llm.configured,
        llm,
        llmRoles,
        consistencyDefaults: {
          referenceConsistencyThreshold: config.referenceConsistencyThreshold,
          maxAutoConsistencyRetries: config.maxAutoConsistencyRetries,
        },
        queue: jobs.getStats(),
      });
      return;
    }

    // 2. Public capabilities & starter templates metadata
    if (req.method === "GET" && pathname === "/api/v1/meta") {
      const llm = getLlmStatus(config);
      const llmRoles = getLlmRolesStatus(config);
      const imgEp = resolveImageLlmEndpoint(config);
      sendJson(res, 200, {
        authRequired: config.authRequired,
        piAgentEnabled: config.enablePiAgent,
        llmConfigured: llm.configured,
        llm,
        llmRoles,
        consistencyDefaults: {
          referenceConsistencyThreshold: config.referenceConsistencyThreshold,
          maxAutoConsistencyRetries: config.maxAutoConsistencyRetries,
        },
        rateLimitRpm: config.rateLimitRpm,
        archetypes: ["biped", "quadruped", "avian", "aquatic", "prop", "mecha"],
        exportFormats: ["glb", "stl", "usdz", "svg"],
        presets: ["plush", "clay", "cyber-metal", "blueprint"],
        actions: ["idle", "wave", "jump", "bow", "apose"],
        templates: jobs.listTemplates(),
        referenceProviders: {
          imageLlm: imgEp.configured,
          imageLlmProvider: imgEp.provider,
          imageLlmModel: imgEp.model,
          cloudflareWorkersAi: Boolean(
            config.imageLlm.cloudflareAccountId && config.imageLlm.cloudflareApiToken,
          ),
          directImageUrl: true,
          sketchfab: true,
          sketchfabKitbashDownload: Boolean(config.sketchfabApiToken),
          polyhaven: true,
          polypizza: Boolean(config.polyPizzaApiKey),
          allowedLicenses: ["VISUAL-REF", "CC0", "CC-BY"],
        },
      });
      return;
    }

    // 2.45 Serve generated 4-view reference turnaround PNG/JPG/WEBP safely
    if (req.method === "GET" && pathname.startsWith("/api/v1/references/images/")) {
      const auth = authenticateRequest(req, url, config);
      if (!auth) {
        sendJson(res, 401, { error: "Unauthorized. Provide a valid API key." });
        return;
      }
      const resolvedPath = resolveLocalReferenceSheetPath(config.dataDir, pathname);
      if (!resolvedPath || !fs.existsSync(resolvedPath)) {
        sendJson(res, 404, { error: "Reference sheet image not found" });
        return;
      }
      const ext = path.extname(resolvedPath).toLowerCase();
      const mime =
        ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
      res.writeHead(200, {
        "content-type": mime,
        "cache-control": "public, max-age=86400",
      });
      fs.createReadStream(resolvedPath).pipe(res);
      return;
    }

    // 2.46 Generate 4-view orthographic turnaround sheet via Image LLM (gpt-image-2.6)
    if (req.method === "POST" && pathname === "/api/v1/references/generate") {
      const auth = authenticateRequest(req, url, config);
      if (!auth) {
        sendJson(res, 401, { error: "Unauthorized. Provide a valid API key." });
        return;
      }
      try {
        const body = await readJsonBody(req, config.maxRequestBodyBytes);
        const query = String(body.query ?? body.prompt ?? "").trim();
        const archetype =
          typeof body.archetype === "string" && body.archetype.trim()
            ? body.archetype.trim()
            : undefined;
        if (!query) {
          sendJson(res, 400, { error: "Missing 'query' or 'prompt' for 4-view turnaround generation." });
          return;
        }
        if (/^https?:\/\/\S+/i.test(query)) {
          const directRes = await searchReferencesWithConfig(query, {
            polyPizzaApiKey: config.polyPizzaApiKey,
            sketchfabApiToken: config.sketchfabApiToken,
          });
          const imgEp = resolveImageLlmEndpoint(config);
          sendJson(res, 200, {
            query,
            queryEn: directRes.queryEn,
            promptUsed: query,
            provider: imgEp.provider,
            model: imgEp.model,
            imageLlmConfigured: imgEp.configured,
            backendUsed: "direct-url",
            elapsedMs: 0,
            allowedLicenses: ["VISUAL-REF", "CC0", "CC-BY"],
            results: directRes.results,
          });
          return;
        }
        const genRes = await generateTurnaroundReference(query, config, { archetype });
        sendJson(res, 200, {
          query,
          queryEn: genRes.queryEn,
          promptUsed: genRes.promptUsed,
          provider: genRes.provider,
          model: genRes.model,
          imageLlmConfigured: genRes.imageLlmConfigured,
          backendUsed: genRes.backendUsed,
          setupHint: genRes.setupHint,
          error: genRes.error,
          elapsedMs: genRes.elapsedMs,
          allowedLicenses: ["VISUAL-REF", "CC0", "CC-BY"],
          results: genRes.assets,
        });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // 2.5 Online Reference endpoint (AI 4-view generation by default, direct URL paste, or legacy 3D catalogs)
    if (req.method === "GET" && pathname === "/api/v1/references/search") {
      const auth = authenticateRequest(req, url, config);
      if (!auth) {
        sendJson(res, 401, { error: "Unauthorized. Provide a valid API key." });
        return;
      }
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) {
        sendJson(res, 400, { error: "Missing query parameter `q`" });
        return;
      }
      const providerParam = (url.searchParams.get("provider") || "all").toLowerCase();
      const provider =
        providerParam === "image-llm" ||
        providerParam === "sketchfab" ||
        providerParam === "polyhaven" ||
        providerParam === "polypizza"
          ? providerParam
          : "all";
      const limit = Math.min(20, Math.max(1, Number(url.searchParams.get("limit") || 8)));

      try {
        if (
          (provider === "all" || provider === "image-llm") &&
          !/^https?:\/\/\S+/i.test(q)
        ) {
          const genRes = await generateTurnaroundReference(q, config);
          sendJson(res, 200, {
            query: q,
            queryEn: genRes.queryEn,
            promptUsed: genRes.promptUsed,
            model: genRes.model,
            imageLlmConfigured: genRes.imageLlmConfigured,
            backendUsed: genRes.backendUsed,
            setupHint: genRes.setupHint,
            error: genRes.error,
            elapsedMs: genRes.elapsedMs,
            allowedLicenses: ["VISUAL-REF", "CC0", "CC-BY"],
            results: genRes.assets,
          });
          return;
        }
        const result = await searchReferencesWithConfig(q, config, { provider, limit });
        sendJson(res, 200, {
          query: q,
          queryEn: result.queryEn,
          searchQuery: result.searchQuery,
          imageLlmConfigured: isImageLlmConfigured(config),
          backendUsed: result.backendUsed,
          setupHint: result.setupHint,
          allowedLicenses: ["VISUAL-REF", "CC0", "CC-BY"],
          results: result.results,
        });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (req.method === "GET" && pathname.startsWith("/api/v1/templates/")) {
      const tplId = pathname.slice("/api/v1/templates/".length);
      const source = jobs.readTemplateSource(tplId);
      if (!source) {
        sendJson(res, 404, { error: "Template not found" });
        return;
      }
      sendJson(res, 200, { id: tplId, source });
      return;
    }

    // 2.75 Persistent Conversation History Endpoints (`GET /api/v1/agent/conversations[/:id]`)
    if (req.method === "GET" && (pathname === "/api/v1/agent/conversations" || pathname.startsWith("/api/v1/agent/conversations/"))) {
      const auth = authenticateRequest(req, url, config);
      if (!auth) {
        sendJson(res, 401, { error: "Unauthorized. Provide a valid API key." });
        return;
      }
      if (pathname === "/api/v1/agent/conversations") {
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") || 20)));
        sendJson(res, 200, {
          tenantId: auth.tenantId,
          conversations: jobs.listConversations(auth.tenantId, limit),
        });
        return;
      }
      const convId = pathname.slice("/api/v1/agent/conversations/".length);
      const conv = jobs.getConversation(auth.tenantId, convId);
      if (!conv) {
        sendJson(res, 404, { error: "Conversation not found" });
        return;
      }
      sendJson(res, 200, { conversation: conv });
      return;
    }

    // 2.8 Conversational 3D Agent Router / Multi-turn Vision Orchestrator Endpoint
    if (req.method === "POST" && pathname === "/api/v1/agent/chat") {
      const auth = authenticateRequest(req, url, config);
      if (!auth) {
        sendJson(res, 401, {
          error: "Unauthorized. Provide a valid API key via `x-api-key` or `Authorization: Bearer <key>`.",
        });
        return;
      }
      const limit = rateLimiter.check(auth.tenantId);
      res.setHeader("X-RateLimit-Limit", String(config.rateLimitRpm));
      res.setHeader("X-RateLimit-Remaining", String(limit.remaining));
      if (!limit.allowed) {
        res.setHeader("Retry-After", String(limit.retryAfterSec));
        sendJson(res, 429, { error: `Rate limit exceeded. Retry after ${limit.retryAfterSec}s.` });
        return;
      }
      try {
        const body = await readJsonBody(req, config.maxRequestBodyBytes);
        const message = typeof body.message === "string" ? body.message.trim() : "";
        if (!message) {
          sendJson(res, 400, { error: "Message is required." });
          return;
        }
        const activeJobId = typeof body.activeJobId === "string" ? body.activeJobId.trim() : "";
        const activeJob = activeJobId ? jobs.getJob(auth.tenantId, activeJobId) : null;
        if (activeJobId && !activeJob) {
          sendJson(res, 404, { error: "Active job not found for this tenant." });
          return;
        }
        const conversationId = typeof body.conversationId === "string" ? body.conversationId.trim() : undefined;
        const storedConv = conversationId ? jobs.getConversation(auth.tenantId, conversationId) : null;

        const bodyHistory: AgentChatTurnInput[] = Array.isArray(body.history)
          ? body.history
              .filter(
                (h): h is AgentChatTurnInput =>
                  Boolean(h && typeof h === "object" && (h.role === "user" || h.role === "assistant") && typeof h.text === "string"),
              )
              .slice(-10)
          : [];
        const history: AgentChatTurnInput[] =
          bodyHistory.length > 0
            ? bodyHistory
            : (storedConv?.messages || []).slice(-10).map((m) => ({ role: m.role, text: m.text }));

        const selectedPart = typeof body.selectedPart === "string" ? body.selectedPart.trim() : undefined;
        const viewportScreenshot =
          typeof body.viewportScreenshot === "string" ? body.viewportScreenshot : undefined;
        const rigContext =
          body.rigContext && typeof body.rigContext === "object"
            ? (body.rigContext as AgentRigContext)
            : undefined;
        const forceAction =
          body.forceAction === "chat" ||
          body.forceAction === "generate" ||
          body.forceAction === "edit"
            ? body.forceAction
            : "auto";
        const rigPath = activeJob ? jobs.resolveArtifactPath(auth.tenantId, activeJob.id, "rig.json") : null;
        const previewPngPath = activeJob
          ? jobs.resolveArtifactPath(auth.tenantId, activeJob.id, "preview.png")
          : null;
        const result = await runAgentChatTurn({
          config,
          message,
          history,
          activeJob,
          rigPath,
          previewPngPath,
          viewportScreenshot,
          selectedPart,
          rigContext,
          hasReferenceAttached: Boolean(body.hasReferenceAttached),
          forceAction,
          jobActions: activeJob
            ? {
                rebindPart: (partName, joint) => {
                  const r = jobs.rebindJobParts(auth.tenantId, activeJob.id, { [partName]: joint });
                  if (r.error) return { ok: false, error: r.error };
                  return {
                    ok: true,
                    rigUrl: `/api/v1/jobs/${activeJob.id}/artifacts/rig.json?t=${Date.now()}`,
                  };
                },
                setPartMaterial: (partName, override) => {
                  const r = jobs.updateJobMaterials(auth.tenantId, activeJob.id, { [partName]: override });
                  if (r.error) return { ok: false, error: r.error };
                  return {
                    ok: true,
                    materialsUrl: `/api/v1/jobs/${activeJob.id}/artifacts/materials.json?t=${Date.now()}`,
                    materials: r.materials,
                  };
                },
                cancelJob: () => {
                  const r = jobs.cancelJob(auth.tenantId, activeJob.id);
                  return { ok: r.cancelled, status: r.job?.status, error: r.error };
                },
                getLineage: () => {
                  const lineage = jobs.getJobLineage(auth.tenantId, activeJob.id);
                  return (lineage?.versions || []).map((v) => ({
                    id: v.id,
                    name: v.name,
                    version: v.version ?? 1,
                    status: v.status,
                    createdAt: v.createdAt,
                  }));
                },
                editStoryboard: (patch) => {
                  const r = jobs.updateJobStoryboard(auth.tenantId, activeJob.id, patch);
                  if (r.error) return { ok: false, error: r.error };
                  return {
                    ok: true,
                    title: r.storyboard?.title,
                    actCount: r.storyboard?.acts.length,
                  };
                },
                enqueueVideo: () => {
                  const updated = jobs.enqueueVideoRender(auth.tenantId, activeJob.id);
                  if (!updated) return { ok: false, error: "Job must be succeeded to render video." };
                  return { ok: true, videoStatus: updated.videoStatus };
                },
              }
            : undefined,
        });

        const nowIso = new Date().toISOString();
        const persisted = jobs.appendConversationMessages(auth.tenantId, conversationId, activeJob?.id ?? null, [
          { role: "user", text: message, ts: nowIso, jobId: activeJob?.id },
          {
            role: "assistant",
            text: result.reply,
            ts: nowIso,
            action: result.action,
            jobId: activeJob?.id,
            tools: result.toolResults?.map((t) => t.tool),
          },
        ]);

        sendJson(res, 200, { ...result, conversationId: persisted.id });
        return;
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return;
      }
    }

    // 3. Protected multi-tenant `/api/v1/jobs/*` endpoints
    if (pathname.startsWith("/api/v1/jobs")) {
      // Allow internal Remotion renderer loopback token on artifact GETs
      const internalTokenParam = url.searchParams.get("internalToken");
      let tenantId: string | null = null;

      if (
        req.method === "GET" &&
        internalTokenParam &&
        internalTokenParam.length === internalRenderToken.length &&
        crypto.timingSafeEqual(Buffer.from(internalTokenParam), Buffer.from(internalRenderToken))
      ) {
        tenantId = url.searchParams.get("tenantId") || "public";
      } else {
        const auth = authenticateRequest(req, url, config);
        if (!auth) {
          sendJson(res, 401, {
            error: "Unauthorized. Provide a valid API key via `x-api-key` or `Authorization: Bearer <key>`.",
          });
          return;
        }
        tenantId = auth.tenantId;

        // Apply per-tenant rate limiting on write/creation endpoints
        if (req.method === "POST") {
          const limit = rateLimiter.check(tenantId);
          res.setHeader("X-RateLimit-Limit", String(config.rateLimitRpm));
          res.setHeader("X-RateLimit-Remaining", String(limit.remaining));
          if (!limit.allowed) {
            res.setHeader("Retry-After", String(limit.retryAfterSec));
            sendJson(res, 429, {
              error: `Rate limit exceeded. Retry after ${limit.retryAfterSec}s.`,
            });
            return;
          }
        }
      }

      // GET /api/v1/jobs -> list tenant jobs
      if (req.method === "GET" && (pathname === "/api/v1/jobs" || pathname === "/api/v1/jobs/")) {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 25)));
        sendJson(res, 200, {
          tenantId,
          jobs: jobs.listJobs(tenantId, limit),
        });
        return;
      }

      // POST /api/v1/jobs/generate -> create new 3D generation or Sculta compile job
      if (req.method === "POST" && (pathname === "/api/v1/jobs/generate" || pathname === "/api/v1/jobs")) {
        try {
          const body = await readJsonBody(req, config.maxRequestBodyBytes);
          const scultaSource = typeof body.scultaSource === "string" ? body.scultaSource : undefined;
          const templateId = typeof body.templateId === "string" ? body.templateId : undefined;
          const prompt = typeof body.prompt === "string" ? body.prompt.trim() : undefined;
          const name = typeof body.name === "string" ? body.name.trim() : undefined;
          const preset = typeof body.preset === "string" ? body.preset.trim() : "plush";
          const webhookUrl = typeof body.webhookUrl === "string" ? body.webhookUrl.trim() : undefined;
          const autoSearchReference = body.autoSearchReference === true;
          const interactive = body.interactive === true;
          const remixMode: RemixMode = body.remixMode === "kitbash" ? "kitbash" : "rebuild";
          const rawRefThreshold = body.referenceConsistencyThreshold;
          const referenceConsistencyThreshold =
            rawRefThreshold !== undefined && rawRefThreshold !== null && rawRefThreshold !== ""
              ? Number(rawRefThreshold)
              : undefined;
          if (
            referenceConsistencyThreshold !== undefined &&
            (!Number.isFinite(referenceConsistencyThreshold) ||
              referenceConsistencyThreshold < 0 ||
              referenceConsistencyThreshold > 95)
          ) {
            sendJson(res, 400, {
              error: "Invalid `referenceConsistencyThreshold`. Expected a number between 0 and 95.",
            });
            return;
          }

          let referenceAsset: CcReferenceAsset | undefined;
          if (body.referenceAsset && typeof body.referenceAsset === "object") {
            const parsedRef = parseIncomingReferenceAsset(
              body.referenceAsset as Record<string, unknown>,
              remixMode === "kitbash",
            );
            if (!parsedRef.asset) {
              sendJson(res, 400, { error: parsedRef.error || "Invalid referenceAsset" });
              return;
            }
            referenceAsset = parsedRef.asset;
          }

          if (webhookUrl) {
            const check = validateWebhookUrl(webhookUrl);
            if (!check.valid) {
              sendJson(res, 400, { error: check.error });
              return;
            }
          }

          let mode: JobMode;
          if (scultaSource && scultaSource.trim()) {
            mode = "sculta";
          } else if (prompt) {
            mode = "prompt";
          } else if (templateId) {
            mode = "template";
          } else {
            sendJson(res, 400, {
              error: "Provide one of `prompt` (Pi AI generation), `scultaSource` (direct Sculta-Pipe compile), or `templateId`.",
            });
            return;
          }

          if (mode === "template" && templateId && !jobs.readTemplateSource(templateId)) {
            sendJson(res, 404, { error: `Unknown templateId: ${templateId}` });
            return;
          }

          const created = jobs.createJob({
            tenantId,
            name,
            mode,
            scultaSource,
            templateId,
            prompt,
            interactive,
            referenceAsset,
            autoSearchReference,
            remixMode,
            referenceConsistencyThreshold,
            preset,
            webhookUrl,
          });

          sendJson(res, 202, {
            job: created,
            eventsUrl: `/api/v1/jobs/${created.id}/events`,
            statusUrl: `/api/v1/jobs/${created.id}`,
          });
          return;
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          return;
        }
      }

      // Match /api/v1/jobs/:jobId[/action]
      const jobMatch = pathname.match(/^\/api\/v1\/jobs\/([a-zA-Z0-9_-]+)(?:\/(.*))?$/);
      if (jobMatch) {
        const [, jobId, subPath = ""] = jobMatch;

        // GET /api/v1/jobs/:jobId
        if (req.method === "GET" && subPath === "") {
          const job = jobs.getJob(tenantId, jobId);
          if (!job) {
            sendJson(res, 404, { error: "Job not found" });
            return;
          }
          sendJson(res, 200, { job });
          return;
        }

        // GET /api/v1/jobs/:jobId/events -> SSE real-time progress stream
        if (req.method === "GET" && subPath === "events") {
          const job = jobs.getJob(tenantId, jobId);
          if (!job) {
            sendJson(res, 404, { error: "Job not found" });
            return;
          }

          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          });

          const writeEvent = (eventName: string, payload: unknown) => {
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
          };

          writeEvent("snapshot", { job });

          const unsubscribe = jobs.subscribe(tenantId, jobId, (entry, updatedJob) => {
            writeEvent("progress", { event: entry, job: updatedJob });
          });

          const unsubscribeStream = jobs.subscribeStream(tenantId, jobId, (chunk) => {
            writeEvent("stream", chunk);
          });

          const heartbeat = setInterval(() => {
            res.write(": keepalive\n\n");
          }, 15_000);

          req.on("close", () => {
            clearInterval(heartbeat);
            unsubscribe();
            unsubscribeStream();
          });
          return;
        }

        // POST /api/v1/jobs/:jobId/edit -> fork an existing succeeded job into v(N+1) for incremental AI editing
        if (req.method === "POST" && subPath === "edit") {
          try {
            const body = await readJsonBody(req, config.maxRequestBodyBytes);
            const instruction =
              typeof body.instruction === "string"
                ? body.instruction.trim()
                : typeof body.prompt === "string"
                  ? body.prompt.trim()
                  : "";
            const name = typeof body.name === "string" ? body.name.trim() : undefined;
            const preset = typeof body.preset === "string" ? body.preset.trim() : undefined;
            const webhookUrl = typeof body.webhookUrl === "string" ? body.webhookUrl.trim() : undefined;
            const interactive = body.interactive === true;
            const rawRefThreshold = body.referenceConsistencyThreshold;
            const referenceConsistencyThreshold =
              rawRefThreshold !== undefined && rawRefThreshold !== null && rawRefThreshold !== ""
                ? Number(rawRefThreshold)
                : undefined;
            if (
              referenceConsistencyThreshold !== undefined &&
              (!Number.isFinite(referenceConsistencyThreshold) ||
                referenceConsistencyThreshold < 0 ||
                referenceConsistencyThreshold > 95)
            ) {
              sendJson(res, 400, {
                error: "Invalid `referenceConsistencyThreshold`. Expected a number between 0 and 95.",
              });
              return;
            }

            if (!instruction) {
              sendJson(res, 400, { error: "Provide a non-empty `instruction` (or `prompt`) describing the edit." });
              return;
            }
            if (webhookUrl) {
              const check = validateWebhookUrl(webhookUrl);
              if (!check.valid) {
                sendJson(res, 400, { error: check.error });
                return;
              }
            }

            const result = jobs.createEditJob({
              tenantId,
              parentJobId: jobId,
              instruction,
              interactive,
              name,
              preset,
              referenceConsistencyThreshold,
              webhookUrl,
            });
            if (!result.job) {
              sendJson(res, result.statusCode || 400, { error: result.error || "Unable to create edit job" });
              return;
            }

            sendJson(res, 202, {
              job: result.job,
              eventsUrl: `/api/v1/jobs/${result.job.id}/events`,
              statusUrl: `/api/v1/jobs/${result.job.id}`,
            });
            return;
          } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
            return;
          }
        }

        // POST /api/v1/jobs/:jobId/resume -> resume HITL job paused in `waiting_for_input`
        if (req.method === "POST" && subPath === "resume") {
          try {
            const body = await readJsonBody(req, config.maxRequestBodyBytes);
            const action = body.action;
            if (
              action !== "confirm_plan" &&
              action !== "approve_visual" &&
              action !== "refine_visual" &&
              action !== "cancel"
            ) {
              sendJson(res, 400, {
                error: "Invalid `action`. Expected one of: confirm_plan, approve_visual, refine_visual, cancel.",
              });
              return;
            }

            const archetypeRaw = typeof body.archetype === "string" ? body.archetype : undefined;
            const archetype =
              archetypeRaw === "biped" ||
              archetypeRaw === "quadruped" ||
              archetypeRaw === "avian" ||
              archetypeRaw === "aquatic" ||
              archetypeRaw === "prop" ||
              archetypeRaw === "mecha"
                ? archetypeRaw
                : undefined;

            const promptOverride = typeof body.promptOverride === "string" ? body.promptOverride.trim() : undefined;
            const feedback = typeof body.feedback === "string" ? body.feedback.trim() : undefined;
            const remixMode: RemixMode | undefined =
              body.remixMode === "kitbash" ? "kitbash" : body.remixMode === "rebuild" ? "rebuild" : undefined;

            let referenceAsset: CcReferenceAsset | null | undefined = undefined;
            if (body.referenceAsset === null) {
              referenceAsset = null;
            } else if (body.referenceAsset && typeof body.referenceAsset === "object") {
              const parsedRef = parseIncomingReferenceAsset(
                body.referenceAsset as Record<string, unknown>,
                remixMode === "kitbash",
              );
              if (!parsedRef.asset) {
                sendJson(res, 400, { error: parsedRef.error || "Invalid referenceAsset" });
                return;
              }
              referenceAsset = parsedRef.asset;
            }

            const result = jobs.resumeJob(tenantId, jobId, {
              action,
              archetype,
              promptOverride,
              referenceAsset,
              remixMode,
              feedback,
            });
            if (!result.job) {
              sendJson(res, result.statusCode || 400, { error: result.error || "Unable to resume job" });
              return;
            }
            sendJson(res, 200, { job: result.job });
            return;
          } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
            return;
          }
        }

        // POST /api/v1/jobs/:jobId/rig-rebind -> persist human part-to-joint rebinding into rig.json + source.sculta
        if (req.method === "POST" && subPath === "rig-rebind") {
          try {
            const body = await readJsonBody(req, config.maxRequestBodyBytes);
            let bindings: Record<string, string> = {};
            if (body.bindings && typeof body.bindings === "object") {
              for (const [k, v] of Object.entries(body.bindings as Record<string, unknown>)) {
                if (typeof v === "string") bindings[k] = v;
              }
            } else if (typeof body.partName === "string" && typeof body.joint === "string") {
              bindings[body.partName] = body.joint;
            }
            const result = jobs.rebindJobParts(tenantId, jobId, bindings);
            if (!result.job) {
              sendJson(res, result.statusCode || 400, { error: result.error || "Unable to rebind rig" });
              return;
            }
            sendJson(res, 200, { ok: true, job: result.job, rigConfig: result.rigConfig });
            return;
          } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
            return;
          }
        }

        // POST /api/v1/jobs/:jobId/kitbash-align -> re-merge ref.glb + addons.glb with human TransformControls transform
        if (req.method === "POST" && subPath === "kitbash-align") {
          try {
            const body = await readJsonBody(req, config.maxRequestBodyBytes);
            const parseVec3 = (v: unknown, fallback: [number, number, number]): [number, number, number] => {
              if (Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n))) {
                return [v[0], v[1], v[2]];
              }
              return fallback;
            };
            const position = parseVec3(body.position, [0, 0, 0]);
            const rotation = parseVec3(body.rotation, [0, 0, 0]);
            const scale = parseVec3(body.scale, [1, 1, 1]);
            if (scale.some((s) => s <= 0.05 || s > 10)) {
              sendJson(res, 400, { error: "Scale components must be within (0.05, 10]." });
              return;
            }

            const result = jobs.alignKitbashAddons(tenantId, jobId, { position, rotation, scale });
            if (!result.job) {
              sendJson(res, result.statusCode || 400, { error: result.error || "Unable to align Kitbash GLB" });
              return;
            }
            sendJson(res, 200, { ok: true, modelUrl: result.modelUrl, job: result.job });
            return;
          } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
            return;
          }
        }

        // POST /api/v1/jobs/:jobId/cancel -> abort running or queued model/video task immediately
        if (req.method === "POST" && subPath === "cancel") {
          try {
            const body = await readJsonBody(req, config.maxRequestBodyBytes);
            const kind = body.kind === "model" || body.kind === "video" ? body.kind : undefined;
            const result = jobs.cancelJob(tenantId, jobId, kind);
            if (!result.cancelled) {
              sendJson(res, result.statusCode || 400, {
                ok: false,
                error: result.error || "Unable to cancel job",
                job: result.job,
              });
              return;
            }
            sendJson(res, 200, { ok: true, job: result.job });
            return;
          } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
            return;
          }
        }

        // GET /api/v1/jobs/:jobId/lineage -> immutable version tree (`v1 -> v2 -> v3...`)
        if (req.method === "GET" && subPath === "lineage") {
          const lineage = jobs.getJobLineage(tenantId, jobId);
          if (!lineage) {
            sendJson(res, 404, { error: "Job not found" });
            return;
          }
          sendJson(res, 200, lineage);
          return;
        }

        // GET/POST /api/v1/jobs/:jobId/materials -> per-part PBR material overrides (`materials.json`)
        if (req.method === "GET" && subPath === "materials") {
          const materials = jobs.getJobMaterials(tenantId, jobId);
          if (materials === null) {
            sendJson(res, 404, { error: "Job not found" });
            return;
          }
          sendJson(res, 200, { jobId, materials });
          return;
        }

        if (req.method === "POST" && subPath === "materials") {
          try {
            const body = await readJsonBody(req, config.maxRequestBodyBytes);
            let overrides: Record<string, PartMaterialOverrideRecord | null> = {};
            if (body.materials && typeof body.materials === "object") {
              overrides = body.materials as Record<string, PartMaterialOverrideRecord | null>;
            } else if (typeof body.partName === "string") {
              overrides[body.partName] =
                body.override === null
                  ? null
                  : ((body.override && typeof body.override === "object"
                      ? body.override
                      : body) as PartMaterialOverrideRecord);
            }
            const result = jobs.updateJobMaterials(tenantId, jobId, overrides);
            if (!result.job) {
              sendJson(res, result.statusCode || 400, { error: result.error || "Unable to update materials" });
              return;
            }
            sendJson(res, 200, { ok: true, job: result.job, materials: result.materials });
            return;
          } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
            return;
          }
        }

        // GET/POST /api/v1/jobs/:jobId/storyboard -> dynamic subject-aware Remotion storyboard
        if (req.method === "GET" && subPath === "storyboard") {
          const regenerate = url.searchParams.get("regenerate") === "true";
          const resSb = await jobs.getOrCreateStoryboard(tenantId, jobId, { regenerate });
          if (!resSb.storyboard) {
            sendJson(res, resSb.statusCode || 404, { error: resSb.error || "Job not found" });
            return;
          }
          sendJson(res, 200, { jobId, storyboard: resSb.storyboard });
          return;
        }

        if (req.method === "POST" && subPath === "storyboard") {
          try {
            const body = await readJsonBody(req, config.maxRequestBodyBytes);
            if (body.regenerate === true) {
              const resSb = await jobs.getOrCreateStoryboard(tenantId, jobId, {
                regenerate: true,
                customInstruction: typeof body.instruction === "string" ? body.instruction : undefined,
              });
              if (!resSb.storyboard) {
                sendJson(res, resSb.statusCode || 404, { error: resSb.error || "Job not found" });
                return;
              }
              sendJson(res, 200, { ok: true, storyboard: resSb.storyboard });
              return;
            }
            const result = jobs.updateJobStoryboard(tenantId, jobId, body);
            if (!result.job) {
              sendJson(res, result.statusCode || 400, { error: result.error || "Unable to update storyboard" });
              return;
            }
            sendJson(res, 200, { ok: true, job: result.job, storyboard: result.storyboard });
            return;
          } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
            return;
          }
        }

        // POST /api/v1/jobs/:jobId/verify-reference -> on-demand VLM reference consistency verification (with lock, cooldown & optional auto-refine)
        if (req.method === "POST" && subPath === "verify-reference") {
          try {
            let body: Record<string, unknown> = {};
            try {
              body = await readJsonBody(req, config.maxRequestBodyBytes);
            } catch {
              body = {};
            }
            const rawRefThreshold = body.referenceConsistencyThreshold;
            const referenceConsistencyThreshold =
              rawRefThreshold !== undefined && rawRefThreshold !== null && rawRefThreshold !== ""
                ? Number(rawRefThreshold)
                : undefined;
            if (
              referenceConsistencyThreshold !== undefined &&
              (!Number.isFinite(referenceConsistencyThreshold) ||
                referenceConsistencyThreshold < 0 ||
                referenceConsistencyThreshold > 95)
            ) {
              sendJson(res, 400, {
                error: "Invalid `referenceConsistencyThreshold`. Expected a number between 0 and 95.",
              });
              return;
            }
            const autoRefineIfBelow = body.autoRefineIfBelow !== false;

            const verifyRes = await jobs.verifyJobReferenceConsistency(tenantId, jobId, {
              referenceConsistencyThreshold,
              autoRefineIfBelow,
            });
            if (!verifyRes.job) {
              if (verifyRes.retryAfterSec) {
                res.setHeader("Retry-After", String(verifyRes.retryAfterSec));
              }
              sendJson(res, verifyRes.statusCode || 400, {
                error: verifyRes.error || "Unable to verify reference consistency.",
                ...(verifyRes.retryAfterSec ? { retryAfterSec: verifyRes.retryAfterSec } : {}),
              });
              return;
            }
            sendJson(res, 200, {
              ok: true,
              job: verifyRes.job,
              critique: verifyRes.critique,
              autoRefineJob: verifyRes.autoRefineJob ?? null,
              referenceThumbUrl: verifyRes.referenceThumbUrl,
              previewUrl: verifyRes.previewUrl,
              previewBackUrl: verifyRes.previewBackUrl,
            });
          } catch (err) {
            sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }

        // POST /api/v1/jobs/:jobId/render-video -> trigger 1080p Remotion video + cover render
        if (req.method === "POST" && subPath === "render-video") {
          const updated = jobs.enqueueVideoRender(tenantId, jobId);
          if (!updated) {
            sendJson(res, 400, {
              error: "Job not found or 3D model build has not succeeded yet.",
            });
            return;
          }
          sendJson(res, 202, {
            job: updated,
            eventsUrl: `/api/v1/jobs/${updated.id}/events`,
          });
          return;
        }

        // GET /api/v1/jobs/:jobId/artifacts/:filename
        if (req.method === "GET" && subPath.startsWith("artifacts/")) {
          const filename = subPath.slice("artifacts/".length);
          const contentType = getArtifactContentType(filename);
          if (!contentType) {
            sendJson(res, 404, { error: "Unsupported artifact" });
            return;
          }
          let artifactPath = jobs.resolveArtifactPath(tenantId, jobId, filename);
          if (!artifactPath && filename === "blueprint.svg") {
            artifactPath = await jobs.ensureBlueprintArtifact(tenantId, jobId);
          }
          if (!artifactPath) {
            sendJson(res, 404, { error: "Artifact not found" });
            return;
          }
          serveFile(res, artifactPath, contentType, "public, max-age=3600");
          return;
        }
      }

      sendJson(res, 404, { error: "API route not found" });
      return;
    }

    // 4. Static frontend serving (`dist/` in production, fallback to `public/` assets)
    if (req.method === "GET" || req.method === "HEAD") {
      if (tryServeStaticFrom(config.webDistDir, pathname, res)) return;
      if (tryServeStaticFrom(config.publicDir, pathname, res)) return;
      // SPA fallback to built index.html
      if (tryServeStaticFrom(config.webDistDir, "/index.html", res)) return;
    }

    sendJson(res, 404, {
      error: "Not found. Run `npm run build` first so `dist/` is built for production serving.",
    });
  });

  server.on("close", () => {
    jobs.close();
  });

  return { server, jobs, config };
}

// Start server when invoked directly as entrypoint
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  const { server, config } = createSaasServer();
  const llm = getLlmStatus(config);
  server.listen(config.port, config.host, () => {
    const llmLabel = llm.configured
      ? `${llm.provider}/${llm.modelId}${llm.baseUrl ? ` @ ${llm.baseUrl}` : ""}`
      : "sculta-direct-only";
    console.log(
      `[nuwa-saas] Listening on http://${config.host}:${config.port} ` +
        `(auth=${config.authRequired ? "api-key" : "open-demo"}, ` +
        `llm=${llmLabel}, ` +
        `concurrency=${config.maxConcurrentJobs}, dataDir=${config.dataDir})`,
    );
  });

  const shutdown = (sig: string) => {
    console.log(`[nuwa-saas] Received ${sig}, shutting down gracefully...`);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
