#!/usr/bin/env node
/**
 * Sculta 3D Build & Visual Self-QA Runner
 *
 * Strictly invokes `sculta-3d` as an external CLI asset compiler (GPL-3.0 boundary):
 * 1. Extracts `# @joint <name> <x> <y> <z>` contract comments into `public/model-rig.json`
 * 2. Compiles `.sculta` -> `.glb`, 1024px quad PNG preview, and vector SVG blueprint
 * 3. Verifies strict watertightness (`WT=ok`, `NM=0`, `B=0`) and non-empty outputs
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  const opts = {
    input: "sculta/plush-doll.sculta",
    outGlb: "public/model-sculta.glb",
    renderPng: "sculta/preview.png",
    drawSvg: "sculta/blueprint.svg",
    rigJson: "public/model-rig.json",
    size: 1024,
    view: "quad",
    json: false,
  };

  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out" && argv[i + 1]) opts.outGlb = argv[++i];
    else if (arg === "--render" && argv[i + 1]) opts.renderPng = argv[++i];
    else if (arg === "--draw" && argv[i + 1]) opts.drawSvg = argv[++i];
    else if (arg === "--rig" && argv[i + 1]) opts.rigJson = argv[++i];
    else if (arg === "--size" && argv[i + 1]) opts.size = Number(argv[++i]) || 1024;
    else if (arg === "--view" && argv[i + 1]) opts.view = argv[++i];
    else if (arg === "--json") opts.json = true;
    else if (!arg.startsWith("-")) positional.push(arg);
  }
  if (positional[0]) opts.input = positional[0];
  return opts;
}

/**
 * Parse `# @joint <name> <x> <y> <z>` metadata annotations from Sculta source.
 */
