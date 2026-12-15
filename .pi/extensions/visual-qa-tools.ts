import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

interface PreviewServerState {
  proc: ChildProcess;
  port: number;
  cwd: string;
  startedAt: string;
}

let devServer: PreviewServerState | null = null;

async function waitForHttpReady(url: string, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { method: "HEAD" });
      if (res.ok || res.status < 500) return true;
    } catch {
      // Server still booting
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

function stopPreviewServer(): string {
  if (!devServer) {
    return "No preview server is currently running.";
  }
  const { proc, port } = devServer;
  devServer = null;
  try {
    proc.kill("SIGTERM");
  } catch {
    // Already exited
  }
  return `Preview server on http://localhost:${port} stopped.`;
}

function listScultaFiles(cwd: string): string[] {
  const dir = path.resolve(cwd, "sculta");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sculta"))
    .map((f) => `sculta/${f}`);
}

export default function visualQaExtension(pi: ExtensionAPI) {
  // 1. Slash command: /sculta-qa [path/to/model.sculta]
  pi.registerCommand("sculta-qa", {
    description:
      "Compile a .sculta file into GLB, 1024px quad PNG, SVG blueprint, and rig JSON with watertight QA",
    getArgumentCompletions: (prefix) => {
      const files = listScultaFiles(process.cwd());
      const filtered = files.filter((f) => f.startsWith(prefix.trim()));
      return filtered.map((f) => ({ value: f, label: f }));
    },
    handler: async (args, ctx) => {
      const target = args.trim() || "sculta/plush-doll.sculta";
      ctx.ui.notify(`Compiling ${target} with sculta-3d...`, "info");

      const res = await pi.exec("node", ["scripts/sculta-qa.mjs", target], {
        cwd: ctx.cwd,
        timeout: 60000,
      });

      if (res.code !== 0) {
        ctx.ui.notify(
          `Sculta QA failed (${res.code}): ${(res.stderr || res.stdout).slice(0, 300)}`,
          "error",
        );
        return;
      }

      ctx.ui.notify(
        `Sculta build PASS for ${target}. Inspect sculta/preview.png to verify geometry.`,
        "info",
      );
    },
  });

  // 2. Slash command: /preview-server [start|stop|status] [port]
  pi.registerCommand("preview-server", {
    description: "Start, stop, or inspect the managed local Vite Three.js preview server",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const action = parts[0] || "status";
      const port = Number(parts[1]) || 5173;

      if (action === "stop") {
        ctx.ui.notify(stopPreviewServer(), "info");
        ctx.ui.setStatus("preview-server", undefined);
        return;
      }

      if (action === "status") {
        const msg = devServer
          ? `Running at http://localhost:${devServer.port} (since ${devServer.startedAt})`
          : "Preview server is stopped.";
        ctx.ui.notify(msg, "info");
        return;
      }

      if (action === "start") {
        if (devServer) {
          ctx.ui.notify(`Preview server already running on http://localhost:${devServer.port}`, "info");
          return;
        }
        const proc = spawn("npx", ["vite", "--port", String(port), "--strictPort"], {
          cwd: ctx.cwd,
          stdio: "ignore",
          detached: false,
        });
        devServer = { proc, port, cwd: ctx.cwd, startedAt: new Date().toISOString() };
        proc.on("exit", () => {
          if (devServer?.proc === proc) devServer = null;
        });
        const ready = await waitForHttpReady(`http://localhost:${port}`);
        ctx.ui.setStatus("preview-server", ready ? `Vite :${port}` : `Vite :${port} (starting)`);
        ctx.ui.notify(
          ready
            ? `Preview server ready at http://localhost:${port}`
            : `Preview server spawned on :${port} (still warming up)`,
          ready ? "info" : "warning",
        );
        return;
      }

      ctx.ui.notify("Usage: /preview-server [start|stop|status] [port]", "warning");
    },
  });

  // 3. LLM Tool: sculta_build_and_qa
  pi.registerTool({
    name: "sculta_build_and_qa",
    label: "Sculta 3D Build & QA",
    description:
      "Compile a .sculta model via external sculta-3d CLI into GLB, 1024px quad preview PNG, SVG blueprint, and rig JSON; verifies strict watertightness (WT=ok NM=0 B=0).",
    promptSnippet:
      "Compile .sculta scripts into GLB + 1024px quad PNG + SVG blueprint + rig JSON with strict watertight validation.",
    promptGuidelines: [
      "After calling sculta_build_and_qa, always read the generated preview PNG (default sculta/preview.png) to visually inspect front/right/top/iso views.",
    ],
    parameters: Type.Object({
      file: Type.Optional(
        Type.String({
          description: "Path to the .sculta source file (default: sculta/plush-doll.sculta)",
        }),
      ),
      outGlb: Type.Optional(
        Type.String({ description: "Output GLB path (default: public/model-sculta.glb)" }),
      ),
      renderPng: Type.Optional(
        Type.String({ description: "Output quad preview PNG path (default: sculta/preview.png)" }),
      ),
      drawSvg: Type.Optional(
        Type.String({ description: "Output SVG blueprint path (default: sculta/blueprint.svg)" }),
      ),
      size: Type.Optional(
        Type.Number({ description: "Quad preview image size in pixels (default: 1024)" }),
      ),
    }),
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
      const args = ["scripts/sculta-qa.mjs", "--json"];
      if (params.outGlb) args.push("--out", params.outGlb);
      if (params.renderPng) args.push("--render", params.renderPng);
      if (params.drawSvg) args.push("--draw", params.drawSvg);
      if (params.size) args.push("--size", String(params.size));
      args.push(params.file || "sculta/plush-doll.sculta");

      const res = await pi.exec("node", args, {
        cwd: ctx.cwd,
        signal,
        timeout: 60000,
      });

      const text = (res.stdout || res.stderr || "").trim();
      return {
        content: [{ type: "text", text }],
        details: { exitCode: res.code, file: params.file || "sculta/plush-doll.sculta" },
      };
    },
  });

  // 4. LLM Tool: manage_preview_server
  pi.registerTool({
    name: "manage_preview_server",
    label: "Manage Preview Server",
    description:
      "Start, stop, or check status of the local Vite WebGL preview server cleanly in background without blocking bash or leaking zombie processes.",
    promptSnippet:
      "Start/stop/check the local Vite Three.js preview server in the background before browser visual QA.",
    promptGuidelines: [
      "Never run `npm run dev` or `vite` directly via bash; always use manage_preview_server.",
      "Stop the preview server once browser visual QA is finished.",
    ],
    parameters: Type.Object({
      action: Type.Union([Type.Literal("start"), Type.Literal("stop"), Type.Literal("status")], {
        description: "Server lifecycle action",
      }),
      cwd: Type.Optional(
        Type.String({ description: "Working directory relative to workspace (default: .)" }),
      ),
      port: Type.Optional(Type.Number({ description: "Local port (default: 5173)" })),
    }),
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const action = params.action;
      const port = params.port ?? 5173;
      const targetCwd = params.cwd ? path.resolve(ctx.cwd, params.cwd) : ctx.cwd;

      if (action === "status") {
        const text = devServer
          ? `Preview server running at http://localhost:${devServer.port} (cwd: ${devServer.cwd}, started: ${devServer.startedAt})`
          : "Preview server is stopped.";
        return {
          content: [{ type: "text", text }],
          details: { running: Boolean(devServer), port: devServer?.port ?? null },
        };
      }

      if (action === "stop") {
        const text = stopPreviewServer();
        ctx.ui.setStatus("preview-server", undefined);
        return {
          content: [{ type: "text", text }],
          details: { running: false },
        };
      }

      if (devServer) {
        return {
          content: [
            {
              type: "text",
              text: `Preview server already running at http://localhost:${devServer.port}`,
            },
          ],
          details: { running: true, port: devServer.port },
        };
      }

      const proc = spawn("npx", ["vite", "--port", String(port), "--strictPort"], {
        cwd: targetCwd,
        stdio: "ignore",
        detached: false,
      });

      devServer = {
        proc,
        port,
        cwd: targetCwd,
        startedAt: new Date().toISOString(),
      };

      proc.on("exit", () => {
        if (devServer?.proc === proc) devServer = null;
      });

      const url = `http://localhost:${port}`;
      const ready = await waitForHttpReady(url, 8000);
      ctx.ui.setStatus("preview-server", ready ? `Vite :${port}` : `Vite :${port} (starting)`);

      return {
        content: [
          {
            type: "text",
            text: ready
              ? `Preview server ready at ${url}`
              : `Preview server started at ${url} (HTTP readiness timed out; verify logs if unreachable)`,
          },
        ],
        details: { running: true, port, ready, url },
      };
    },
  });

  // 5. LLM Tool: verify_video_audio
  pi.registerTool({
    name: "verify_video_audio",
    label: "Verify Video & Audio Media",
    description:
      "Run ffprobe and ffmpeg volumedetect QA on rendered MP4/WAV files to validate resolution, fps, stereo channels, and peak loudness (no clipping).",
    promptSnippet:
      "Verify exported MP4/WAV resolution, fps, stereo audio channels, and loudness peak via ffprobe/ffmpeg.",
    parameters: Type.Object({
      file: Type.String({ description: "Path to MP4 or WAV file (e.g. out/knowledge-video.mp4)" }),
      width: Type.Optional(Type.Number({ description: "Expected video width (e.g. 1920)" })),
      height: Type.Optional(Type.Number({ description: "Expected video height (e.g. 1080)" })),
      fps: Type.Optional(Type.Number({ description: "Expected frame rate (e.g. 30)" })),
    }),
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
      const args = ["scripts/verify-media.mjs", "--json"];
      if (params.width) args.push("--width", String(params.width));
      if (params.height) args.push("--height", String(params.height));
      if (params.fps) args.push("--fps", String(params.fps));
      args.push(params.file);

      const res = await pi.exec("node", args, {
        cwd: ctx.cwd,
        signal,
        timeout: 60000,
      });

      const text = (res.stdout || res.stderr || "").trim();
      return {
        content: [{ type: "text", text }],
        details: { exitCode: res.code, file: params.file },
      };
    },
  });

  // Automatically clean up background Vite server when Pi session shuts down
  pi.on("session_shutdown", () => {
    stopPreviewServer();
  });
}
