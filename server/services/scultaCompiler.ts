/**
 * External Sculta-3D Subprocess Compiler (GPL-3.0 Compliance Boundary)
 *
 * `sculta-3d` is strictly executed as a separate OS CLI process communicating
 * only via source files and static output artifacts (`.glb`, `.png`, `.svg`).
 * Zero `sculta-3d` source or WASM runtime is imported into the SaaS application.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface WatertightPartReport {
  line: string;
  wt: string;
  nonManifold: number;
  boundary: number;
  ok: boolean;
}

export interface ScultaCompileResult {
  ok: boolean;
  exitCode: number;
  elapsedMs: number;
  jointCount: number;
  watertight: {
    checkedParts: number;
    allWatertight: boolean;
    parts: WatertightPartReport[];
  };
  files: {
    sourceSculta: string;
    modelGlb: string;
    previewPng: string;
    blueprintSvg: string;
    rigJson: string;
  };
  stdout: string;
  stderr: string;
}

export interface RigMetadata {
  name: string;
  source: string;
  exportedAt: string;
  watertight: boolean;
  coordinateSystem: {
    sculta: string;
    three: string;
    mapping: string;
  };
  joints: Record<string, { sculta: [number, number, number]; three: [number, number, number] }>;
  partToJoint: Record<string, string>;
}

export function parseRigMetadata(sourceText: string, name: string): RigMetadata {
  const joints: RigMetadata["joints"] = {};
  const partToJoint: Record<string, string> = {};

  for (const rawLine of sourceText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const jointMatch = line.match(
      /^#\s*@joint\s+([a-zA-Z0-9_]+)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/,
    );
    if (jointMatch) {
      const [, jointName, xStr, yStr, zStr] = jointMatch;
      const x = Number(xStr);
      const y = Number(yStr);
      const z = Number(zStr);
      joints[jointName] = {
        sculta: [x, y, z],
        three: [x, z, -y],
      };
      continue;
    }

    const bindMatch = line.match(/^#\s*@bind\s+([^\s]+)\s+([a-zA-Z0-9_]+)/);
    if (bindMatch) {
      const [, partName, jointName] = bindMatch;
      partToJoint[partName] = jointName;
    }
  }

  return {
    name,
    source: "source.sculta",
    exportedAt: new Date().toISOString(),
    watertight: false,
    coordinateSystem: {
      sculta: "Z-up, front=-Y, unit=m, floor=z:0",
      three: "Y-up, front=+Z, unit=m, floor=y:0",
      mapping: "(x, y, z)_sculta -> (x, z, -y)_three",
    },
    joints,
    partToJoint,
  };
}

function parseWatertightOutput(output: string): ScultaCompileResult["watertight"] {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const parts: WatertightPartReport[] = [];
  let hasFailure = false;

  for (const line of lines) {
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

function runCommandAsync(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: `${stderr}\n${err.message}`.trim() });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ code: 124, stdout, stderr: `${stderr}\nSculta compile timed out after ${timeoutMs}ms`.trim() });
      } else {
        resolve({ code: code ?? 1, stdout, stderr });
      }
    });
  });
}

/**
 * Compile a `.sculta` source string inside an isolated job directory.
 * Produces `source.sculta`, `model.glb`, `preview.png`, `blueprint.svg`, and `rig.json`.
 */
export async function compileScultaInJobDir(options: {
  jobDir: string;
  jobName: string;
  scultaSource: string;
  scultaBin: string;
  previewSize?: number;
  timeoutMs?: number;
}): Promise<ScultaCompileResult> {
  const { jobDir, jobName, scultaSource, scultaBin, previewSize = 1024, timeoutMs = 45000 } = options;

  fs.mkdirSync(jobDir, { recursive: true });
  const sourcePath = path.join(jobDir, "source.sculta");
  const glbPath = path.join(jobDir, "model.glb");
  const pngPath = path.join(jobDir, "preview.png");
  const svgPath = path.join(jobDir, "blueprint.svg");
  const rigPath = path.join(jobDir, "rig.json");

  fs.writeFileSync(sourcePath, scultaSource, "utf8");

  const evalArgs = [
    "eval",
    "--scene",
    "--strict",
    "--out",
    glbPath,
    "--render",
    pngPath,
    "--size",
    String(previewSize),
    "--view",
    "quad",
    "--draw",
    svgPath,
    sourcePath,
  ];

  const startedAt = Date.now();
  // Prefer direct `sculta-3d` binary (preinstalled in Docker), fallback to `npx -y sculta-3d`
  let proc = await runCommandAsync(scultaBin, evalArgs, jobDir, timeoutMs);
  if (proc.code === 127) {
    proc = await runCommandAsync("npx", ["-y", "sculta-3d", ...evalArgs], jobDir, timeoutMs);
  }
  const elapsedMs = Date.now() - startedAt;

  const combined = [proc.stdout, proc.stderr].filter(Boolean).join("\n");
  const watertight = parseWatertightOutput(combined);

  const outputsReady =
    fs.existsSync(glbPath) &&
    fs.statSync(glbPath).size > 0 &&
    fs.existsSync(pngPath) &&
    fs.statSync(pngPath).size > 0 &&
    fs.existsSync(svgPath) &&
    fs.statSync(svgPath).size > 0;

  const ok = proc.code === 0 && watertight.allWatertight && outputsReady;

  const rigMeta = parseRigMetadata(scultaSource, jobName);
  rigMeta.watertight = ok;
  fs.writeFileSync(rigPath, `${JSON.stringify(rigMeta, null, 2)}\n`, "utf8");

  return {
    ok,
    exitCode: proc.code,
    elapsedMs,
    jointCount: Object.keys(rigMeta.joints).length,
    watertight,
    files: {
      sourceSculta: sourcePath,
      modelGlb: glbPath,
      previewPng: pngPath,
      blueprintSvg: svgPath,
      rigJson: rigPath,
    },
    stdout: proc.stdout.trim(),
    stderr: proc.stderr.trim(),
  };
}
