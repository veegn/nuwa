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
import os from "node:os";
import path from "node:path";
import { createSaasServer } from "../dist-server/index.js";
import { loadConfig } from "../dist-server/config.js";
import { resolveLlmRuntime } from "../dist-server/services/llmConfig.js";
import { routeArchetypeFromPrompt } from "../dist-server/services/archetypeRouter.js";
import {
  buildGoogleTurnaroundQuery,
  classifyAllowedCcLicense,
  classifyReferenceLicense,
  extractSearchQueryEn,
  parseGoogleCseItems,
  parseSerperImagesPayload,
} from "../dist-server/services/referenceSearch.js";
import { inspectGlbBounds, mergeBaseAndAddonsGlb } from "../dist-server/services/glbKitbasher.js";
import { runRigQaValidation } from "../dist-server/services/rigQaValidator.js";
import { parseRigMetadata } from "../dist-server/services/scultaCompiler.js";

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

  // Verify Google Picture 4-View turnaround query builder & payload parsers
  const foxTurnaround = buildGoogleTurnaroundQuery("生成一只可爱的小狐狸");
  assert.equal(foxTurnaround.subjectEn, "fox");
  assert.match(foxTurnaround.searchQuery, /turnaround/i);
  assert.match(foxTurnaround.searchQuery, /front side/i);
  const cseParsed = parseGoogleCseItems({
    items: [
      {
        title: "Fox Character Turnaround Sheet",
        link: "https://example.com/fox-sheet.png",
        displayLink: "example.com",
        image: { thumbnailLink: "https://example.com/fox-thumb.jpg", width: 1200, height: 800 },
      },
    ],
  });
  assert.equal(cseParsed.length, 1);
  assert.equal(cseParsed[0].provider, "google-images");
  assert.equal(cseParsed[0].license, "VISUAL-REF");
  assert.equal(cseParsed[0].supportsKitbash, false);
  const serperParsed = parseSerperImagesPayload({
    images: [
      {
        title: "Bear Orthographic 4 View",
        imageUrl: "https://example.com/bear-4view.png",
        thumbnailUrl: "https://example.com/bear-thumb.jpg",
        source: "artstation.com",
        imageWidth: 1024,
        imageHeight: 768,
      },
    ],
  });
  assert.equal(serperParsed.length, 1);
  assert.equal(serperParsed[0].imageUrl, "https://example.com/bear-4view.png");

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

    // 9.5 Verify Google Picture 4-view reference search (direct URL paste & unconfigured hint)
    const unconfRefSearch = await fetch(
      `${baseUrl}/api/v1/references/search?q=${encodeURIComponent("小狐狸")}`,
      { headers: { "X-API-Key": "sk_test_tenant_a" } },
    );
    assert.equal(unconfRefSearch.status, 200);
    const unconfRefJson = await unconfRefSearch.json();
    assert.equal(unconfRefJson.queryEn, "fox");
    assert.match(unconfRefJson.searchQuery || "", /turnaround/i);
    assert.equal(unconfRefJson.googleConfigured, false);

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
            "google_images_turnaround_search_and_url_paste_ok",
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
