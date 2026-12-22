import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { SaasConfig } from "../config.js";
import type { StoryboardConfig } from "./storyboardGenerator.js";

export interface VideoRenderResult {
  ok: boolean;
  cancelled?: boolean;
  videoPath: string;
  cover16x9Path: string;
  cover9x16Path: string;
  mediaReport: Record<string, unknown> | null;
  error?: string;
}

let cachedBundlePromise: Promise<string> | null = null;
let cachedBundleMtime = 0;

function getLatestRemotionSourceMtime(cwd: string): number {
  const dirs = [
    path.join(cwd, "src", "remotion"),
    path.join(cwd, "src", "materials"),
    path.join(cwd, "src", "rig"),
    path.join(cwd, "src", "camera"),
  ];
  let maxMtime = 0;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
      } catch {
        // Ignore transient fs errors
      }
    }
  }
  return maxMtime;
}

function runProcess(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string; cancelled?: boolean }> {
  return new Promise((resolve) => {
    if (abortSignal?.aborted) {
      resolve({ code: 130, stdout: "", stderr: "Cancelled by user.", cancelled: true });
      return;
    }
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const onAbort = () => {
      cancelled = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 1500).unref();
    };
    if (abortSignal) {
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
      resolve({ code: 127, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
      resolve({
        code: cancelled ? 130 : timedOut ? 124 : (code ?? 1),
        stdout: stdout.trim(),
        stderr: cancelled
          ? "Video render cancelled by user."
          : timedOut
            ? `${stderr}\nTimed out after ${timeoutMs}ms`.trim()
            : stderr.trim(),
        cancelled,
      });
    });
  });
}

/**
 * Pre-bundle `src/remotion/index.ts` once into `<dataDir>/.remotion-bundle` and reuse it
 * across covers + MP4 renders (eliminates 2 redundant webpack cold-starts per video job!).
 */
async function ensureRemotionBundle(
  cwd: string,
  config: SaasConfig,
  onProgress: (stage: string, message: string) => void,
  abortSignal?: AbortSignal,
): Promise<string> {
  const bundleDir = path.join(config.dataDir, ".remotion-bundle");
  const srcMtime = getLatestRemotionSourceMtime(cwd);
  const indexHtml = path.join(bundleDir, "index.html");

  if (cachedBundlePromise && srcMtime <= cachedBundleMtime && fs.existsSync(indexHtml)) {
    return cachedBundlePromise;
  }

  cachedBundleMtime = srcMtime;
  cachedBundlePromise = (async () => {
    fs.mkdirSync(bundleDir, { recursive: true });
    onProgress("remotion_bundle", "Pre-bundling reusable Remotion 3D composition...");
    const res = await runProcess(
      "npx",
      ["remotion", "bundle", "src/remotion/index.ts", "--out-dir", bundleDir],
      cwd,
      120_000,
      abortSignal,
    );
    if (res.code === 0 && fs.existsSync(indexHtml)) {
      return bundleDir;
    }
    // Fallback cleanly to entrypoint file if pre-bundle fails
    cachedBundlePromise = null;
    return "src/remotion/index.ts";
  })();

  return cachedBundlePromise;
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
 * Render a job-specific 1080p Remotion knowledge video + parallel 16:9 / 9:16 covers using
 * dynamic `storyboard.json` + per-part `materials.json` + cached Remotion bundle, then run media QA.
 */
export async function renderJobVideoAndCovers(options: {
  jobDir: string;
  modelUrl: string;
  rigUrl: string;
  materialsUrl?: string;
  title?: string;
  storyboard?: StoryboardConfig;
  config: SaasConfig;
  abortSignal?: AbortSignal;
  onProgress: (stage: string, message: string) => void;
}): Promise<VideoRenderResult> {
  const { jobDir, modelUrl, rigUrl, materialsUrl, title, storyboard, config, abortSignal, onProgress } = options;
  const cwd = process.cwd();

  const videoPath = path.join(jobDir, "video.mp4");
  const cover16x9Path = path.join(jobDir, "cover-16x9.png");
  const cover9x16Path = path.join(jobDir, "cover-9x16.png");
  const propsPath = path.join(jobDir, "remotion-props.json");

  // Ensure synthesized stereo soundtrack exists
  const audioPath = path.join(config.publicDir, "audio", "bgm-sfx.wav");
  if (!fs.existsSync(audioPath)) {
    onProgress("audio_synth", "Synthesizing 48kHz stereo BGM + SFX audio...");
    await runProcess("node", ["scripts/synth-audio.mjs"], cwd, 30000, abortSignal);
  }

  fs.writeFileSync(
    propsPath,
    JSON.stringify(
      {
        modelUrl,
        rigUrl,
        materialsUrl: materialsUrl || undefined,
        title: title || undefined,
        storyboard: storyboard || undefined,
      },
      null,
      2,
    ),
    "utf8",
  );

  const browserExe = resolveBrowserExecutable(config);
  const browserFlags = browserExe ? [`--browser-executable=${browserExe}`] : [];
  const glFlags = ["--gl=angle"];
  const serveTarget = await ensureRemotionBundle(cwd, config, onProgress, abortSignal);

  onProgress("render_covers", "Rendering 16:9 and 9:16 cover stills in parallel with Remotion...");
  const [cover16, cover9] = await Promise.all([
    runProcess(
      "npx",
      [
        "remotion",
        "still",
        serveTarget,
        "VideoCover16x9",
        cover16x9Path,
        "--frame=0",
        `--props=${propsPath}`,
        ...glFlags,
        ...browserFlags,
      ],
      cwd,
      90000,
      abortSignal,
    ),
    runProcess(
      "npx",
      [
        "remotion",
        "still",
        serveTarget,
        "VideoCover9x16",
        cover9x16Path,
        "--frame=0",
        `--props=${propsPath}`,
        ...glFlags,
        ...browserFlags,
      ],
      cwd,
      90000,
      abortSignal,
    ),
  ]);

  if (cover16.cancelled || cover9.cancelled) {
    return {
      ok: false,
      cancelled: true,
      videoPath,
      cover16x9Path,
      cover9x16Path,
      mediaReport: null,
      error: "Video render cancelled by user.",
    };
  }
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

  onProgress("render_video", "Rendering 1080p 30fps dynamic Remotion knowledge video...");
  const videoRes = await runProcess(
    "npx",
    [
      "remotion",
      "render",
      serveTarget,
      "KnowledgeVideo",
      videoPath,
      `--props=${propsPath}`,
      ...glFlags,
      ...browserFlags,
    ],
    cwd,
    config.jobTimeoutMs * 2,
    abortSignal,
  );
  if (videoRes.cancelled) {
    return {
      ok: false,
      cancelled: true,
      videoPath,
      cover16x9Path,
      cover9x16Path,
      mediaReport: null,
      error: "Video render cancelled by user.",
    };
  }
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
    abortSignal,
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
