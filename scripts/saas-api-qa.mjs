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
import { resolveLlmRuntime, resolveLlmRuntimeForRole } from "../dist-server/services/llmConfig.js";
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
  parseCloudflareImagePayload,
  parseImageGenerationResponse,
  resolveLocalReferenceSheetPath,
} from "../dist-server/services/turnaroundGenerator.js";
import { inspectGlbBounds, mergeBaseAndAddonsGlb } from "../dist-server/services/glbKitbasher.js";
import {
  analyzePartConnectivity,
  applyRigAutoPatch,
  runRigQaValidation,
} from "../dist-server/services/rigQaValidator.js";
import {
  analyzeGeometryQuality,
  extractParentGeometryAnchors,
  parseRigMetadata,
} from "../dist-server/services/scultaCompiler.js";
import { SqliteJobStore } from "../dist-server/services/jobStore.js";
import { evaluateVersionComparison, SaasJobManager } from "../dist-server/services/jobManager.js";
import { markStageResumed, runStagePipeline } from "../dist-server/services/modelingPipeline.js";
import {
  buildDeterministicCritique,
  parseVisualCritiqueJson,
  resolveReferenceViewKind,
} from "../dist-server/services/visualCritic.js";
import { ORCHESTRATOR_TOOLS } from "../dist-server/services/agentChatService.js";
import { selectBestSnapshot } from "../dist-server/services/piAgentRunner.js";
import { convertGlbBufferToBinaryStl, convertGlbBufferToUsdz } from "../dist-server/services/meshExporter.js";
import { buildDeterministicStoryboard } from "../dist-server/services/storyboardGenerator.js";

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

  // Verify Archetype Router selects natural animal, prop & mecha archetypes accurately
  assert.equal(routeArchetypeFromPrompt("帮我生成一个小兔子，需要会跳跃，竖耳朵动作").archetype, "quadruped");
  assert.equal(routeArchetypeFromPrompt("生成一只小狐狸").archetype, "quadruped");
  assert.equal(routeArchetypeFromPrompt("生成一只凤凰").archetype, "avian");
  assert.equal(routeArchetypeFromPrompt("生成一只海豚").archetype, "aquatic");
  assert.equal(routeArchetypeFromPrompt("生成一个穿衣服的拟人小熊手办").archetype, "biped");
  assert.equal(routeArchetypeFromPrompt("制作一盏黄铜复古提灯").archetype, "prop");
  assert.equal(routeArchetypeFromPrompt("生成一台蓝白配色的Q版机甲战士").archetype, "mecha");

  // Verify P0 Role-Based LLM Model Tiering (Orchestrator / Author / Critic)
  const tieredCfg = loadConfig(process.cwd(), { skipDotEnv: true });
  tieredCfg.llm = {
    ...tieredCfg.llm,
    provider: "custom",
    baseUrl: "https://gateway.example.com/v1",
    apiKey: "sk-base",
    model: "base-model",
  };
  tieredCfg.llmRoles = {
    orchestrator: { ...tieredCfg.llm, model: "fast-orchestrator-mini" },
    author: { ...tieredCfg.llm, model: "strong-author-sonnet" },
    critic: { ...tieredCfg.llm, model: "vision-critic-pro" },
  };
  assert.equal(resolveLlmRuntimeForRole(tieredCfg, "orchestrator").summary.modelId, "fast-orchestrator-mini");
  assert.equal(resolveLlmRuntimeForRole(tieredCfg, "author").summary.modelId, "strong-author-sonnet");
  assert.equal(resolveLlmRuntimeForRole(tieredCfg, "critic").summary.modelId, "vision-critic-pro");

  // Verify P0 Best-of-N Snapshot Selector
  const pickedBest = selectBestSnapshot([
    { iteration: 1, watertight: true, rigOk: true, rigScore: 95, visualScore: 84, compositeScore: 96 },
    { iteration: 2, watertight: true, rigOk: false, rigScore: 70, visualScore: 68, compositeScore: 69 },
    { iteration: 3, watertight: false, rigOk: true, rigScore: 100, visualScore: 99, compositeScore: 108 },
  ]);
  assert.equal(pickedBest?.iteration, 1, "Best-of-N must restore highest-scoring watertight snapshot");

  // Verify P1 Pure-Node Binary STL & Apple USDZ Exporters on sample GLB
  const sampleGlbBuf = fs.readFileSync(sampleGlb);
  const stlOut = convertGlbBufferToBinaryStl(sampleGlbBuf, 100);
  assert.ok(stlOut.triangleCount > 100, "Binary STL export must extract triangles");
  assert.equal(stlOut.buffer.length, 84 + stlOut.triangleCount * 50, "Binary STL length must match 84 + 50*N");
  assert.equal(stlOut.buffer.readUInt32LE(80), stlOut.triangleCount);
  const usdzOut = convertGlbBufferToUsdz(sampleGlbBuf);
  assert.ok(usdzOut.meshCount > 0, "USDZ export must include meshes");
  assert.equal(usdzOut.buffer.readUInt32LE(0), 0x04034b50, "USDZ must start with ZIP local file header");
  assert.ok(usdzOut.buffer.includes(Buffer.from("#usda 1.0")), "USDZ archive must contain valid model.usda");

  // Verify P1 Spatial Part Connectivity Analysis (catches floating disconnected parts)
  const connRes = analyzePartConnectivity([
    { name: "base", bbox: { minX: -0.2, minY: -0.2, minZ: 0, maxX: 0.2, maxY: 0.2, maxZ: 0.4 } },
    { name: "torso", bbox: { minX: -0.15, minY: -0.15, minZ: 0.35, maxX: 0.15, maxY: 0.15, maxZ: 0.8 } },
    { name: "detached_hat", bbox: { minX: -0.1, minY: -0.1, minZ: 1.05, maxX: 0.1, maxY: 0.1, maxZ: 1.2 } },
  ]);
  assert.equal(connRes.componentCount, 2);
  assert.equal(connRes.isolatedParts[0]?.name, "detached_hat");
  assert.ok(connRes.isolatedParts[0]?.nearestGapMeters >= 0.24);

  // Verify P0 Deterministic Storyboard Generator adapts to prop & mecha subjects
  const mechaSb = buildDeterministicStoryboard({
    title: "RX-Nuwa 机甲",
    prompt: "蓝白配色可动硬表面机甲",
    archetype: "mecha",
    partCount: 21,
    jointCount: 15,
    rigScore: 100,
  });
  assert.equal(mechaSb.archetype, "mecha");
  assert.equal(mechaSb.acts.length, 3);
  assert.equal(mechaSb.acts[0].title, "RX-Nuwa 机甲");
  assert.equal(mechaSb.acts[0].preset, "cyber-metal");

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

  // Verify P0 Deterministic Rig Auto-Patcher fixes missing @bind & cranial misbind cleanly
  const patchedRes = applyRigAutoPatch(brokenSculta, brokenRigQa);
  assert.equal(patchedRes.patched, true, "applyRigAutoPatch must patch fixable Rig QA hints");
  assert.ok(patchedRes.source.includes("# @bind beret_hat head"), "Patched source must bind beret_hat -> head");
  assert.ok(patchedRes.source.includes("# @bind eye_left_gloss head"), "Patched source must rebind eye_left_gloss -> head");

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

    // 9.6 Verify Cloudflare Workers AI direct adapter (FLUX.1 JSON + FLUX.2 multipart + payload parser)
    const parsedCfOk = parseCloudflareImagePayload({
      success: true,
      result: { image: tinyPngB64 },
      errors: [],
    });
    assert.equal(parsedCfOk.b64Json, tinyPngB64);
    const parsedCfErr = parseCloudflareImagePayload({
      success: false,
      errors: [{ code: 7003, message: "Invalid account" }],
    });
    assert.match(parsedCfErr.errorMessage || "", /7003/);

    let capturedCfUrl = "";
    let capturedCfContentType = "";
    let capturedCfSteps = 0;
    const mockCfServer = http.createServer((cReq, cRes) => {
      capturedCfUrl = cReq.url || "";
      capturedCfContentType = String(cReq.headers["content-type"] || "");
      const chunks = [];
      cReq.on("data", (c) => chunks.push(c));
      cReq.on("end", () => {
        if (capturedCfContentType.includes("application/json")) {
          const bodyObj = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          capturedCfSteps = Number(bodyObj.steps || 0);
        }
        cRes.writeHead(200, { "content-type": "application/json" });
        cRes.end(JSON.stringify({ success: true, result: { image: tinyPngB64 }, errors: [] }));
      });
    });
    await new Promise((resolve) => mockCfServer.listen(0, "127.0.0.1", resolve));
    const mockCfPort = mockCfServer.address().port;
    const prevCfAcct = config.imageLlm.cloudflareAccountId;
    const prevCfTok = config.imageLlm.cloudflareApiToken;
    const prevCfBase = config.imageLlm.cloudflareBaseUrl;
    const prevCfModel = config.imageLlm.cloudflareModel;
    const prevImgProv = config.imageLlm.provider;
    try {
      config.imageLlm.provider = "auto";
      config.imageLlm.cloudflareAccountId = "acct_test_123";
      config.imageLlm.cloudflareApiToken = "cf_token_test";
      config.imageLlm.cloudflareBaseUrl = `http://127.0.0.1:${mockCfPort}/client/v4`;
      config.imageLlm.cloudflareModel = "@cf/black-forest-labs/flux-1-schnell";
      config.imageLlm.cloudflareSteps = 4;

      const cfGenRes = await fetch(`${baseUrl}/api/v1/references/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
        body: JSON.stringify({ query: "一只赛博柴犬", archetype: "quadruped" }),
      });
      assert.equal(cfGenRes.status, 200);
      const cfGenJson = await cfGenRes.json();
      assert.equal(cfGenJson.provider, "cloudflare-ai");
      assert.equal(cfGenJson.backendUsed, "cloudflare-ai");
      assert.equal(cfGenJson.model, "@cf/black-forest-labs/flux-1-schnell");
      assert.equal(capturedCfUrl, "/client/v4/accounts/acct_test_123/ai/run/@cf/black-forest-labs/flux-1-schnell");
      assert.equal(capturedCfSteps, 4);
      assert.equal(cfGenJson.results.length, 1);
      assert.equal(cfGenJson.results[0].author, "flux-1-schnell");

      // Verify FLUX.2 uses multipart/form-data cleanly
      config.imageLlm.cloudflareModel = "@cf/black-forest-labs/flux-2-dev";
      const cfFlux2Res = await fetch(`${baseUrl}/api/v1/references/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
        body: JSON.stringify({ query: "机甲战士", archetype: "mecha" }),
      });
      assert.equal(cfFlux2Res.status, 200);
      const cfFlux2Json = await cfFlux2Res.json();
      assert.equal(cfFlux2Json.backendUsed, "cloudflare-ai");
      assert.match(capturedCfContentType, /multipart\/form-data/i);
      assert.equal(capturedCfUrl, "/client/v4/accounts/acct_test_123/ai/run/@cf/black-forest-labs/flux-2-dev");
    } finally {
      config.imageLlm.provider = prevImgProv;
      config.imageLlm.cloudflareAccountId = prevCfAcct;
      config.imageLlm.cloudflareApiToken = prevCfTok;
      config.imageLlm.cloudflareBaseUrl = prevCfBase;
      config.imageLlm.cloudflareModel = prevCfModel;
      await new Promise((resolve) => mockCfServer.close(resolve));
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

    // 15.1 Verify 4-View Reference Consistency Rubric & Hard Consistency Gate
    const refPass = parseVisualCritiqueJson(
      '{"silhouette":86,"proportion":84,"partSeparation":88,"grounding":95,"palette":85,"referenceConsistency":88,"frontMatch":"high","sideMatch":"high","backMatch":"medium","matchedFeatures":["Pointed fox ears","Warm orange scarf"],"mismatchedFeatures":[],"pass":true,"summary":"Matches original 4-view turnaround closely.","issues":[]}',
      cleanDet,
      75,
      "gpt-6-luna",
      510,
      { hasReference: true },
    );
    assert.equal(refPass.pass, true, "High referenceConsistency (88) must pass");
    assert.equal(refPass.scores.referenceConsistency, 88);
    assert.equal(refPass.referenceComparison?.frontMatch, "high");
    assert.equal(refPass.referenceComparison?.backMatch, "medium");
    assert.equal(refPass.referenceComparison?.matchedFeatures.length, 2);

    const refMismatchFail = parseVisualCritiqueJson(
      '{"silhouette":88,"proportion":86,"partSeparation":90,"grounding":95,"palette":88,"referenceConsistency":48,"frontMatch":"low","sideMatch":"medium","backMatch":"low","matchedFeatures":["Round eyes"],"mismatchedFeatures":["Missing backpack seen in back view","Wrong torso color"],"pass":true,"summary":"Good standalone shape but disagrees with reference.","issues":[]}',
      cleanDet,
      75,
      "gpt-6-luna",
      490,
      { hasReference: true },
    );
    assert.equal(
      refMismatchFail.pass,
      false,
      "Low referenceConsistency (48) must force pass=false even when VLM claims pass=true",
    );
    assert.ok(
      refMismatchFail.issues.some((x) => x.includes("[4-View Consistency]") && x.includes("backpack")),
      "Mismatched features must be merged into actionable issues",
    );

    // 15.1b Verify P0/P1 hard invariants: missing score / unparseable JSON / missing back view / referenceKind
    const refMissingScore = parseVisualCritiqueJson(
      '{"silhouette":90,"proportion":88,"partSeparation":92,"grounding":95,"palette":88,"pass":true,"summary":"Looks nice","issues":[]}',
      cleanDet,
      75,
      "gpt-6-luna",
      300,
      { hasReference: true, referenceKind: "turnaround-4view", hasBackView: true },
    );
    assert.equal(refMissingScore.pass, false, "Missing referenceConsistency must NEVER pass");
    assert.equal(refMissingScore.verificationStatus, "unverified");
    assert.equal(
      refMissingScore.scores.referenceConsistency,
      undefined,
      "Must NEVER fabricate referenceConsistency from standalone scores",
    );

    const refUnparseable = parseVisualCritiqueJson(
      "not valid json at all",
      cleanDet,
      75,
      "gpt-6-luna",
      200,
      { hasReference: true },
    );
    assert.equal(refUnparseable.pass, false, "Unparseable VLM response with reference must NEVER pass");
    assert.equal(refUnparseable.verificationStatus, "unverified");

    const refNoBack = parseVisualCritiqueJson(
      '{"silhouette":85,"proportion":84,"partSeparation":88,"grounding":95,"palette":85,"referenceConsistency":84,"frontMatch":"high","sideMatch":"high","backMatch":"high","matchedFeatures":["Ears"],"mismatchedFeatures":[],"pass":true,"summary":"Matches front/side.","issues":[]}',
      cleanDet,
      75,
      "gpt-6-luna",
      300,
      { hasReference: true, hasBackView: false },
    );
    assert.equal(refNoBack.referenceComparison?.backMatch, "na", "Without back render, backMatch must be forced to na");

    assert.equal(resolveReferenceViewKind({ provider: "image-llm", title: "fox" }), "turnaround-4view");
    assert.equal(resolveReferenceViewKind({ provider: "sketchfab", title: "Low Poly Fox" }), "single-view");
    assert.equal(resolveReferenceViewKind({ provider: "custom-url", title: "photo.jpg" }), "single-view");

    // 15.2 Verify Back-View Artifact + On-Demand Reference Consistency Endpoint + Cooldown + Mock VLM 3-Image Path
    const backArtRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/artifacts/preview_back.png`, {
      headers: { "X-API-Key": "sk_test_tenant_a" },
    });
    assert.equal(backArtRes.status, 200, "Compiled job must expose preview_back.png artifact");
    assert.equal(backArtRes.headers.get("content-type"), "image/png");
    assert.ok((await backArtRes.arrayBuffer()).byteLength > 100);

    const verifyUnauth = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/verify-reference`, {
      method: "POST",
    });
    assert.equal(verifyUnauth.status, 401, "Missing API key must return 401 for verify-reference");

    const verifyCrossTenant = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/verify-reference`, {
      method: "POST",
      headers: { "X-API-Key": "sk_test_tenant_b" },
    });
    assert.equal(verifyCrossTenant.status, 404, "Cross-tenant verify-reference must return 404");

    // Stage a mock ref_thumb.png inside the completed job dir so referenceThumbUrl is surfaced too
    const jobDiskDir = path.join(tmpDataDir, "tenants", "tenant_a", "jobs", jobId);
    fs.writeFileSync(path.join(jobDiskDir, "ref_thumb.png"), Buffer.from(tinyPngB64, "base64"));

    // Without VLM configured, reference check MUST return verificationStatus="unverified" & pass=false (P0 fix!)
    const verifyUnvRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/verify-reference`, {
      method: "POST",
      headers: { "X-API-Key": "sk_test_tenant_a" },
    });
    assert.equal(verifyUnvRes.status, 200, "verify-reference must return 200 for owner tenant");
    const verifyUnvJson = await verifyUnvRes.json();
    assert.equal(verifyUnvJson.ok, true);
    assert.equal(
      verifyUnvJson.critique?.verificationStatus,
      "unverified",
      "Fallback without VLM must mark reference check as unverified",
    );
    assert.equal(
      verifyUnvJson.critique?.pass,
      false,
      "Fallback without VLM must NEVER false-pass a reference consistency check",
    );
    assert.equal(verifyUnvJson.referenceThumbUrl, `/api/v1/jobs/${jobId}/artifacts/ref_thumb.png`);
    assert.equal(verifyUnvJson.previewUrl, `/api/v1/jobs/${jobId}/artifacts/preview.png`);
    assert.equal(verifyUnvJson.previewBackUrl, `/api/v1/jobs/${jobId}/artifacts/preview_back.png`);
    assert.ok(
      verifyUnvJson.job?.telemetry?.visualCritique,
      "verify-reference must persist visualCritique onto job.telemetry",
    );

    // Immediate repeat call must be throttled by cooldown (429 + Retry-After)
    const verifyCooldownRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/verify-reference`, {
      method: "POST",
      headers: { "X-API-Key": "sk_test_tenant_a" },
    });
    assert.equal(verifyCooldownRes.status, 429, "Immediate repeat verify-reference must return 429 cooldown");
    assert.ok(Number(verifyCooldownRes.headers.get("retry-after")) >= 1);

    // 15.3 Verify REAL VLM 3-Image Path (Reference + Quad Preview + Back View) + Auto-Refine Below Threshold
    let capturedVisionImages = 0;
    let capturedPromptText = "";
    let mockVlmConsistencyScore = 84;
    const mockVlmServer = http.createServer((vReq, vRes) => {
      if (vReq.method === "POST" && (vReq.url || "").includes("/chat/completions")) {
        let raw = "";
        vReq.on("data", (c) => {
          raw += c;
        });
        vReq.on("end", () => {
          try {
            const payload = JSON.parse(raw || "{}");
            const msgs = Array.isArray(payload.messages) ? payload.messages : [];
            capturedVisionImages = 0;
            capturedPromptText = "";
            for (const m of msgs) {
              if (typeof m.content === "string") {
                capturedPromptText += `\n${m.content}`;
              } else if (Array.isArray(m.content)) {
                capturedVisionImages += m.content.filter((p) => p?.type === "image_url").length;
                for (const p of m.content) {
                  if (p?.type === "text" && typeof p.text === "string") {
                    capturedPromptText += `\n${p.text}`;
                  }
                }
              }
            }
          } catch {
            // ignore
          }
          const isLow = mockVlmConsistencyScore < 50;
          const jsonAnswer = JSON.stringify({
            silhouette: isLow ? 46 : 88,
            proportion: isLow ? 44 : 86,
            partSeparation: isLow ? 55 : 90,
            grounding: 95,
            palette: isLow ? 52 : 87,
            referenceConsistency: mockVlmConsistencyScore,
            frontMatch: isLow ? "low" : "high",
            sideMatch: isLow ? "low" : "high",
            backMatch: isLow ? "low" : "high",
            matchedFeatures: isLow ? ["主色调一致"] : ["圆润头部比例一致", "背面细节与参考图对齐"],
            mismatchedFeatures: isLow ? ["翅膀被躯干吞没", "头冠过细"] : [],
            pass: !isLow,
            summary: isLow
              ? "3D 模型与原四视图差异较大，需重构翅膀与头冠。"
              : "3D 四视图与背面图均与参考图高度一致。",
            issues: isLow ? ["重写翅膀与头冠以匹配参考四视图"] : [],
          });
          vRes.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          const chunk1 = {
            id: "chatcmpl-mock-vlm",
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: "mock-vlm-critic",
            choices: [{ index: 0, delta: { role: "assistant", content: jsonAnswer }, finish_reason: null }],
          };
          const chunk2 = {
            id: "chatcmpl-mock-vlm",
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: "mock-vlm-critic",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 1200, completion_tokens: 90, total_tokens: 1290 },
          };
          vRes.write(`data: ${JSON.stringify(chunk1)}\n\n`);
          vRes.write(`data: ${JSON.stringify(chunk2)}\n\n`);
          vRes.write("data: [DONE]\n\n");
          vRes.end();
        });
        return;
      }
      vRes.writeHead(404);
      vRes.end();
    });
    await new Promise((resolve) => mockVlmServer.listen(0, "127.0.0.1", resolve));
    const mockVlmPort = mockVlmServer.address().port;
    const prevCriticCfg = { ...config.llmRoles.critic };
    const prevCooldownMs = config.verifyReferenceCooldownMs;
    try {
      config.verifyReferenceCooldownMs = 0;
      config.llmRoles.critic.provider = "custom";
      config.llmRoles.critic.apiProtocol = "openai-completions";
      config.llmRoles.critic.baseUrl = `http://127.0.0.1:${mockVlmPort}/v1`;
      config.llmRoles.critic.apiKey = "sk-mock-vlm-key";
      config.llmRoles.critic.model = "mock-vlm-critic";

      const vlmVerifyRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/verify-reference`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
        body: JSON.stringify({ referenceConsistencyThreshold: 50 }),
      });
      assert.equal(vlmVerifyRes.status, 200);
      const vlmVerifyJson = await vlmVerifyRes.json();
      assert.equal(vlmVerifyJson.critique?.mode, "vlm");
      assert.equal(vlmVerifyJson.critique?.verificationStatus, "verified");
      assert.equal(vlmVerifyJson.critique?.hasBackView, true);
      assert.equal(vlmVerifyJson.critique?.pass, true);
      assert.equal(vlmVerifyJson.critique?.scores?.referenceConsistency, 84);
      assert.equal(vlmVerifyJson.autoRefineJob, null, "Score 84 >= 50 must NOT trigger auto-refine");
      assert.equal(
        capturedVisionImages,
        3,
        "VLM critic must receive 3 images: reference + 3D quad preview + 3D orthographic back view",
      );

      // Invalid threshold must return 400
      const badThrRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/verify-reference`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
        body: JSON.stringify({ referenceConsistencyThreshold: 120 }),
      });
      assert.equal(badThrRes.status, 400, "Out-of-range threshold (>95) must return 400");

      // When VLM consistency drops below configured threshold (38 < 50), backend MUST auto-fork a refinement job!
      mockVlmConsistencyScore = 38;
      const prevPiEnabled = config.enablePiAgent;
      config.enablePiAgent = false; // Keep forked edit job deterministic without calling live Pi LLM
      try {
        const lowVerifyRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/verify-reference`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
          body: JSON.stringify({ referenceConsistencyThreshold: 50, autoRefineIfBelow: true }),
        });
        assert.equal(lowVerifyRes.status, 200);
        const lowVerifyJson = await lowVerifyRes.json();
        assert.equal(lowVerifyJson.critique?.pass, false);
        assert.equal(lowVerifyJson.critique?.scores?.referenceConsistency, 38);
        assert.ok(
          lowVerifyJson.autoRefineJob?.id?.startsWith("job_"),
          "Consistency 38 < threshold 50 must automatically fork an edit refinement job",
        );
        assert.equal(lowVerifyJson.autoRefineJob.parentJobId, jobId);
        assert.equal(lowVerifyJson.autoRefineJob.autoTriggeredByConsistency, true);
        assert.equal(lowVerifyJson.autoRefineJob.autoConsistencyRetryCount, 1);
        assert.equal(lowVerifyJson.autoRefineJob.referenceConsistencyThreshold, 50);
        assert.equal(lowVerifyJson.job.autoFollowUpJobId, lowVerifyJson.autoRefineJob.id);

        // Repeat low verify on the same job must NOT fork a duplicate follow-up
        const dupVerifyRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/verify-reference`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
          body: JSON.stringify({ referenceConsistencyThreshold: 50, autoRefineIfBelow: true }),
        });
        assert.equal(dupVerifyRes.status, 200);
        const dupVerifyJson = await dupVerifyRes.json();
        assert.equal(dupVerifyJson.autoRefineJob, null, "Must not fork a duplicate auto-refine job for the same parent");

        // Verify 4-Image Before/After VLM Critique + Cross-Version Regression Guard + Best-of-N Auto-Refine Fork Base!
        const regChildId = lowVerifyJson.autoRefineJob.id;
        await waitForJobDone(baseUrl, regChildId, "sk_test_tenant_a");
        const v1Dir = path.join(tmpDataDir, "tenants", "tenant_a", "jobs", jobId);
        const v2Dir = path.join(tmpDataDir, "tenants", "tenant_a", "jobs", regChildId);
        fs.copyFileSync(path.join(v1Dir, "model.glb"), path.join(v2Dir, "model.glb"));
        fs.copyFileSync(path.join(v1Dir, "preview.png"), path.join(v2Dir, "preview.png"));
        fs.copyFileSync(path.join(v1Dir, "preview_back.png"), path.join(v2Dir, "preview_back.png"));
        fs.copyFileSync(path.join(v1Dir, "rig.json"), path.join(v2Dir, "rig.json"));
        const v2JobJsonPath = path.join(v2Dir, "job.json");
        const v2Record = JSON.parse(fs.readFileSync(v2JobJsonPath, "utf8"));
        v2Record.status = "succeeded";
        v2Record.error = undefined;
        v2Record.telemetry = {
          watertight: true,
          checkedParts: 10,
          jointCount: 15,
          rigQa: { ok: true, score: 100, unboundCount: 0 },
        };
        const dbProbe = new SqliteJobStore(tmpDataDir);
        try {
          dbProbe.saveJob(v2Record);
        } finally {
          dbProbe.close();
        }
        fs.writeFileSync(v2JobJsonPath, JSON.stringify(v2Record, null, 2), "utf8");

        mockVlmConsistencyScore = 26;
        const v2VerifyRes = await fetch(`${baseUrl}/api/v1/jobs/${regChildId}/verify-reference`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
          body: JSON.stringify({ referenceConsistencyThreshold: 50, autoRefineIfBelow: true }),
        });
        assert.equal(v2VerifyRes.status, 200);
        const v2VerifyJson = await v2VerifyRes.json();
        assert.equal(
          capturedVisionImages,
          4,
          "Edit job VLM verification must receive 4 images: reference + parent BEFORE + current AFTER + back view",
        );
        assert.ok(
          capturedPromptText.includes("主色调一致"),
          "Edit job VLM prompt must include parent's matchedFeatures as preserved features",
        );
        assert.ok(
          capturedPromptText.includes("BEFORE/AFTER EDIT REGRESSION AUDIT"),
          "Edit job VLM system prompt must activate BEFORE/AFTER regression audit",
        );
        assert.ok(
          capturedPromptText.includes("USER EDIT OVERRIDES REFERENCE"),
          "Edit job VLM system prompt must assert that user edit overrides conflicting reference details",
        );
        const vcmp = v2VerifyJson.job?.telemetry?.versionComparison;
        assert.equal(vcmp?.regressed, true, "v2 score 26 < v1 score 38 must flag versionComparison.regressed=true");
        assert.equal(vcmp?.bestLineageJobId, jobId, "bestLineageJobId must point back to higher-scoring v1");
        assert.equal(vcmp?.referenceConsistencyDelta, -12, "referenceConsistencyDelta must equal 26 - 38 = -12");
        assert.ok(
          v2VerifyJson.autoRefineJob?.id?.startsWith("job_"),
          "Regressed v2 below threshold must auto-fork retry #2",
        );
        assert.equal(
          v2VerifyJson.autoRefineJob.parentJobId,
          jobId,
          "Cross-Version Best-of-N auto-refine MUST fork v3 from best ancestor v1 instead of regressed v2!",
        );
        assert.equal(
          v2VerifyJson.autoRefineJob.version,
          (lowVerifyJson.autoRefineJob.version ?? 2) + 1,
          "Forking from v1 after a higher version exists in lineage must monotonically increment version (never collide)",
        );
      } finally {
        config.enablePiAgent = prevPiEnabled;
      }
      assert.equal(
        health.consistencyDefaults?.referenceConsistencyThreshold,
        50,
        "Health endpoint must advertise default referenceConsistencyThreshold=50",
      );
    } finally {
      Object.assign(config.llmRoles.critic, prevCriticCfg);
      config.verifyReferenceCooldownMs = prevCooldownMs;
      await new Promise((resolve) => mockVlmServer.close(resolve));
    }

    // 16. P0-4 Verify Tool-Calling Conversational Orchestrator tools & live `rebind_part` execution
    const toolNames = ORCHESTRATOR_TOOLS.map((t) => t.name);
    for (const expectedTool of [
      "create_model",
      "edit_model",
      "generate_turnaround",
      "rebind_part",
      "set_part_material",
      "cancel_job",
      "rollback_version",
      "edit_storyboard",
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
    assert.ok(chatRebindData.conversationId?.startsWith("conv_"), "Chat turn must return persisted conversationId");

    // 17. P1 Verify Persistent Conversation History & Multi-Tenant Isolation
    const convGetRes = await fetch(`${baseUrl}/api/v1/agent/conversations/${chatRebindData.conversationId}`, {
      headers: { "X-API-Key": "sk_test_tenant_a" },
    });
    assert.equal(convGetRes.status, 200);
    const convGetData = await convGetRes.json();
    assert.equal(convGetData.conversation.messages.length, 2);
    const convCrossTenant = await fetch(`${baseUrl}/api/v1/agent/conversations/${chatRebindData.conversationId}`, {
      headers: { "X-API-Key": "sk_test_tenant_b" },
    });
    assert.equal(convCrossTenant.status, 404, "Cross-tenant conversation access must return 404");

    // 18. P1 Verify Per-Part Material Overrides (API + Orchestrator Tool) & STL/USDZ Lazy Artifact Export
    const matChatRes = await fetch(`${baseUrl}/api/v1/agent/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
      body: JSON.stringify({
        message: "把 beret_hat 材质改为 cyber-metal",
        activeJobId: jobId,
        conversationId: chatRebindData.conversationId,
      }),
    });
    assert.equal(matChatRes.status, 200);
    const matChatData = await matChatRes.json();
    assert.equal(matChatData.action, "tool_executed");
    assert.equal(matChatData.toolResults?.[0]?.tool, "set_part_material");

    const matGetRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/materials`, {
      headers: { "X-API-Key": "sk_test_tenant_a" },
    });
    assert.equal(matGetRes.status, 200);
    const matGetData = await matGetRes.json();
    assert.equal(matGetData.materials.beret_hat?.preset, "cyber-metal");

    for (const [exportFile, minBytes] of [
      ["model.stl", 512],
      ["model.usdz", 512],
      ["materials.json", 20],
    ]) {
      const expRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/artifacts/${exportFile}`, {
        headers: { "X-API-Key": "sk_test_tenant_a" },
      });
      assert.equal(expRes.status, 200, `Export artifact ${exportFile} must return 200`);
      const expBuf = Buffer.from(await expRes.arrayBuffer());
      assert.ok(expBuf.length >= minBytes, `Export artifact ${exportFile} must be >= ${minBytes} bytes`);
    }

    // 19. P0+P1 Verify Dynamic Storyboard GET/POST + Job Lineage Tree + Cancel Endpoint + Queue Isolation Stats
    const sbGetRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/storyboard`, {
      headers: { "X-API-Key": "sk_test_tenant_a" },
    });
    assert.equal(sbGetRes.status, 200);
    const sbGetData = await sbGetRes.json();
    assert.equal(sbGetData.storyboard.acts.length, 3);

    const sbPostRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/storyboard`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
      body: JSON.stringify({ title: "小熊定制展示片" }),
    });
    assert.equal(sbPostRes.status, 200);
    const sbPostData = await sbPostRes.json();
    assert.equal(sbPostData.storyboard.title, "小熊定制展示片");

    const lineageRes = await fetch(`${baseUrl}/api/v1/jobs/${jobId}/lineage`, {
      headers: { "X-API-Key": "sk_test_tenant_a" },
    });
    assert.equal(lineageRes.status, 200);
    const lineageData = await lineageRes.json();
    assert.equal(lineageData.rootJobId, jobId);
    assert.ok(lineageData.versions.length >= 2, "Lineage must include original v1 and forked v2");

    // Cancel a fresh queued/waiting HITL job cleanly
    const cancelTargetRes = await fetch(`${baseUrl}/api/v1/jobs/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
      body: JSON.stringify({
        name: "cancel-test-job",
        prompt: "制作一盏黄铜提灯",
        interactive: true,
      }),
    });
    assert.equal(cancelTargetRes.status, 202);
    const cancelTargetJobId = (await cancelTargetRes.json()).job.id;
    const cancelApiRes = await fetch(`${baseUrl}/api/v1/jobs/${cancelTargetJobId}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
      body: JSON.stringify({}),
    });
    assert.equal(cancelApiRes.status, 200);
    const cancelApiData = await cancelApiRes.json();
    assert.equal(cancelApiData.ok, true);
    assert.equal(cancelApiData.job.status, "cancelled");

    // Verify buried-wing BBox diagnostic + excessive repetitive inst() washboard anti-pattern detection
    const buriedDiag = analyzeGeometryQuality(
      `torso_body = sphere(0.17) | mat("a", color=(1,0.5,0))
left_wing_primary = sphere(0.05) | mat("b", color=(1,0.3,0))
breast_scales = inst(_s, at=[${Array.from({ length: 20 }, (_, i) => `(0,-0.2,${(0.4 + i * 0.01).toFixed(2)})`).join(",")}], name="breast_scales")`,
      `- torso_body: V=100 F=100 WT=ok NM=0 B=0 bbox=[-0.17,-0.17,0.30]..[0.17,0.17,0.90]
- left_wing_primary: V=80 F=80 WT=ok NM=0 B=0 bbox=[-0.15,-0.05,0.45]..[-0.10,0.10,0.80]`,
      3,
      8,
      3,
    );
    assert.ok(
      buriedDiag.severeWarnings.some((w) => w.includes("swallowed inside the torso")),
      "Buried wing inside torso X half-width must emit a severeWarning",
    );
    assert.ok(
      buriedDiag.severeWarnings.some((w) => w.includes("repetitive micro-texture grid")),
      "20-instance inst() washboard grid must emit a severeWarning",
    );
    assert.ok(
      (buriedDiag.partBoundsSummary?.length ?? 0) >= 2,
      "partBoundsSummary must expose parsed part BBoxes for VLM critic & refine",
    );

    // Verify Pre-Edit Geometry Anchor Extraction & Cross-Version Regression Evaluator
    const anchors = extractParentGeometryAnchors({
      scultaSource: `# @archetype avian
# @joint hips 0.00 0.00 0.34
# @joint head 0.00 -0.14 0.86
# @bind body hips
# @bind head_main head
body = sphere(0.15)
head_main = sphere(0.08)`,
      partBoundsSummary: [
        "body: X[-0.15..0.15] Y[-0.15..0.15] Z[0.19..0.49]",
        "head_main: X[-0.08..0.08] Y[-0.22..-0.06] Z[0.78..0.94]",
      ],
      sceneBounds: { minX: -0.15, maxX: 0.15, minY: -0.22, maxY: 0.15, minZ: 0.0, maxZ: 0.94 },
    });
    assert.ok(anchors.overallBoundsLine?.includes("H=0.940m"), "Parent geometry anchor must include exact height");
    assert.equal(anchors.partBoundsSummary.length, 2);
    assert.equal(anchors.jointAnchors.length, 2);
    assert.equal(anchors.boundPartsCount, 2);

    const mockV1 = {
      id: "job_v1",
      version: 1,
      status: "succeeded",
      telemetry: {
        watertight: true,
        checkedParts: 10,
        jointCount: 12,
        rigQa: { ok: true, score: 96, unboundCount: 0 },
        visualCritique: {
          mode: "vlm",
          verificationStatus: "verified",
          pass: false,
          threshold: 75,
          scores: { silhouette: 60, proportion: 60, partSeparation: 70, grounding: 95, palette: 70, referenceConsistency: 58, overall: 66 },
          summary: "v1",
          issues: [],
          elapsedMs: 1000,
        },
      },
    };
    const mockV2Improved = {
      ...mockV1,
      id: "job_v2_good",
      version: 2,
      parentJobId: "job_v1",
      telemetry: {
        ...mockV1.telemetry,
        visualCritique: {
          ...mockV1.telemetry.visualCritique,
          scores: { ...mockV1.telemetry.visualCritique.scores, referenceConsistency: 76, overall: 78 },
        },
      },
    };
    const improvedCmp = evaluateVersionComparison(mockV2Improved, mockV1, [mockV1, mockV2Improved]);
    assert.equal(improvedCmp?.regressed, false, "Improved v2 must NOT trigger regression warning");
    assert.equal(improvedCmp?.bestLineageJobId, "job_v2_good");

    const mockV2Regressed = {
      ...mockV1,
      id: "job_v2_bad",
      version: 2,
      parentJobId: "job_v1",
      telemetry: {
        ...mockV1.telemetry,
        visualCritique: {
          ...mockV1.telemetry.visualCritique,
          scores: { ...mockV1.telemetry.visualCritique.scores, referenceConsistency: 41, overall: 52 },
        },
      },
    };
    const regressedCmp = evaluateVersionComparison(mockV2Regressed, mockV1, [mockV1, mockV2Regressed]);
    assert.equal(regressedCmp?.regressed, true, "Regressed v2 (58->41) must trigger regression warning");
    assert.equal(regressedCmp?.bestLineageJobId, "job_v1");
    assert.equal(regressedCmp?.referenceConsistencyDelta, -17);

    // Unverified deterministic fallback (overall=87) MUST NOT outrank verified VLM score (overall=66, rc=58)!
    const mockV2Unverified = {
      ...mockV1,
      id: "job_v2_unverified",
      version: 2,
      parentJobId: "job_v1",
      referenceAsset: { id: "imgllm:demo", provider: "image-llm", title: "4-view" },
      telemetry: {
        ...mockV1.telemetry,
        visualCritique: {
          mode: "deterministic_fallback",
          verificationStatus: "unverified",
          pass: false,
          threshold: 75,
          scores: { silhouette: 82, proportion: 82, partSeparation: 92, grounding: 95, palette: 92, overall: 87 },
          summary: "unverified fallback",
          issues: ["VLM 评审输出无法解析"],
          elapsedMs: 1000,
        },
      },
    };
    const unvCmp = evaluateVersionComparison(mockV2Unverified, mockV1, [mockV1, mockV2Unverified]);
    assert.equal(
      unvCmp?.bestLineageJobId,
      "job_v1",
      "Unverified deterministic fallback (87) must NEVER outrank verified VLM job (66/58)",
    );
    assert.equal(unvCmp?.currentOverall, undefined, "Unverified fallback must not populate verified currentOverall");

    // 12-item organic breast_scales inst() grid and 12 named chest_scale_N parts must both emit severeWarnings
    const organicGrid12 = analyzeGeometryQuality(
      `torso_body = sphere(0.17) | mat("a", color=(1,0.5,0))
breast_scales = inst(_s, at=[${Array.from({ length: 12 }, (_, i) => `(0,-0.2,${(0.4 + i * 0.01).toFixed(2)})`).join(",")}], name="breast_scales")`,
      `- torso_body: V=100 F=100 WT=ok NM=0 B=0 bbox=[-0.17,-0.17,0.30]..[0.17,0.17,0.90]`,
      2,
      6,
      2,
    );
    assert.ok(
      organicGrid12.severeWarnings.some((w) => w.includes("repetitive micro-texture grid")),
      "12-instance organic breast_scales inst() grid must emit severeWarning",
    );
    const namedScales12 = analyzeGeometryQuality(
      `torso_body = sphere(0.17) | mat("a", color=(1,0.5,0))`,
      [
        `- torso_body: V=100 F=100 WT=ok NM=0 B=0 bbox=[-0.17,-0.17,0.30]..[0.17,0.17,0.90]`,
        ...Array.from({ length: 12 }, (_, i) => `- chest_scale_${i}: V=20 F=20 WT=ok NM=0 B=0 bbox=[-0.02,-0.20,0.50]..[0.02,-0.18,0.52]`),
      ].join("\n"),
      13,
      6,
      13,
    );
    assert.ok(
      namedScales12.severeWarnings.some((w) => w.includes("repetitive micro-scale parts")),
      "12 separately named chest_scale_* parts must emit severeWarning",
    );

    // Verify spread-wings avian prompt preserves user pose instead of forcing "neatly folded"
    const spreadPrompt = buildTurnaroundImagePrompt("一只展翅停栖在黑曜石底座上的火焰金色凤凰雕塑", {
      archetype: "avian",
    });
    assert.match(spreadPrompt.prompt, /outstretched spread wings/i, "Spread-wings avian prompt must NOT force folded wings");
    assert.match(spreadPrompt.prompt, /NO tiny engraved feather noise/i, "Turnaround prompt must guide Sculta-friendly smooth blocks");

    // Verify Sculta 0.5.1 sculpting & relief operators (`smooth_add`, `smooth_cut`, `map_surface`, `ellipsoid`, `capsule`, `hull`, `fillet2d` per-corner, `extrude2d` plane="xz", `deform("noise")`, `sweep` scales+round_tip) compile strictly watertight via SaaS API
    const sculpt051Source = `# @archetype prop
# @joint hips 0.00 0.00 0.28
# @bind main_sculpt hips
# @bind rock_base hips
# @bind side_fin hips
# @bind horn hips
# @bind crest_hull hips
units("m")
_body = revolve([(0, 0.0), (0.18, 0.05), (0.16, 0.35), (0.12, 0.52), (0, 0.56)], segs=32)
_socket = ellipsoid(0.04, 0.03, 0.035) | move(0.06, -0.14, 0.40)
_brow = capsule(0.015, 0.08) | rot(0, 90, 0) | move(0, -0.15, 0.46)
_carved = _body | smooth_cut(_socket, r=0.015, voxel_size=0.012) | smooth_add(_brow, r=0.012, voxel_size=0.012)
_relief = fillet2d([(-0.04,-0.04,0.01), (0.04,-0.04,0.01), (0.04,0.04,0.01), (-0.04,0.04,0.01)]) | extrude2d(0, 0.012) | move(0, 0, 0.22) | map_surface(_carved, mode="project", dir="front", offset=-0.005)
main_sculpt = _carved | smooth_add(_relief, r=0.005, voxel_size=0.012) | align_z0(0.0) | smooth(45) | vcolor(low=(0.75,0.68,0.6), high=(0.94,0.89,0.82), axis="z", ao=0.28) | mat("clay", color=(1,1,1), roughness=0.75)
rock_base = icosphere(0.18, subdiv=3) | scale(1.2, 1.2, 0.28) | deform("noise", amount=0.008, scale=8.0, octaves=3, seed=5) | align_z0(0.0) | flat() | mat("rock", color=(0.45,0.44,0.48), roughness=0.85)
side_fin = fillet2d([(0,0,0.01), (0.14,0.02,0.02), (0.10,0.16,0.02), (0,0.12,0.01)]) | extrude2d(-0.012, 0.012, plane="xz") | move(0.14, 0, 0.18) | mat("fin", color=(0.88,0.48,0.32), roughness=0.45)
horn = sweep([(-0.02,0),(0,0.014),(0.02,0),(0,-0.014)], nurbs([(0,0,0.52),(0.08,0,0.64),(0.14,0.04,0.72)], segs=20), scales=[1.0, 0.65, 0.15], twist=20, cap="round_tip") | smooth(45) | mat("horn", color=(0.95,0.82,0.45), roughness=0.35)
crest_hull = hull([sphere(0.03, at=(0, 0, 0.56)), sphere(0.02, at=(0, 0.08, 0.64)), sphere(0.015, at=(0, -0.05, 0.62))]) | smooth(45) | mat("crest", color=(0.92,0.35,0.22), roughness=0.4)
`;
    const sculptRes = await fetch(`${baseUrl}/api/v1/jobs/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
      body: JSON.stringify({ name: "sculpt-051-showcase", scultaSource: sculpt051Source }),
    });
    assert.equal(sculptRes.status, 202);
    const sculptJobId = (await sculptRes.json()).job.id;
    const doneSculpt = await waitForJobDone(baseUrl, sculptJobId, "sk_test_tenant_a");
    assert.equal(doneSculpt.status, "succeeded", `Sculta 0.5.1 sculpting showcase failed: ${doneSculpt.error}`);
    assert.equal(doneSculpt.telemetry?.watertight, true);
    assert.equal(doneSculpt.telemetry?.checkedParts, 5);

    // Verify new `prop`, `mecha`, and upgraded `avian` Golden Templates compile watertight & pass Rig Self-QA via SaaS API
    for (const [tplName, tplPath, expectedArch] of [
      ["prop-lantern", "sculta/templates/prop-object.sculta", "prop"],
      ["mecha-unit", "sculta/templates/mecha-robot.sculta", "mecha"],
      ["avian-phoenix", "sculta/templates/avian-creature.sculta", "avian"],
    ]) {
      const tplSource = fs.readFileSync(path.resolve(process.cwd(), tplPath), "utf8");
      const subRes = await fetch(`${baseUrl}/api/v1/jobs/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": "sk_test_tenant_a" },
        body: JSON.stringify({ name: tplName, scultaSource: tplSource }),
      });
      assert.equal(subRes.status, 202);
      const subJobId = (await subRes.json()).job.id;
      const doneTpl = await waitForJobDone(baseUrl, subJobId, "sk_test_tenant_a");
      assert.equal(doneTpl.status, "succeeded", `Template ${tplName} failed: ${doneTpl.error}`);
      assert.equal(doneTpl.telemetry?.watertight, true);
      assert.equal(doneTpl.telemetry?.rigQa?.ok, true, `Template ${tplName} must pass Rig Self-QA`);
      assert.equal(doneTpl.telemetry?.rigQa?.isolatedCount ?? 0, 0, `Template ${tplName} must have 0 floating parts`);
      const rigJ = await (
        await fetch(`${baseUrl}/api/v1/jobs/${subJobId}/artifacts/rig.json`, {
          headers: { "X-API-Key": "sk_test_tenant_a" },
        })
      ).json();
      assert.equal(rigJ.archetype, expectedArch);
    }

    assert.equal(health.queue.queueIsolation, true, "Health must advertise queueIsolation=true");
    assert.ok(health.llmRoles?.orchestrator && health.llmRoles?.author && health.llmRoles?.critic);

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
            "model_tiering_roles_ok",
            "best_of_n_snapshot_selector_ok",
            "rig_auto_patcher_and_connectivity_ok",
            "prop_and_mecha_archetypes_watertight_ok",
            "dynamic_storyboard_and_per_part_materials_ok",
            "stl_and_usdz_binary_exporters_ok",
            "persistent_conversations_lineage_cancel_queue_isolation_ok",
            "cloudflare_workers_ai_image_ok",
            "reference_4view_consistency_rubric_and_verify_endpoint_ok",
            "parent_visual_anchor_geometry_anchors_and_cross_version_regression_guard_ok",
            "sculta_051_sculpting_and_relief_operators_watertight_ok",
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
