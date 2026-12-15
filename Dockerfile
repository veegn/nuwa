# ==============================================================================
# Stage 1: Build Frontend (Vite) & SaaS Backend (TypeScript -> Node ESM)
# ==============================================================================
FROM node:22-bookworm-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.server.json vite.config.ts index.html ./
COPY src ./src
COPY server ./server
COPY public ./public
COPY sculta ./sculta
COPY scripts ./scripts

RUN npm run build && npm run audio:synth

# ==============================================================================
# Stage 2: Production SaaS Runtime (Node + FFmpeg + Chromium + Sculta CLI)
# ==============================================================================
FROM node:22-bookworm-slim AS runtime

# Install Chromium (for Remotion/WebGL rendering) and FFmpeg (for media QA & video muxing)
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    ffmpeg \
    fonts-noto-cjk \
    fonts-liberation \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Install sculta-3d strictly as a standalone external CLI binary (GPL-3.0 boundary)
RUN npm install -g sculta-3d@0.4.7

WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    DATA_DIR=/var/lib/nuwa/data \
    SCULTA_BIN=sculta-3d \
    REMOTION_BROWSER_EXECUTABLE=/usr/bin/chromium

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy compiled bundles, skills, scripts, templates, and static assets
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/dist-server ./dist-server
COPY --from=builder /app/public ./public
COPY --from=builder /app/sculta ./sculta
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/src/remotion ./src/remotion
COPY --from=builder /app/src/rig ./src/rig
COPY --from=builder /app/src/materials ./src/materials
COPY --from=builder /app/src/camera ./src/camera
COPY .pi ./.pi
COPY AGENTS.md ./AGENTS.md

# Non-root user with writable data directory
RUN useradd -m -u 10001 nuwa \
    && mkdir -p /var/lib/nuwa/data /home/nuwa/.pi/agent \
    && chown -R nuwa:nuwa /app /var/lib/nuwa /home/nuwa

USER nuwa

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/api/health || exit 1

CMD ["node", "dist-server/index.js"]
