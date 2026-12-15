#!/usr/bin/env node
/**
 * Pure Node.js DSP Audio Synthesizer (48kHz, 16-bit Stereo WAV)
 *
 * Generates an original studio BGM bed + act-transition beat-synced SFX
 * for the Remotion knowledge animation (`public/audio/bgm-sfx.wav`).
 * Peak-normalized to -2.0 dBFS so `ffmpeg -af volumedetect` guarantees zero clipping.
 */
import fs from "node:fs";
import path from "node:path";

const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const DURATION_SECONDS = 12; // Matches 360 frames @ 30fps
const TOTAL_SAMPLES = SAMPLE_RATE * DURATION_SECONDS;
const TARGET_PEAK = Math.pow(10, -2.0 / 20); // -2.0 dBFS (~0.794)

const CHORDS = [
  // Act 1 (0-4s): Cmaj9 -> Am9
  { start: 0.0, end: 2.0, notes: [261.63, 329.63, 392.0, 493.88, 587.33], bass: 130.81 },
  { start: 2.0, end: 4.0, notes: [220.0, 261.63, 329.63, 392.0, 493.88], bass: 110.0 },
  // Act 2 (4-8s): Fmaj7 -> G6
  { start: 4.0, end: 6.0, notes: [174.61, 220.0, 261.63, 329.63, 392.0], bass: 87.31 },
  { start: 6.0, end: 8.0, notes: [196.0, 246.94, 293.66, 329.63, 440.0], bass: 98.0 },
  // Act 3 (8-12s): Dm9 -> G13 -> Cmaj9 resolve
  { start: 8.0, end: 10.0, notes: [293.66, 349.23, 440.0, 523.25, 659.25], bass: 146.83 },
  { start: 10.0, end: 12.0, notes: [261.63, 329.63, 392.0, 493.88, 587.33], bass: 130.81 },
];

const SFX_CUES = [
  { time: 0.08, freq: 523.25, sweep: 1.5, dur: 0.45 }, // Intro chime
  { time: 4.0, freq: 659.25, sweep: 1.35, dur: 0.5 }, // Act 2 Rigging transition
  { time: 8.0, freq: 783.99, sweep: 1.25, dur: 0.55 }, // Act 3 Materials transition
  { time: 11.1, freq: 1046.5, sweep: 1.0, dur: 0.65 }, // Outro sparkle
];

// Deterministic PRNG for clean, repeatable subtle percussive texture
let seed = 0x51a7f319;
function nextNoise() {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return (seed / 0xffffffff) * 2 - 1;
}

function writeWav(filePath, left, right) {
  const bytesPerSample = 2;
  const blockAlign = CHANNELS * bytesPerSample;
  const dataSize = TOTAL_SAMPLES * blockAlign;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(CHANNELS, 22);
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE * blockAlign, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(16, 34); // bits per sample
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < TOTAL_SAMPLES; i++) {
    const l = Math.max(-1, Math.min(1, left[i]));
    const r = Math.max(-1, Math.min(1, right[i]));
    buffer.writeInt16LE(Math.round(l * 32767), offset);
    buffer.writeInt16LE(Math.round(r * 32767), offset + 2);
    offset += 4;
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buffer);
}

