#!/usr/bin/env node
/**
 * Automated Playwright WebGL Visual QA Runner (Pipeline B)
 *
 * - Reuses an already running preview server or launches Vite temporarily and cleans it up.
 * - Asserts zero `console.error` and zero `pageerror`.
 * - Verifies `window.__NUWA_QA__.ready === true` and 15-joint AutoRig binding.
 * - Clicks interactive HUD controls and saves QA screenshots into `out/qa/`.
 */
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.QA_PORT || 5173);
const URL = `http://127.0.0.1:${PORT}`;
const OUT_DIR = path.resolve(process.cwd(), "out/qa");

async function isReachable(url) {
  try {
    const res = await fetch(url, { method: "HEAD" });
    return res.ok || res.status < 500;
  } catch {
    return false;
  }
}

async function waitForServer(url, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isReachable(url)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  let managedVite = null;
  if (!(await isReachable(URL))) {
    managedVite = spawn("npx", ["vite", "--port", String(PORT), "--strictPort", "--host", "127.0.0.1"], {
      cwd: process.cwd(),
      stdio: "ignore",
    });
    const ok = await waitForServer(URL);
    if (!ok) {
      managedVite.kill("SIGTERM");
      throw new Error(`Vite preview server did not become ready at ${URL}`);
    }
  }

  const consoleErrors = [];
  const pageErrors = [];

  const launchOptions = {
    headless: true,
    args: ["--enable-webgl", "--ignore-gpu-blocklist"],
  };
  if (!fs.existsSync(chromium.executablePath())) {
    launchOptions.channel = "chrome";
  }

  const browser = await chromium.launch(launchOptions);

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(String(err));
    });

    await page.goto(URL, { waitUntil: "networkidle" });
    await page.waitForFunction(() => Boolean(window.__NUWA_QA__?.ready), { timeout: 15000 });

    const stats = await page.evaluate(() => ({
      jointCount: window.__NUWA_QA__.jointCount,
      boundPartsCount: window.__NUWA_QA__.boundPartsCount,
      meshCount: window.__NUWA_QA__.meshCount,
    }));

    // 1. Default front view + plush preset
    await page.evaluate(() => window.__NUWA_QA__.setAction("idle", 0.35));
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(OUT_DIR, "01-front-plush.png") });

    // 2. Click Wave action button & freeze at peak wave moment
    await page.click('[data-testid="action-wave"]');
    await page.evaluate(() => window.__NUWA_QA__.setAction("wave", 0.22));
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(OUT_DIR, "02-action-wave.png") });

    // 3. Open Right Inspector (collapsed by default < 1440px), toggle Skeleton X-Ray on A-Pose
    await page.click('[data-testid="action-apose"]');
    await page.click('[data-testid="btn-toggle-inspector"]');
    await page.waitForSelector('[data-testid="hud-panel"].open', { timeout: 5000 });
    await page.click('[data-testid="toggle-skeleton"]');
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(OUT_DIR, "03-skeleton-xray.png") });

    // 4. Switch to Cyber Metal preset + ISO camera view
    await page.click('[data-testid="toggle-skeleton"]');
    await page.click('[data-testid="preset-cyber-metal"]');
    await page.click('[data-testid="cam-iso"]');
    await page.evaluate(() => window.__NUWA_QA__.setAction("jump", 0.36));
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(OUT_DIR, "04-preset-cyber.png") });

    const passed =
      consoleErrors.length === 0 &&
      pageErrors.length === 0 &&
      stats.jointCount === 15 &&
      stats.boundPartsCount > 0;

    console.log(
      JSON.stringify(
        {
          ok: passed,
          url: URL,
          stats,
          consoleErrors,
          pageErrors,
          screenshots: [
            "out/qa/01-front-plush.png",
            "out/qa/02-action-wave.png",
            "out/qa/03-skeleton-xray.png",
            "out/qa/04-preset-cyber.png",
          ],
        },
        null,
        2,
      ),
    );

    if (!passed) process.exitCode = 1;
  } finally {
    await browser.close();
    if (managedVite) managedVite.kill("SIGTERM");
  }
}

main().catch((err) => {
  console.error("[qa:browser] Failed:", err);
  process.exit(1);
});
