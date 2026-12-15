import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { SaasConfig } from "../config.js";

export interface VideoRenderResult {
  ok: boolean;
  videoPath: string;
  cover16x9Path: string;
  cover9x16Path: string;
  mediaReport: Record<string, unknown> | null;
  error?: string;
}

function runProcess(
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

    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: timedOut ? 124 : (code ?? 1),
        stdout: stdout.trim(),
        stderr: timedOut ? `${stderr}\nTimed out after ${timeoutMs}ms`.trim() : stderr.trim(),
      });
    });
  });
}

function resolveBrowserExecutable(config: SaasConfig): string | null {
  if (config.browserExecutable && fs.existsSync(config.browserExecutable)) {
    return config.browserExecutable;
  }
  const candidates = [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * Render a job-specific 1080p Remotion knowledge video + 16:9 / 9:16 covers,
 * then verify media streams and audio peak loudness via `scripts/verify-media.mjs`.
 */
export async function renderJobVideoAndCovers(options: {
  jobDir: string;
  modelUrl: string;
  rigUrl: string;
  title?: string;
  config: SaasConfig;
  onProgress: (stage: string, message: string) => void;
}): Promise<VideoRenderResult> {
  const { jobDir, modelUrl, rigUrl, title, config, onProgress } = options;
  const cwd = process.cwd();

  const videoPath = path.join(jobDir, "video.mp4");
  const cover16x9Path = path.join(jobDir, "cover-16x9.png");
  const cover9x16Path = path.join(jobDir, "cover-9x16.png");
  const propsPath = path.join(jobDir, "remotion-props.json");

  // Ensure synthesized stereo soundtrack exists
  const audioPath = path.join(config.publicDir, "audio", "bgm-sfx.wav");
  if (!fs.existsSync(audioPath)) {
    onProgress("audio_synth", "Synthesizing 48kHz stereo BGM + SFX audio...");
    await runProcess("node", ["scripts/synth-audio.mjs"], cwd, 30000);
  }

  fs.writeFileSync(
    propsPath,
    JSON.stringify({ modelUrl, rigUrl, title: title || undefined }, null, 2),
    "utf8",
  );

  const browserExe = resolveBrowserExecutable(config);
  const browserFlags = browserExe ? [`--browser-executable=${browserExe}`] : [];
  const glFlags = ["--gl=angle"];

  onProgress("render_covers", "Rendering 16:9 and 9:16 cover stills with Remotion...");
  const cover16 = await runProcess(
    "npx",
    [
      "remotion",
      "still",
      "src/remotion/index.ts",
      "VideoCover16x9",
      cover16x9Path,
      "--frame=0",
      `--props=${propsPath}`,
      ...glFlags,
      ...browserFlags,
    ],
    cwd,
    90000,
  );
  if (cover16.code !== 0) {
    return {
      ok: false,
      videoPath,
      cover16x9Path,
      cover9x16Path,
      mediaReport: null,
      error: `Cover 16:9 render failed: ${cover16.stderr || cover16.stdout}`,
    };
  }

  const cover9 = await runProcess(
    "npx",
    [
      "remotion",
      "still",
      "src/remotion/index.ts",
      "VideoCover9x16",
      cover9x16Path,
      "--frame=0",
      `--props=${propsPath}`,
      ...glFlags,
      ...browserFlags,
    ],
    cwd,
    90000,
  );
  if (cover9.code !== 0) {
    return {
      ok: false,
      videoPath,
      cover16x9Path,
      cover9x16Path,
      mediaReport: null,
      error: `Cover 9:16 render failed: ${cover9.stderr || cover9.stdout}`,
    };
  }

  onProgress("render_video", "Rendering 1080p 30fps Remotion knowledge video...");
  const videoRes = await runProcess(
    "npx",
    [
      "remotion",
      "render",
      "src/remotion/index.ts",
      "KnowledgeVideo",
      videoPath,
      `--props=${propsPath}`,
      ...glFlags,
      ...browserFlags,
    ],
    cwd,
    config.jobTimeoutMs * 2,
  );
  if (videoRes.code !== 0) {
    return {
      ok: false,
      videoPath,
      cover16x9Path,
      cover9x16Path,
      mediaReport: null,
      error: `Video render failed: ${videoRes.stderr || videoRes.stdout}`,
    };
  }

  onProgress("media_qa", "Verifying resolution, fps, stereo audio, and peak loudness...");
  const qa = await runProcess(
    "node",
    [
      "scripts/verify-media.mjs",
      "--json",
      "--width",
      "1920",
      "--height",
      "1080",
      "--fps",
      "30",
      videoPath,
    ],
    cwd,
    45000,
  );

  let mediaReport: Record<string, unknown> | null = null;
  try {
    mediaReport = JSON.parse(qa.stdout || "{}");
  } catch {
    mediaReport = { raw: qa.stdout };
  }

  return {
    ok: qa.code === 0,
    videoPath,
    cover16x9Path,
    cover9x16Path,
    mediaReport,
    error: qa.code === 0 ? undefined : `Media QA failed: ${qa.stderr || qa.stdout}`,
  };
}