function main() {
  const outPath = path.resolve(process.cwd(), process.argv[2] || "public/audio/bgm-sfx.wav");
  const left = new Float32Array(TOTAL_SAMPLES);
  const right = new Float32Array(TOTAL_SAMPLES);

  // 1. Warm stereo Rhodes/pad chords + subtle bass pulse
  for (const chord of CHORDS) {
    const startIdx = Math.floor(chord.start * SAMPLE_RATE);
    const endIdx = Math.min(TOTAL_SAMPLES, Math.floor(chord.end * SAMPLE_RATE));
    const dur = chord.end - chord.start;

    for (let i = startIdx; i < endIdx; i++) {
      const t = i / SAMPLE_RATE;
      const localT = t - chord.start;
      const attack = Math.min(1, localT / 0.14);
      const release = Math.min(1, Math.max(0, (dur - localT) / 0.25));
      const env = attack * release;

      // Sub-bass warm sine + soft 2nd harmonic
      const bassEnv = env * (0.72 + 0.28 * Math.sin(2 * Math.PI * 2.0 * localT));
      const bass =
        (Math.sin(2 * Math.PI * chord.bass * t) * 0.8 +
          Math.sin(2 * Math.PI * chord.bass * 2 * t) * 0.16) *
        0.22 *
        bassEnv;

      let padL = bass;
      let padR = bass;

      for (let n = 0; n < chord.notes.length; n++) {
        const freq = chord.notes[n];
        const detune = 1 + (n % 2 === 0 ? 0.0018 : -0.0018);
        const pan = 0.25 + (n / Math.max(1, chord.notes.length - 1)) * 0.5;
        const tone =
          Math.sin(2 * Math.PI * freq * t) * 0.75 +
          Math.sin(2 * Math.PI * freq * 2 * t) * 0.18 * Math.exp(-localT * 1.8) +
          Math.sin(2 * Math.PI * freq * detune * t) * 0.22;
        const gain = 0.085 * env;
        padL += tone * gain * (1 - pan * 0.45);
        padR += tone * gain * (0.55 + pan * 0.45);
      }

      left[i] += padL;
      right[i] += padR;
    }
  }

  // 2. Soft 120 BPM studio pulse (soft kick + delicate hi-tick)
  const beatInterval = 0.5; // 120 BPM
  for (let beat = 0; beat * beatInterval < DURATION_SECONDS; beat++) {
    const beatStart = beat * beatInterval;
    const isDownbeat = beat % 4 === 0;
    const startIdx = Math.floor(beatStart * SAMPLE_RATE);

    // Soft studio kick on beats 0, 2
    if (beat % 2 === 0) {
      const kickLen = Math.floor(0.14 * SAMPLE_RATE);
      for (let k = 0; k < kickLen && startIdx + k < TOTAL_SAMPLES; k++) {
        const dt = k / SAMPLE_RATE;
        const pitch = 52 + 88 * Math.exp(-dt * 28);
        const env = Math.exp(-dt * 18) * (isDownbeat ? 0.28 : 0.19);
        const sample = Math.sin(2 * Math.PI * pitch * dt) * env;
        left[startIdx + k] += sample;
        right[startIdx + k] += sample;
      }
    }

    // Gentle crisp pulse tick on off-beats
    const tickLen = Math.floor(0.03 * SAMPLE_RATE);
    const panL = beat % 2 === 0 ? 0.62 : 0.38;
    const panR = 1 - panL;
    for (let k = 0; k < tickLen && startIdx + k < TOTAL_SAMPLES; k++) {
      const dt = k / SAMPLE_RATE;
      const env = Math.exp(-dt * 120) * 0.055;
      const n = nextNoise() * env;
      left[startIdx + k] += n * panL;
      right[startIdx + k] += n * panR;
    }
  }

  // 3. Act-transition harmonic chime + airy whoosh SFX
  for (const cue of SFX_CUES) {
    const startIdx = Math.floor(cue.time * SAMPLE_RATE);
    const len = Math.floor(cue.dur * SAMPLE_RATE);
    for (let k = 0; k < len && startIdx + k < TOTAL_SAMPLES; k++) {
      const dt = k / SAMPLE_RATE;
      const progress = dt / cue.dur;
      const freq = cue.freq * (1 + (cue.sweep - 1) * progress * 0.35);
      const bellEnv = Math.sin(Math.min(1, dt / 0.015) * (Math.PI / 2)) * Math.exp(-dt * 6.5);
      const chime =
        (Math.sin(2 * Math.PI * freq * dt) * 0.65 +
          Math.sin(2 * Math.PI * freq * 1.5 * dt) * 0.25 +
          Math.sin(2 * Math.PI * freq * 2.0 * dt) * 0.1) *
        bellEnv *
        0.26;
      const air = nextNoise() * Math.sin(Math.PI * progress) * 0.025;
      left[startIdx + k] += chime * 0.92 + air * 0.7;
      right[startIdx + k] += chime * 1.08 + air * 1.3;
    }
  }

  // 4. Master fade-in/out + peak normalization to -2.0 dBFS
  const fadeInSamples = Math.floor(0.12 * SAMPLE_RATE);
  const fadeOutSamples = Math.floor(0.45 * SAMPLE_RATE);
  let peak = 0;

  for (let i = 0; i < TOTAL_SAMPLES; i++) {
    let gain = 1.0;
    if (i < fadeInSamples) gain *= i / fadeInSamples;
    if (i > TOTAL_SAMPLES - fadeOutSamples) {
      gain *= (TOTAL_SAMPLES - i) / fadeOutSamples;
    }
    left[i] *= gain;
    right[i] *= gain;
    const absMax = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    if (absMax > peak) peak = absMax;
  }

  const normScale = peak > 0 ? TARGET_PEAK / peak : 1;
  for (let i = 0; i < TOTAL_SAMPLES; i++) {
    left[i] *= normScale;
    right[i] *= normScale;
  }

  writeWav(outPath, left, right);
  const sizeKb = (fs.statSync(outPath).size / 1024).toFixed(1);
  console.log(
    `[audio:synth] Generated ${path.relative(process.cwd(), outPath)} (${sizeKb} KB, ${DURATION_SECONDS}s, ${SAMPLE_RATE}Hz stereo, target -2.0 dBFS)`,
  );
}

main();
