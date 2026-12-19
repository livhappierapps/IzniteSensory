# AIs & Ears API — build from the repo root:
#   docker build -f services/api-v2/Dockerfile .
FROM node:24-bookworm-slim AS build
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc tsconfig.base.json ./
COPY services/api-v2/package.json services/api-v2/
COPY apps/sensory-native/package.json apps/sensory-native/
COPY packages/theme/package.json packages/theme/
RUN pnpm install --frozen-lockfile --filter @iznite-sensory/api-v2...
COPY services/api-v2 services/api-v2
RUN pnpm --filter @iznite-sensory/api-v2 run build && pnpm deploy --filter @iznite-sensory/api-v2 --prod --legacy /out

FROM node:24-bookworm-slim
# ffmpeg is needed for music analysis (decode compressed clips) from Phase 3.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/package.json ./package.json
COPY --from=build /repo/services/api-v2/dist ./dist
USER node
EXPOSE 3000
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
