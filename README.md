# Iznite Sensory (formerly AIs & Ears)

Raw audio capture, on-device eyes/ears, music analysis for Leo, call-quality debugging, Middleman integration, and Termux audio bridge.

This repository merges the full git histories of `livhappierapps/AIsandEars` and `livhappierapps/ais-and-ears-v2` into one pnpm monorepo.

## Layout

```
apps/
  sensory-native/          Expo SDK 58 mobile app (from ais-and-ears-v2; future canonical native app)
  sensory-native-legacy/   Expo SDK 54 mobile app (from AIsandEars; current iOS client, 16 tests)
  web/                     Vite + React web client with PCM16 AudioWorklet (public/audio-processor.js)

services/
  engine/                  Express 5 + ws audio bridge, music-analyze, grok-live, grok-vision (138 tests)
  token-worker/            Cloudflare Worker xAI realtime token server (from ais-and-ears-v2)
  api-v2/                  Fastify 5 + Docker/ffmpeg API scaffold (from ais-and-ears-v2)
  termux-bridge/           Placeholder README for planned Android Termux audio bridge

packages/
  audio-core/              Shared audio format sniffing, PCM16/WAV helpers, URL normalization
  theme/                   Shared Iznite cyberpunk neon theme tokens and locked-pair checks
  db/                      Drizzle Postgres schema (paid_sessions) and push scripts
  api-spec/                OpenAPI spec and Orval codegen config
  api-zod/                 Generated Zod schemas
  api-client-react/        Generated React Query client (used by apps/web)
  capture/                 Placeholder: shared raw capture interface
  music-analysis/          FFmpeg audio feature extraction, spectrograms, and downsampling
  call-quality/            Placeholder: call-quality debugging
  middleman-contract/      Placeholder: Middleman HTTP/WS contract boundary

tools/
  integration-check/       Live-API HTTP check script
  v2-scripts/              Clean-check and placeholder art scripts from v2

docs/
  DEPLOY.md                Render / Neon / Cloudflare Pages deployment guide
  legal/                   Privacy policy and terms of service
  notes/                   Engineering notes
  archive/                 Historical audits, handoffs, research, and v2 root docs
```

## Notes

- **Bundle ID conflict:** Both `apps/sensory-native/app.json` and `apps/sensory-native-legacy/app.json` currently declare `com.livhappierapps.aisandears`. Both identities were left unchanged during migration; decide which app is canonical before the next store build.
- **Legacy app icon:** `apps/sensory-native-legacy/app.json` references `./assets/images/icon.png`, which was removed prior to migration and needs new art before native EAS builds.

## Hearing pipeline (audio features + Gemini ears)

The engine exposes session-protected hearing endpoints (`POST /api/hearing/:sessionId`, `GET /api/hearing/:sessionId`, and `GET /api/hearing/:sessionId/spectrogram`) that run `@iznite-sensory/music-analysis` on a finalized capture WAV and optionally send a downsampled clip to Gemini (`gemini-3.8-flash` by default, overrideable via `GEMINI_MODEL`, configured via `GEMINI_API_KEY`) for non-transcript acoustic description. If `GEMINI_API_KEY` is unset or the Gemini call fails, the saved hearing packet still includes the ffmpeg features and spectrogram path along with an `error` field.

> **Privacy notice:** Google's Gemini API free tier may use the data it receives to improve Google's products. Do not send sensitive or private audio through the free tier.

## Common commands

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm --filter @iznite-sensory/engine run build
```
