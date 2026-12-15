#!/usr/bin/env node
/**
 * Media QA Verifier (`ffprobe` + `ffmpeg -af volumedetect`)
 *
 * Validates exported MP4/WAV deliverables:
 * - Video stream resolution, fps, and codec (when video stream exists)
 * - Stereo audio stream presence & sample rate
 * - Loudness peak check (`max_volume <= -0.5 dB`, no clipping; `mean_volume > -35 dB`, non-silent)
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  const opts = {
    file: "out/knowledge-video.mp4",
    expectWidth: null,
    expectHeight: null,
    expectFps: null,
    maxPeakDb: -0.5,
    minMeanDb: -35.0,
    json: false,
  };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--width" && argv[i + 1]) opts.expectWidth = Number(argv[++i]);
    else if (a === "--height" && argv[i + 1]) opts.expectHeight = Number(argv[++i]);
    else if (a === "--fps" && argv[i + 1]) opts.expectFps = Number(argv[++i]);
    else if (a === "--max-peak-db" && argv[i + 1]) opts.maxPeakDb = Number(argv[++i]);
    else if (a === "--json") opts.json = true;
    else if (!a.startsWith("-")) pos.push(a);
  }
  if (pos[0]) opts.file = pos[0];
  return opts;
}

function parseFrameRate(rateStr) {
  if (!rateStr) return null;
  const parts = String(rateStr).split("/");
  if (parts.length === 2 && Number(parts[1]) !== 0) {
    return Number((Number(parts[0]) / Number(parts[1])).toFixed(3));
  }
  return Number(rateStr) || null;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const absFile = path.resolve(process.cwd(), opts.file);

  if (!fs.existsSync(absFile)) {
    const out = { ok: false, error: `Media file not found: ${opts.file}` };
    console.error(opts.json ? JSON.stringify(out, null, 2) : out.error);
    process.exit(1);
  }

  const probe = spawnSync(
    "ffprobe",
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", absFile],
    { encoding: "utf8" },
  );
  if (probe.status !== 0) {
    const out = { ok: false, error: `ffprobe failed: ${probe.stderr || probe.stdout}` };
    console.error(opts.json ? JSON.stringify(out, null, 2) : out.error);
    process.exit(1);
  }

  const info = JSON.parse(probe.stdout || "{}");
  const streams = info.streams || [];
  const videoStream = streams.find((s) => s.codec_type === "video") || null;
  const audioStream = streams.find((s) => s.codec_type === "audio") || null;

  const issues = [];
  let videoReport = null;
  if (videoStream) {
    const fps = parseFrameRate(videoStream.avg_frame_rate || videoStream.r_frame_rate);
    videoReport = {
      codec: videoStream.codec_name,
      width: videoStream.width,
      height: videoStream.height,
      fps,
      durationSec: Number(videoStream.duration || info.format?.duration || 0),
    };
    if (opts.expectWidth && videoReport.width !== opts.expectWidth) {
      issues.push(`Expected width ${opts.expectWidth}, got ${videoReport.width}`);
    }
    if (opts.expectHeight && videoReport.height !== opts.expectHeight) {
      issues.push(`Expected height ${opts.expectHeight}, got ${videoReport.height}`);
    }
    if (opts.expectFps && fps && Math.abs(fps - opts.expectFps) > 0.5) {
      issues.push(`Expected fps ${opts.expectFps}, got ${fps}`);
    }
  }

  let audioReport = null;
  if (!audioStream) {
    issues.push("No audio stream found");
  } else {
    const vol = spawnSync(
      "ffmpeg",
      ["-hide_banner", "-i", absFile, "-af", "volumedetect", "-f", "null", "-"],
      { encoding: "utf8" },
    );
    const volText = `${vol.stdout || ""}\n${vol.stderr || ""}`;
    const meanMatch = volText.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
    const maxMatch = volText.match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);

    const meanVolumeDb = meanMatch ? Number(meanMatch[1]) : null;
    const maxVolumeDb = maxMatch ? Number(maxMatch[1]) : null;

    audioReport = {
      codec: audioStream.codec_name,
      channels: audioStream.channels,
      sampleRate: Number(audioStream.sample_rate || 0),
      meanVolumeDb,
      maxVolumeDb,
    };

    if (audioReport.channels < 2) {
      issues.push(`Expected stereo audio (>=2 channels), got ${audioReport.channels}`);
    }
    if (audioReport.sampleRate < 44100) {
      issues.push(`Sample rate too low: ${audioReport.sampleRate} Hz`);
    }
    if (maxVolumeDb === null || meanVolumeDb === null) {
      issues.push("Could not parse ffmpeg volumedetect output");
    } else {
      if (maxVolumeDb > opts.maxPeakDb) {
        issues.push(`Audio peak clipping risk: max_volume=${maxVolumeDb} dB > ${opts.maxPeakDb} dB`);
      }
      if (meanVolumeDb < opts.minMeanDb) {
        issues.push(`Audio too quiet or silent: mean_volume=${meanVolumeDb} dB < ${opts.minMeanDb} dB`);
      }
    }
  }

  const result = {
    ok: issues.length === 0,
    file: opts.file,
    sizeBytes: fs.statSync(absFile).size,
    video: videoReport,
    audio: audioReport,
    issues,
  };

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`[media:verify] ${result.ok ? "PASS" : "FAIL"} — ${opts.file}`);
    if (videoReport) {
      console.log(
        `  Video: ${videoReport.codec} ${videoReport.width}x${videoReport.height} @ ${videoReport.fps}fps (${videoReport.durationSec.toFixed(2)}s)`,
      );
    }
    if (audioReport) {
      console.log(
        `  Audio: ${audioReport.codec} ${audioReport.channels}ch ${audioReport.sampleRate}Hz | mean=${audioReport.meanVolumeDb}dB peak=${audioReport.maxVolumeDb}dB`,
      );
    }
    for (const issue of issues) {
      console.error(`  Issue: ${issue}`);
    }
  }

  process.exit(result.ok ? 0 : 1);
}

main();
