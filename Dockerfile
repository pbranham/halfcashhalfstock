# syntax=docker/dockerfile:1.7

# Fail the image build (so the commit cannot go live) unless this commit range
# adds release notes. .git is used only here and is not copied into runtime.
FROM node:22-alpine AS release-notes
WORKDIR /src
RUN apk add --no-cache git python3
COPY .git .git
COPY CHANGELOG.md CHANGELOG.md
COPY scripts/require_release_notes.py scripts/require_release_notes.py
RUN python3 scripts/require_release_notes.py git-range --repo . --base HEAD^ --head HEAD \
    && echo ok > /notes-ok

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=release-notes /notes-ok /notes-ok
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
USER node
COPY --chown=node:node --from=build /app/node_modules ./node_modules
COPY --chown=node:node --from=build /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node public ./public
COPY --chown=node:node migrations ./migrations
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O- http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "dist/server.js"]
