# Halcyon — Scramjet web proxy. Pure-JS server (no native deps); the Scramjet
# runtime is fetched from GitHub release tarballs during `npm install`.
FROM node:22-slim

WORKDIR /app

# Install deps first for layer caching. The Scramjet/controller tarball URLs in
# package.json are fetched here, so the builder needs network.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# App source (node_modules, .git, etc. excluded via .dockerignore).
COPY . .

# Build the CLOAKED front the server serves (de-signature + Pass 2b message-key
# scrub + brand kept + tunnel moved off /wisp/). Needs perl (slim image lacks it).
RUN apt-get update && apt-get install -y --no-install-recommends perl \
    && rm -rf /var/lib/apt/lists/* \
    && bash deploy/build-vps-front.sh halcyon

# Bind publicly inside the container; Fly's proxy terminates TLS in front of it.
# HALCYON_PASSWORD is injected as a Fly secret at runtime (NOT baked in here) so
# the exposed instance isn't an open proxy.
ENV HOST=0.0.0.0
ENV PORT=8080
EXPOSE 8080

CMD ["node", "server.js"]
