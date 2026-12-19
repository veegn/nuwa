#!/usr/bin/env node
/**
 * End-to-End Multi-Tenant SaaS API & Static Web QA Suite
 *
 * Boots the compiled production server (`dist-server/index.js`) in an isolated temp data dir
 * with multi-tenant API keys enabled and verifies:
 * 1. Health endpoint & capability metadata
 * 2. API Key enforcement (401 without key)
 * 3. Template & direct Sculta-Pipe job compilation (202 -> SSE progress -> succeeded)
 * 4. Strict multi-tenant isolation (tenant_b cannot read tenant_a's job -> 404)
 * 5. Artifact downloads (model.glb, preview.png, blueprint.svg, rig.json, source.sculta)
 * 6. Built Vite frontend served at `/` (200 HTML)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createSaasServer } from "../dist-server/index.js";
import { loadConfig } from "../dist-server/config.js";
import { resolveLlmRuntime } from "../dist-server/services/llmConfig.js";
import { routeArchetypeFromPrompt } from "../dist-server/services/archetypeRouter.js";
import {
  classifyAllowedCcLicense,
  classifyReferenceLicense,
  extractSearchQueryEn,
  parseIncomingReferenceAsset,
  prepareReferenceInJobDir,
} from "../dist-server/services/referenceSearch.js";
import {
  buildTurnaroundImagePrompt,
  parseImageGenerationResponse,
  resolveLocalReferenceSheetPath,
} from "../dist-server/services/turnaroundGenerator.js";
import { inspectGlbBounds, mergeBaseAndAddonsGlb } from "../dist-server/services/glbKitbasher.js";
import { runRigQaValidation } from "../dist-server/services/rigQaValidator.js";
import { parseRigMetadata } from "../dist-server/services/scultaCompiler.js";
import { SqliteJobStore } from "../dist-server/services/jobStore.js";
import { SaasJobManager } from "../dist-server/services/jobManager.js";
import { markStageResumed, runStagePipeline } from "../dist-server/services/modelingPipeline.js";
import { buildDeterministicCritique, parseVisualCritiqueJson } from "../dist-server/services/visualCritic.js";
import { ORCHESTRATOR_TOOLS } from "../dist-server/services/agentChatService.js";

async function waitForJobDone(baseUrl, jobId, apiKey, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/v1/jobs/${jobId}`, {
      headers: { "X-API-Key": apiKey },
    });
    assert.equal(res.status, 200, `Expected 200 polling job ${jobId}`);
    const data = await res.json();
    if (data.job.status === "succeeded" || data.job.status === "failed") {
      return data.job;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

async function main() {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nuwa-saas-qa-"));
  const port = 18080 + Math.floor(Math.random() * 1000);
  const baseUrl = `http://127.0.0.1:${port}`;

  const config = loadConfig(process.cwd(), { skipDotEnv: true });
  config.port = port;
  config.host = "127.0.0.1";
  config.dataDir = tmpDataDir;
  config.apiKeys = [
    { tenantId: "tenant_a", key: "sk_test_tenant_a" },
    { tenantId: "tenant_b", key: "sk_test_tenant_b" },
  ];
  config.authRequired = true;
  config.rateLimitRpm = 60;
  config.llm = {
    provider: "custom",
    apiProtocol: "openai-completions",
    baseUrl: "https://gateway.example.com/v1",
    apiKey: "sk-test-secret-never-leak",
    model: "gpt-4o-custom",
    contextWindow: 128000,
    maxTokens: 16384,
    reasoning: false,
    thinkingLevel: "medium",
  };

  // Verify strict CC0 / CC-BY license filter & ZH->EN query mapping
  assert.equal(classifyAllowedCcLicense("CC0 1.0 Public Domain"), "CC0");
  assert.equal(classifyAllowedCcLicense("CC Attribution"), "CC-BY");
  assert.equal(classifyAllowedCcLicense("CC Attribution-NonCommercial"), null);
  assert.equal(classifyAllowedCcLicense("CC Attribution-NoDerivs"), null);
  assert.equal(classifyAllowedCcLicense("CC Attribution-ShareAlike"), null);
  assert.equal(classifyAllowedCcLicense("Standard"), null);
  assert.equal(extractSearchQueryEn("生成一只可爱的小狐狸"), "fox");
  assert.equal(classifyReferenceLicense("Visual Reference Image", { kitbashRequested: false }), "VISUAL-REF");
  assert.equal(classifyReferenceLicense("Visual Reference Image", { kitbashRequested: true }), null);

  // Verify Image-LLM 4-View turnaround prompt builder, response parser & path traversal guard
  const foxTurnaround = buildTurnaroundImagePrompt("生成一只可爱的小狐狸");
  assert.equal(foxTurnaround.subjectEn, "fox");
  assert.ok(foxTurnaround.prompt.includes("4-view orthographic"));
  assert.ok(foxTurnaround.prompt.includes("Front view"));
  const shibaTurnaround = buildTurnaroundImagePrompt("一只穿复古飞行员夹克的小柴犬");
  assert.ok(shibaTurnaround.prompt.includes("一只穿复古飞行员夹克的小柴犬"));
  const tinyPngB64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
  const parsedStdImg = parseImageGenerationResponse({
    data: [{ b64_json: tinyPngB64 }],
  });
  assert.equal(parsedStdImg.b64Json, tinyPngB64);
  assert.equal(parsedStdImg.mimeType, "image/png");
  const parsedChatImg = parseImageGenerationResponse({
    choices: [{ message: { content: "![4view](data:image/jpeg;base64,/9j/4AAQSkZJRg==)" } }],
  });
  assert.equal(parsedChatImg.mimeType, "image/jpeg");
  assert.equal(parsedChatImg.b64Json, "/9j/4AAQSkZJRg==");
  const mockSheetsDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nuwa-sheets-"));
  assert.equal(
    resolveLocalReferenceSheetPath(mockSheetsDataDir, "/api/v1/references/images/../../etc/passwd"),
    null,
  );
  assert.ok(
    resolveLocalReferenceSheetPath(mockSheetsDataDir, "/api/v1/references/images/ref_abc123.png"),
  );
  const parsedLocalAsset = parseIncomingReferenceAsset(
    {
      id: "imgllm:abc123",
      provider: "image-llm",
      title: "fox 四视图 (gpt-image-2.6)",
      license: "VISUAL-REF",
      imageUrl: "/api/v1/references/images/ref_abc123.png",
      thumbnailUrl: "/api/v1/references/images/ref_abc123.png",
    },
    false,
  );
  assert.equal(parsedLocalAsset.asset?.provider, "image-llm");
  assert.equal(parsedLocalAsset.asset?.supportsKitbash, false);

  // Verify pure-Node GLB Kitbasher bounds inspection & scene merge
  const sampleGlb = path.resolve(process.cwd(), "public/model-sculta.glb");
  const sampleBounds = inspectGlbBounds(sampleGlb, 1.05);
  assert.ok(sampleBounds.normalizedScultaBbox.height > 0.5);
  const mergedGlb = path.join(tmpDataDir, "kitbash-merged.glb");
  mergeBaseAndAddonsGlb({
    baseGlbPath: sampleGlb,
    addonsGlbPath: sampleGlb,
    outGlbPath: mergedGlb,
    bounds: sampleBounds,
  });
  const mergedBuf = fs.readFileSync(mergedGlb);
  assert.equal(mergedBuf.readUInt32LE(0), 0x46546c67, "Merged file must have valid glTF magic header");
  assert.ok(mergedBuf.length > fs.statSync(sampleGlb).size, "Merged GLB should combine base + addons");

  // Verify Archetype Router selects natural animal archetypes (not humanoid) unless explicitly requested
  assert.equal(routeArchetypeFromPrompt("帮我生成一个小兔子，需要会跳跃，竖耳朵动作").archetype, "quadruped");
  assert.equal(routeArchetypeFromPrompt("生成一只小狐狸").archetype, "quadruped");
  assert.equal(routeArchetypeFromPrompt("生成一只凤凰").archetype, "avian");
  assert.equal(routeArchetypeFromPrompt("生成一只海豚").archetype, "aquatic");
  assert.equal(routeArchetypeFromPrompt("生成一个穿衣服的拟人小熊手办").archetype, "biped");

  // Verify deterministic Action Rigging Self-QA Validator catches unbound parts, swapped L/R signs & cranial misbinds
  const brokenSculta = `
# @archetype biped
# @joint hips 0 0 0.58
# @joint chest 0 0 0.80
# @joint head 0 0 1.15
# @joint left_shoulder 0.28 0 0.90
# @joint right_shoulder 0.28 0 0.90
# @joint left_hip -0.15 0 0.50
# @joint right_hip 0.15 0 0.50
# @bind torso_core chest
# @bind head_sphere head
# @bind eye_left_gloss hips
`;
  const brokenRig = parseRigMetadata(brokenSculta, "broken-rig");
  const brokenStdout = [
    "  - torso_core: tris=500, bbox=[-0.2, -0.2, 0.5]..[0.2, 0.2, 1.0]",
    "  - head_sphere: tris=500, bbox=[-0.2, -0.2, 1.0]..[0.2, 0.2, 1.4]",
    "  - eye_left_gloss: tris=60, bbox=[-0.1, -0.25, 1.15]..[-0.04, -0.18, 1.22]",
    "  - beret_hat: tris=200, bbox=[-0.18, -0.18, 1.38]..[0.18, 0.18, 1.56]",
  ].join("\n");
  const brokenRigQa = runRigQaValidation({
    scultaSource: brokenSculta,
    rig: brokenRig,
    stdout: brokenStdout,
    sceneBounds: { minX: -0.3, minY: -0.3, minZ: 0.0, maxX: 0.3, maxY: 0.3, maxZ: 1.56 },
  });
  assert.equal(brokenRigQa.ok, false, "Broken rig fixture must fail Rig Self-QA");
  assert.ok(brokenRigQa.unboundParts.includes("beret_hat"), "Missing @bind beret_hat must be reported");
  assert.ok(
    brokenRigQa.autoFixHints.some((h) => h.includes("# @bind beret_hat head")),
    "Auto-fix hint should suggest binding beret_hat to head",
  );
  assert.ok(
    brokenRigQa.severeWarnings.some((w) => w.includes("left_shoulder") || w.includes("X 坐标")),
    "Swapped left_shoulder positive X must be flagged",
  );
  assert.ok(
    brokenRigQa.severeWarnings.some((w) => w.includes("eye_left_gloss") && w.includes("hips")),
    "Cranial eye bound to hips must be flagged",
  );

  // Verify LLM custom endpoint + official provider resolution directly
  const customRuntime = resolveLlmRuntime(config.llm);
  assert.equal(customRuntime.summary.configured, true);
  assert.equal(customRuntime.summary.provider, "custom");
  assert.equal(customRuntime.summary.modelId, "gpt-4o-custom");
  assert.equal(customRuntime.summary.thinkingLevel, "medium");

  // Verify LLM_THINKING_LEVEL automatically enables reasoning when LLM_REASONING is omitted
  const prevThinkEnv = process.env.LLM_THINKING_LEVEL;
  const prevReasEnv = process.env.LLM_REASONING;
  try {
    process.env.LLM_THINKING_LEVEL = "high";
    delete process.env.LLM_REASONING;
    const autoReasCfg = loadConfig(process.cwd(), { skipDotEnv: true });
    assert.equal(autoReasCfg.llm.thinkingLevel, "high");
    assert.equal(autoReasCfg.llm.reasoning, true);
    assert.equal(autoReasCfg.llm.maxTokens, 32768);
    assert.equal(autoReasCfg.jobTimeoutMs, 300000);
  } finally {
    if (prevThinkEnv === undefined) delete process.env.LLM_THINKING_LEVEL;
    else process.env.LLM_THINKING_LEVEL = prevThinkEnv;
    if (prevReasEnv === undefined) delete process.env.LLM_REASONING;
    else process.env.LLM_REASONING = prevReasEnv;
  }
  assert.equal(customRuntime.summary.baseUrl, "https://gateway.example.com/v1");
  assert.equal(customRuntime.summary.protocol, "openai-completions");
  assert.equal(customRuntime.summary.supportsVision, true);
  const resolvedKey = await customRuntime.modelRegistry.getApiKeyForProvider("custom");
  assert.equal(resolvedKey, "sk-test-secret-never-leak");

  const officialRuntime = resolveLlmRuntime({
    provider: "anthropic",
    apiProtocol: "anthropic-messages",
    baseUrl: undefined,
    apiKey: "sk-ant-test-key",
    model: "claude-sonnet-4-5",
    contextWindow: 200000,
    maxTokens: 16384,
    reasoning: false,
    thinkingLevel: undefined,
  });
  assert.equal(officialRuntime.summary.configured, true);
  assert.equal(officialRuntime.summary.provider, "anthropic");
  assert.equal(officialRuntime.summary.modelId, "claude-sonnet-4-5");
  assert.equal(officialRuntime.summary.supportsVision, true);

  const { server } = createSaasServer(config);
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));

  try {
    // 1. Health & Static SPA (verify LLM status exposed cleanly without leaking API key)
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthRaw = await healthRes.text();
    assert.ok(!healthRaw.includes("sk-test-secret-never-leak"), "Health endpoint must never leak LLM API key");
    const health = JSON.parse(healthRaw);
    assert.equal(health.status, "ok");
    assert.equal(health.authRequired, true);
    assert.equal(health.llmConfigured, true);
    assert.equal(health.llm.provider, "custom");
    assert.equal(health.llm.modelId, "gpt-4o-custom");
    assert.equal(health.llm.baseUrl, "https://gateway.example.com/v1");

    const spaRes = await fetch(`${baseUrl}/`);
    assert.equal(spaRes.status, 200);
    const spaHtml = await spaRes.text();
    assert.match(spaHtml, /NUWA 3D STUDIO/i);

    // 2. Auth enforcement (missing key -> 401)
    const unauthRes = await fetch(`${baseUrl}/api/v1/jobs`);
    assert.equal(unauthRes.status, 401);

    // 3. Submit template compile job as tenant_a
    const createRes = await fetch(`${baseUrl}/api/v1/jobs/generate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "sk_test_tenant_a",
      },
      body: JSON.stringify({
        name: "saas-qa-bear",
        templateId: "plush-doll",
        preset: "plush",
      }),
    });
    assert.equal(createRes.status, 202);
    const created = await createRes.json();
    const jobId = created.job.id;
    assert.ok(jobId.startsWith("job_"));

    // 4. Verify SSE stream emits snapshot event
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/events`, {
      headers: { "X-API-Key": "sk_test_tenant_a" },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    const sseText = new TextDecoder().decode(firstChunk.value || new Uint8Array());
    assert.match(sseText, /event:\s*snapshot/);
    sseController.abort();

    // 5. Wait for Sculta compile + watertight QA completion
    const completed = await waitForJobDone(baseUrl, jobId, "sk_test_tenant_a");
    assert.equal(completed.status, "succeeded", `Job failed: ${completed.error}`);
    assert.equal(completed.telemetry?.watertight, true);
    assert.equal(completed.telemetry?.jointCount, 15);
    assert.equal(completed.telemetry?.rigQa?.ok, true, "plush-doll template must pass Action Rigging Self-QA");
    assert.ok((completed.telemetry?.rigQa?.score ?? 0) >= 95, "plush-doll Rig QA score should be >= 95");
    assert.equal(completed.telemetry?.rigQa?.unboundCount, 0, "plush-doll template should have 0 unbound parts");

    const rigArtifactRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/artifacts/rig.json`, {
      headers: { "X-API-Key": "sk_test_tenant_a" },
    });
    assert.equal(rigArtifactRes.status, 200);
    const rigArtifactJson = await rigArtifactRes.json();
    assert.equal(rigArtifactJson.rigQa?.ok, true, "rig.json must persist rigQa report");

    // 6. Verify all compiled artifacts are downloadable
    for (const file of ["model.glb", "preview.png", "blueprint.svg", "rig.json", "source.sculta"]) {
      const artRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/artifacts/${file}`, {
        headers: { "X-API-Key": "sk_test_tenant_a" },
      });
      assert.equal(artRes.status, 200, `Artifact ${file} should return 200`);
      const buf = Buffer.from(await artRes.arrayBuffer());
      assert.ok(buf.length > 0, `Artifact ${file} should be non-empty`);
    }

    // 7. Verify strict tenant isolation (tenant_b cannot read tenant_a's job or artifacts)
    const crossJobRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}`, {
      headers: { "X-API-Key": "sk_test_tenant_b" },
    });
    assert.equal(crossJobRes.status, 404, "Cross-tenant job access must be blocked with 404");

    const crossArtRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/artifacts/model.glb`, {
      headers: { "X-API-Key": "sk_test_tenant_b" },
    });
    assert.equal(crossArtRes.status, 404, "Cross-tenant artifact access must be blocked with 404");

    // 8. Verify webhook SSRF protection rejects private/loopback URLs
    const ssrfRes = await fetch(`${baseUrl}/api/v1/jobs/generate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "sk_test_tenant_a",
      },
      body: JSON.stringify({
        templateId: "plush-doll",
        webhookUrl: "http://127.0.0.1:9999/steal",
      }),
    });
    assert.equal(ssrfRes.status, 400, "Loopback webhook URL must be rejected");

    // 9. Verify non-commercial CC-BY-NC reference license is rejected with 400
    const badLicRes = await fetch(`${baseUrl}/api/v1/jobs/generate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "sk_test_tenant_a",
      },
      body: JSON.stringify({
        prompt: "remix a fox",
        referenceAsset: {
          id: "sketchfab:test",
          provider: "sketchfab",
          title: "NC Fox",
          author: "Someone",
          licenseLabel: "CC Attribution-NonCommercial",
        },
      }),
    });
    assert.equal(badLicRes.status, 400, "CC-BY-NC reference asset must be rejected");

    // 9.5 Verify Image-LLM (gpt-image-2.6) 4-view generation endpoint, auth, local disk copy & direct URL paste
    const unauthImgRes = await fetch(`${baseUrl}/api/v1/references/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "小狐狸" }),
    });
    assert.equal(unauthImgRes.status, 401, "Missing API key must return 401 for /references/generate");

    // Mock OpenAI /v1/images/generations upstream to verify real HTTP -> PNG file -> /references/images/:id -> prepareReferenceInJobDir
    let capturedImgReqModel = "";
    const mockImgServer = http.createServer((mReq, mRes) => {
      if (mReq.method === "POST" && mReq.url === "/v1/images/generations") {
        let raw = "";
        mReq.on("data", (c) => {
          raw += c;
        });
        mReq.on("end", () => {
          const parsed = JSON.parse(raw || "{}");
          capturedImgReqModel = parsed.model || "";
          mRes.writeHead(200, { "content-type": "application/json" });
          mRes.end(JSON.stringify({ data: [{ b64_json: tinyPngB64 }] }));
        });
        return;
      }
      mRes.writeHead(404);
      mRes.end();
    });
    await new Promise((resolve) => mockImgServer.listen(0, "127.0.0.1", resolve));
    const mockImgAddr = mockImgServer.address();
    const prevImgBase = config.imageLlm.baseUrl;
    const prevImgKey = config.imageLlm.apiKey;
    try {
      config.imageLlm.baseUrl = `http://127.0.0.1:${mockImgAddr.port}/v1`;
      config.imageLlm.apiKey = "sk-mock-image-key";

      const genRefRes = await fetch(`${baseUrl}/api/v1/references/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
        body: JSON.stringify({ query: "小狐狸", archetype: "quadruped" }),
      });
      assert.equal(genRefRes.status, 200);
      const genRefJson = await genRefRes.json();
      assert.equal(capturedImgReqModel, "gpt-image-2.6");
      assert.equal(genRefJson.queryEn, "fox");
      assert.equal(genRefJson.backendUsed, "image-llm");
      assert.equal(genRefJson.results.length, 1);
      assert.equal(genRefJson.results[0].provider, "image-llm");
      assert.equal(genRefJson.results[0].license, "VISUAL-REF");
      assert.equal(genRefJson.results[0].supportsKitbash, false);
      assert.ok(genRefJson.results[0].thumbnailUrl.startsWith("/api/v1/references/images/ref_"));

      // Verify local generated PNG serving with auth & path traversal protection
      const unauthServeRes = await fetch(`${baseUrl}${genRefJson.results[0].thumbnailUrl}`);
      assert.equal(unauthServeRes.status, 401);
      const serveImgRes = await fetch(
        `${baseUrl}${genRefJson.results[0].thumbnailUrl}?apiKey=sk_test_tenant_a`,
      );
      assert.equal(serveImgRes.status, 200);
      assert.equal(serveImgRes.headers.get("content-type"), "image/png");
      const travRes = await fetch(`${baseUrl}/api/v1/references/images/..%2F..%2Fetc%2Fpasswd`, {
        headers: { "X-API-Key": "sk_test_tenant_a" },
      });
      assert.equal(travRes.status, 404);

      // Verify prepareReferenceInJobDir copies local generated sheet cleanly into jobDir/ref_thumb.png
      const prepJobDir = fs.mkdtempSync(path.join(os.tmpdir(), "nuwa-prep-ref-"));
      const prepared = await prepareReferenceInJobDir({
        asset: genRefJson.results[0],
        jobDir: prepJobDir,
        wantGlb: false,
        dataDir: config.dataDir,
      });
      assert.equal(prepared.thumbFilename, "ref_thumb.png");
      assert.ok(prepared.thumbPath && fs.existsSync(prepared.thumbPath));
      fs.rmSync(prepJobDir, { recursive: true, force: true });
    } finally {
      config.imageLlm.baseUrl = prevImgBase;
      config.imageLlm.apiKey = prevImgKey;
      await new Promise((resolve) => mockImgServer.close(resolve));
      fs.rmSync(mockSheetsDataDir, { recursive: true, force: true });
    }

    // Verify unconfigured state returns helpful setupHint instead of crashing
    const prevKeyUnconf = config.imageLlm.apiKey;
    config.imageLlm.apiKey = undefined;
    try {
      const unconfRes = await fetch(`${baseUrl}/api/v1/references/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
        body: JSON.stringify({ query: "小狐狸" }),
      });
      assert.equal(unconfRes.status, 200);
      const unconfJson = await unconfRes.json();
      assert.equal(unconfJson.imageLlmConfigured, false);
      assert.equal(unconfJson.results.length, 0);
      assert.ok(unconfJson.setupHint);
    } finally {
      config.imageLlm.apiKey = prevKeyUnconf;
    }

    const directUrlSearch = await fetch(
      `${baseUrl}/api/v1/references/search?q=${encodeURIComponent("https://example.com/fox-turnaround.png")}`,
      { headers: { "X-API-Key": "sk_test_tenant_a" } },
    );
    assert.equal(directUrlSearch.status, 200);
    const directUrlJson = await directUrlSearch.json();
    assert.equal(directUrlJson.backendUsed, "direct-url");
    assert.equal(directUrlJson.results.length, 1);
    assert.equal(directUrlJson.results[0].license, "VISUAL-REF");
    assert.equal(directUrlJson.results[0].supportsKitbash, false);

    // 10. Verify HITL Rig Rebind (`POST /api/v1/jobs/:jobId/rig-rebind`) persists into rig.json + source.sculta
    const rebindRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/rig-rebind`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "sk_test_tenant_a",
      },
      body: JSON.stringify({ partName: "beret_hat", joint: "head" }),
    });
    assert.equal(rebindRes.status, 200, "Valid rig-rebind must return 200");
    const rebindJson = await rebindRes.json();
    assert.equal(rebindJson.rigConfig.partToJoint.beret_hat, "head");

    // 11. Verify HITL Gate 1 (`interactive: true`) pauses in `waiting_for_input`, releases worker queue (`activeJobs === 0`), and cancels cleanly
    const hitlCreateRes = await fetch(`${baseUrl}/api/v1/jobs/generate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "sk_test_tenant_a",
      },
      body: JSON.stringify({
        name: "hitl-fox-gate-test",
        prompt: "一只自然四足小狐狸，戴着绿色围巾",
        interactive: true,
        referenceAsset: {
          id: "polyhaven:test_fox",
          provider: "polyhaven",
          title: "Test Fox",
          author: "Poly Haven",
          licenseLabel: "CC0",
        },
      }),
    });
    assert.equal(hitlCreateRes.status, 202, "Interactive HITL job creation must return 202");
    const hitlJobId = (await hitlCreateRes.json()).job.id;

    let pausedJob = null;
    for (let i = 0; i < 40; i++) {
      const r = await fetch(`${baseUrl}/api/v1/jobs/${hitlJobId}`, {
        headers: { "X-API-Key": "sk_test_tenant_a" },
      });
      const j = (await r.json()).job;
      if (j.status === "waiting_for_input") {
        pausedJob = j;
        break;
      }
      await new Promise((res) => setTimeout(res, 150));
    }
    assert.ok(pausedJob, "Interactive job must pause in waiting_for_input for plan_confirm");
    assert.equal(pausedJob.checkpoint?.kind, "plan_confirm");
    assert.equal(pausedJob.checkpoint?.plan?.archetype, "quadruped");

    // Verify worker slot is released while paused!
    const healthWhilePaused = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(healthWhilePaused.queue.activeJobs, 0, "waiting_for_input must release active worker slot");

    // Verify cross-tenant resume is blocked with 404
    const crossResumeRes = await fetch(`${baseUrl}/api/v1/jobs/${hitlJobId}/resume`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "sk_test_tenant_b",
      },
      body: JSON.stringify({ action: "cancel" }),
    });
    assert.equal(crossResumeRes.status, 404, "Cross-tenant resume must return 404");

    // Cancel cleanly via resume
    const cancelRes = await fetch(`${baseUrl}/api/v1/jobs/${hitlJobId}/resume`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "sk_test_tenant_a",
      },
      body: JSON.stringify({ action: "cancel" }),
    });
    assert.equal(cancelRes.status, 200, "Valid resume cancel must return 200");
    assert.equal((await cancelRes.json()).job.status, "failed");

    // 11.5 Verify Conversational Agent Chat Router (`/api/v1/agent/chat`)
    const unauthChatRes = await fetch(`${baseUrl}/api/v1/agent/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "你好" }),
    });
    assert.equal(unauthChatRes.status, 401, "Chat endpoint must enforce API key");

    const crossChatRes = await fetch(`${baseUrl}/api/v1/agent/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_b" },
      body: JSON.stringify({ message: "当前模型有哪些部件？", activeJobId: jobId }),
    });
    assert.equal(crossChatRes.status, 404, "Cross-tenant activeJobId in chat must return 404");

    const greetRes = await fetch(`${baseUrl}/api/v1/agent/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
      body: JSON.stringify({ message: "当前模型有哪些部件和关节？", activeJobId: jobId }),
    });
    assert.equal(greetRes.status, 200);
    const greetData = await greetRes.json();
    assert.equal(greetData.action, "reply");
    assert.match(greetData.reply, /saas-qa-bear/);
    assert.match(greetData.reply, /Rig QA 100\/100/, "Chat Q&A must include Rig QA score from rig.json");
    assert.match(greetData.reply, /hips_part|torso_part|head_main/, "Chat Q&A must read actual part bindings from rig.json");
    assert.ok(Array.isArray(greetData.suggestedPrompts) && greetData.suggestedPrompts.length > 0);

    const newGenRouteRes = await fetch(`${baseUrl}/api/v1/agent/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
      body: JSON.stringify({ message: "一只Q版小柴犬公仔，戴着暖橙色围巾，自然四足站立" }),
    });
    assert.equal(newGenRouteRes.status, 200);
    assert.equal((await newGenRouteRes.json()).action, "generate");

    const editRouteRes = await fetch(`${baseUrl}/api/v1/agent/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
      body: JSON.stringify({
        message: "把帽子改成深蓝色",
        activeJobId: jobId,
        selectedPart: "beret_hat",
      }),
    });
    assert.equal(editRouteRes.status, 200);
    const editRouteData = await editRouteRes.json();
    assert.equal(editRouteData.action, "edit");
    assert.match(editRouteData.refinedPrompt || "", /beret_hat/);

    // 12. Verify incremental secondary edit (`POST /api/v1/jobs/:jobId/edit`) lineage, validation & tenant isolation
    const emptyEditRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/edit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "sk_test_tenant_a",
      },
      body: JSON.stringify({ instruction: "   " }),
    });
    assert.equal(emptyEditRes.status, 400, "Empty edit instruction must return 400");

    const crossEditRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/edit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "sk_test_tenant_b",
      },
      body: JSON.stringify({ instruction: "make hat blue" }),
    });
    assert.equal(crossEditRes.status, 404, "Cross-tenant edit fork must return 404");

    const forkRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/edit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": "sk_test_tenant_a",
      },
      body: JSON.stringify({ instruction: "把帽子改成深蓝色并加一个金色徽章" }),
    });
    assert.equal(forkRes.status, 202, "Valid incremental edit fork must return 202");
    const forkData = await forkRes.json();
    assert.equal(forkData.job.mode, "edit");
    assert.equal(forkData.job.parentJobId, jobId);
    assert.equal(forkData.job.rootJobId, jobId);
    assert.equal(forkData.job.version, 2);
    assert.ok(forkData.job.artifacts["source.sculta"], "Forked edit job must copy parent source.sculta");
    assert.ok(forkData.job.artifacts["parent_preview.png"], "Forked edit job must copy parent preview.png");

    // 13. P0-1 Verify SQLite Durable Queue & Crash Restart Recovery
    assert.equal(health.queue.durableQueue, true, "Health endpoint must advertise durableQueue=true");
    assert.ok(
      Array.isArray(completed.stages) &&
        completed.stages.map((s) => s.id).join(",") === "build,rig,publish" &&
        completed.stages.every((s) => s.status === "succeeded"),
      "Compiled job must persist completed Stage pipeline records",
    );

    const recoveryTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nuwa-recovery-qa-"));
    try {
      const store1 = new SqliteJobStore(recoveryTmpDir);
      const nowIso = new Date().toISOString();
      const recJobId = "job_crash_recover_1";
      const recJobDir = path.join(recoveryTmpDir, "tenants", "tenant_rec", "jobs", recJobId);
      fs.mkdirSync(recJobDir, { recursive: true });
      fs.copyFileSync(
        path.resolve(process.cwd(), "sculta/plush-doll.sculta"),
        path.join(recJobDir, "source.sculta"),
      );
      // Simulate an exhausted job that crashed 3 times already -> should be marked failed on boot
      const badJobId = "job_crash_exhausted";
      store1.saveJob({
        id: badJobId,
        tenantId: "tenant_rec",
        name: "exhausted-job",
        mode: "sculta",
        status: "running",
        videoStatus: "idle",
        preset: "plush",
        createdAt: nowIso,
        updatedAt: nowIso,
        artifacts: {},
        events: [],
      });
      store1.enqueueTask("model", "tenant_rec", badJobId);
      // Claim 3 times across simulated crashes (attempts=1 -> 2 -> 3, left running)
      assert.equal(store1.claimNextTask()?.jobId, badJobId);
      store1.recoverInterruptedTasks(3);
      assert.equal(store1.claimNextTask()?.jobId, badJobId);
      store1.recoverInterruptedTasks(3);
      assert.equal(store1.claimNextTask()?.jobId, badJobId);

      // Now enqueue a single-crash recoverable job (attempts=1, left running)
      store1.saveJob({
        id: recJobId,
        tenantId: "tenant_rec",
        name: "recovered-bear",
        mode: "sculta",
        status: "running",
        videoStatus: "idle",
        preset: "plush",
        createdAt: nowIso,
        updatedAt: nowIso,
        artifacts: {},
        events: [],
        stages: [{ id: "build", label: "Build", status: "running", attempt: 1 }],
      });
      store1.enqueueTask("model", "tenant_rec", recJobId);
      assert.equal(store1.claimNextTask()?.jobId, recJobId);
      store1.close();

      // Re-open with a fresh SaasJobManager -> must auto-recover recJobId and fail badJobId!
      const recCfg = loadConfig(process.cwd(), { skipDotEnv: true });
      recCfg.dataDir = recoveryTmpDir;
      recCfg.maxConcurrentJobs = 1;
      const recManager = new SaasJobManager(recCfg);
      try {
        const recSummary = recManager.getRecoverySummary();
        assert.equal(recSummary.failedExceededAttempts, 1, "Exhausted task must be abandoned on boot");
        const badJob = recManager.getJob("tenant_rec", badJobId);
        assert.equal(badJob?.status, "failed");

        // Wait for the recovered job to compile and succeed automatically
        const deadline = Date.now() + 20000;
        let recoveredJob = recManager.getJob("tenant_rec", recJobId);
        while (Date.now() < deadline && recoveredJob?.status !== "succeeded" && recoveredJob?.status !== "failed") {
          await new Promise((r) => setTimeout(r, 150));
          recoveredJob = recManager.getJob("tenant_rec", recJobId);
        }
        assert.equal(recoveredJob?.status, "succeeded", "Interrupted job must recover and finish after restart");
        assert.ok(
          recoveredJob?.events.some((e) => e.stage === "recovered"),
          "Recovered job must record a `recovered` progress event",
        );
      } finally {
        recManager.close();
      }
    } finally {
      fs.rmSync(recoveryTmpDir, { recursive: true, force: true });
    }

    // 14. P0-2 Verify Resumable Stage Pipeline (pause at HITL checkpoint -> resume skips completed stages)
    let planRuns = 0;
    let buildRuns = 0;
    const mockPipeStages = [
      {
        id: "plan",
        label: "Plan",
        run: async () => {
          planRuns++;
          return { summary: "Planned" };
        },
        hitlCheckpoint: (c) => (c.pausePlan ? { kind: "plan_confirm" } : null),
      },
      {
        id: "build",
        label: "Build",
        run: async () => {
          buildRuns++;
          return { summary: "Built" };
        },
      },
    ];
    let savedPipeStages = [];
    const pausedRun = await runStagePipeline({
      stages: mockPipeStages,
      ctx: { pausePlan: true },
      onPersist: (st) => {
        savedPipeStages = st;
      },
    });
    assert.equal(pausedRun.status, "paused");
    assert.equal(pausedRun.pausedStageId, "plan");
    assert.equal(planRuns, 1);
    assert.equal(buildRuns, 0);

    const resumedStages = markStageResumed(savedPipeStages, "plan", { resetDownstream: true });
    const completedRun = await runStagePipeline({
      stages: mockPipeStages,
      existingStages: resumedStages,
      ctx: { pausePlan: false },
      onPersist: (st) => {
        savedPipeStages = st;
      },
    });
    assert.equal(completedRun.status, "completed");
    assert.equal(planRuns, 1, "Resumed pipeline must NOT re-execute already succeeded `plan` stage");
    assert.equal(buildRuns, 1, "Resumed pipeline must execute remaining `build` stage");

    // 15. P0-3 Verify Independent VLM Visual Critic Rubric Parser & Anti-Hallucination Hard Gate
    const cleanDet = buildDeterministicCritique(
      {
        ok: true,
        exitCode: 0,
        elapsedMs: 120,
        stdout: "",
        stderr: "",
        jointCount: 15,
        watertight: { checkedParts: 16, allWatertight: true, parts: [] },
        quality: {
          checkedParts: 16,
          distinctMaterials: 5,
          bounds: { minX: -0.3, maxX: 0.3, minY: -0.2, maxY: 0.2, minZ: 0, maxZ: 1.2 },
          warnings: [],
          severeWarnings: [],
        },
        rigQa: { ok: true, score: 100, archetype: "biped", boundParts: 16, totalParts: 16, unboundParts: [], autoFixHints: [], checks: [] },
        files: { sourceSculta: "", modelGlb: "", previewPng: "", blueprintSvg: "", rigJson: "" },
      },
      75,
    );
    const vlmPass = parseVisualCritiqueJson(
      '```json\n{"silhouette":88,"proportion":85,"partSeparation":90,"grounding":95,"palette":86,"pass":true,"summary":"Clean sculpted silhouette.","issues":[]}\n```',
      cleanDet,
      75,
      "gpt-6-luna",
      420,
    );
    assert.equal(vlmPass.mode, "vlm");
    assert.equal(vlmPass.pass, true);
    assert.ok(vlmPass.scores.overall >= 85);

    const vlmFail = parseVisualCritiqueJson(
      '{"silhouette":42,"proportion":60,"partSeparation":70,"grounding":85,"palette":75,"pass":true,"summary":"Arms float.","issues":["Connect arms to torso"]}',
      cleanDet,
      75,
      "gpt-6-luna",
      310,
    );
    assert.equal(vlmFail.pass, false, "Critical silhouette < 50 must force pass=false even if VLM claimed pass=true");
    assert.ok(vlmFail.issues.includes("Connect arms to torso"));

    const brokenDet = buildDeterministicCritique(null, 75);
    const hallucinatedPass = parseVisualCritiqueJson(
      '{"silhouette":99,"proportion":99,"partSeparation":99,"grounding":99,"palette":99,"pass":true,"summary":"Great","issues":[]}',
      brokenDet,
      75,
    );
    assert.equal(hallucinatedPass.pass, false, "Hard deterministic failure must override hallucinated VLM pass");

    // 16. P0-4 Verify Tool-Calling Conversational Orchestrator tools & live `rebind_part` execution
    const toolNames = ORCHESTRATOR_TOOLS.map((t) => t.name);
    for (const expectedTool of [
      "create_model",
      "edit_model",
      "generate_turnaround",
      "rebind_part",
      "render_video",
      "inspect_job",
    ]) {
      assert.ok(toolNames.includes(expectedTool), `Orchestrator must expose tool ${expectedTool}`);
    }
    const chatRebindRes = await fetch(`${baseUrl}/api/v1/agent/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
      body: JSON.stringify({
        message: "把 beret_hat 绑定到 chest 关节",
        activeJobId: jobId,
      }),
    });
    assert.equal(chatRebindRes.status, 200);
    const chatRebindData = await chatRebindRes.json();
    assert.equal(chatRebindData.action, "tool_executed");
    assert.equal(chatRebindData.toolResults?.[0]?.tool, "rebind_part");
    assert.equal(chatRebindData.toolResults?.[0]?.ok, true);

    console.log(
      JSON.stringify(
        {
          ok: true,
          baseUrl,
          testedJobId: jobId,
          elapsedMs: completed.elapsedMs,
          telemetry: completed.telemetry,
          checks: [
            "cc_license_whitelist_and_zh_query_ok",
            "glb_kitbasher_bounds_and_merge_ok",
            "archetype_router_quadruped_avian_aquatic_biped_ok",
            "llm_custom_endpoint_resolution_ok",
            "llm_official_provider_resolution_ok",
            "health_ok_no_secret_leak",
            "static_spa_200",
            "auth_401_enforced",
            "template_compile_watertight_pass",
            "sse_stream_snapshot_ok",
            "artifacts_download_ok",
            "multi_tenant_isolation_404",
            "webhook_ssrf_blocked_400",
            "cc_by_nc_reference_blocked_400",
            "edit_fork_lineage_and_tenant_isolation_ok",
            "hitl_rig_rebind_persisted_ok",
            "hitl_plan_gate_nonblocking_queue_release_ok",
            "rig_qa_validator_gate_and_rig_json_ok",
            "agent_chat_conversational_routing_ok",
            "image_llm_turnaround_generate_and_url_paste_ok",
            "sqlite_durable_queue_and_restart_recovery_ok",
            "stage_pipeline_checkpoint_and_resume_ok",
            "independent_visual_critic_rubric_ok",
            "tool_calling_orchestrator_ok",
          ],
        },
        null,
        2,
      ),
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[qa:saas] Failed:", err);
  process.exit(1);
});
