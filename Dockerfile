# TweenMe Agents (standalone office) in a container. Watches transcripts only:
# Claude Code hooks run on the host and cannot reach this server (see README).
# Pinned tag: bump deliberately (use a digest if this ever ships anywhere).
ARG NODE_IMAGE=node:22.20.0-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY webview-ui/package.json webview-ui/
# No lifecycle scripts: husky needs .git, and the optional PTY build is unused (--no-terminal).
RUN npm ci --ignore-scripts && npm rebuild esbuild
COPY . .
RUN npm run build

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY webview-ui/package.json webview-ui/
RUN npm ci --omit=dev --omit=optional --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist ./dist
# The official image's non-root user; HOME=/home/node holds ~/.pixel-agents and ~/.claude.
RUN mkdir -p /home/node/.pixel-agents /home/node/.claude/projects \
  && chown -R node:node /home/node
USER node
EXPOSE 3100
# 0.0.0.0 inside the container only; compose publishes it on the host's loopback.
CMD ["node", "dist/cli.js", "--host", "0.0.0.0", "--port", "3100", "--no-terminal"]