function parseRigMetadata(sourceText, sourcePath) {
  const joints = {};
  const meta = {
    name: path.basename(sourcePath, ".sculta"),
    source: sourcePath,
    coordinateSystem: {
      sculta: "Z-up, front=-Y, unit=m, floor=z:0",
      three: "Y-up, front=+Z, unit=m, floor=y:0",
      mapping: "(x, y, z)_sculta -> (x, z, -y)_three",
    },
    joints,
    partToJoint: {},
  };

  for (const rawLine of sourceText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const jointMatch = line.match(
      /^#\s*@joint\s+([a-zA-Z0-9_]+)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/,
    );
    if (jointMatch) {
      const [, name, xStr, yStr, zStr] = jointMatch;
      const x = Number(xStr);
      const y = Number(yStr);
      const z = Number(zStr);
      joints[name] = {
        sculta: [x, y, z],
        three: [x, z, -y],
      };
      continue;
    }

    const bindMatch = line.match(/^#\s*@bind\s+([^\s]+)\s+([a-zA-Z0-9_]+)/);
    if (bindMatch) {
      const [, partName, jointName] = bindMatch;
      meta.partToJoint[partName] = jointName;
    }
  }

  return meta;
}

/**
 * Inspect Sculta CLI output lines for watertightness markers.
 */
function parseWatertightReport(output) {
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const parts = [];
  let hasFailure = false;

  for (const line of lines) {
    // Typical sculta-3d summary lines contain WT=ok / WT=FAIL, NM=0, B=0
    const wtMatch = line.match(/WT=(\w+)/i);
    if (wtMatch) {
      const wt = wtMatch[1];
      const nmMatch = line.match(/NM=(\d+)/i);
      const bMatch = line.match(/\bB=(\d+)/i);
      const ok =
        wt.toLowerCase() === "ok" &&
        (!nmMatch || Number(nmMatch[1]) === 0) &&
        (!bMatch || Number(bMatch[1]) === 0);
      if (!ok) hasFailure = true;
      parts.push({
        line,
        wt,
        nonManifold: nmMatch ? Number(nmMatch[1]) : 0,
        boundary: bMatch ? Number(bMatch[1]) : 0,
        ok,
      });
    }
  }

  return {
    checkedParts: parts.length,
    allWatertight: !hasFailure,
    parts,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cwd = process.cwd();
  const absInput = path.resolve(cwd, opts.input);

  if (!fs.existsSync(absInput)) {
    const err = { ok: false, error: `Input Sculta file not found: ${opts.input}` };
    console.error(opts.json ? JSON.stringify(err, null, 2) : err.error);
    process.exit(1);
  }

  // Ensure output directories exist
  for (const outPath of [opts.outGlb, opts.renderPng, opts.drawSvg, opts.rigJson]) {
    fs.mkdirSync(path.dirname(path.resolve(cwd, outPath)), { recursive: true });
  }

  const sourceText = fs.readFileSync(absInput, "utf8");
  const rigMeta = parseRigMetadata(sourceText, opts.input);

  const cliArgs = [
    "-y",
    "sculta-3d",
    "eval",
    "--scene",
    "--strict",
    "--out",
    opts.outGlb,
    "--render",
    opts.renderPng,
    "--size",
    String(opts.size),
    "--view",
    opts.view,
    "--draw",
    opts.drawSvg,
    opts.input,
  ];

  const startedAt = Date.now();
  const proc = spawnSync("npx", cliArgs, {
    cwd,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  const elapsedMs = Date.now() - startedAt;

  const combinedOutput = [proc.stdout || "", proc.stderr || ""].filter(Boolean).join("\n");
  const watertight = parseWatertightReport(combinedOutput);

  const outputs = {};
  let missingOutput = false;
  for (const [key, relPath] of Object.entries({
    glb: opts.outGlb,
    previewPng: opts.renderPng,
    blueprintSvg: opts.drawSvg,
  })) {
    const abs = path.resolve(cwd, relPath);
    const exists = fs.existsSync(abs);
    const bytes = exists ? fs.statSync(abs).size : 0;
    if (!exists || bytes === 0) missingOutput = true;
    outputs[key] = { path: relPath, exists, bytes };
  }

  rigMeta.exportedAt = new Date().toISOString();
  rigMeta.watertight = proc.status === 0 && watertight.allWatertight;
  rigMeta.outputs = {
    glb: opts.outGlb,
    previewPng: opts.renderPng,
    blueprintSvg: opts.drawSvg,
  };
  fs.writeFileSync(path.resolve(cwd, opts.rigJson), `${JSON.stringify(rigMeta, null, 2)}\n`, "utf8");
  outputs.rigJson = {
    path: opts.rigJson,
    exists: true,
    bytes: fs.statSync(path.resolve(cwd, opts.rigJson)).size,
  };

  const ok = proc.status === 0 && watertight.allWatertight && !missingOutput;
  const result = {
    ok,
    exitCode: proc.status ?? 1,
    elapsedMs,
    input: opts.input,
    jointCount: Object.keys(rigMeta.joints).length,
    watertight,
    outputs,
    stdout: (proc.stdout || "").trim(),
    stderr: (proc.stderr || "").trim(),
    nextAction: ok
      ? `Inspect ${opts.renderPng} with the read tool to visually verify front/right/top/iso views before proceeding.`
      : "Fix geometry or syntax errors reported above and re-run Sculta QA.",
  };

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`[sculta-qa] ${ok ? "PASS" : "FAIL"} (${elapsedMs}ms) — ${opts.input}`);
    if (result.stdout) console.log(result.stdout);
    if (result.stderr) console.error(result.stderr);
    console.log(
      `[sculta-qa] Joints exported: ${result.jointCount} -> ${opts.rigJson}\n` +
        `[sculta-qa] GLB: ${opts.outGlb} (${outputs.glb.bytes} bytes)\n` +
        `[sculta-qa] Quad PNG: ${opts.renderPng} (${outputs.previewPng.bytes} bytes)\n` +
        `[sculta-qa] Blueprint SVG: ${opts.drawSvg} (${outputs.blueprintSvg.bytes} bytes)\n` +
        `[sculta-qa] Next: ${result.nextAction}`,
    );
  }

  process.exit(ok ? 0 : 1);
}

main();
