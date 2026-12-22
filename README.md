# Iznite Sensory

Iznite Sensory is the "heart" of the Iznite apps: raw audio capture and on-device eyes and ears for Leo. The goal is for Leo to hear the actual sound, not a transcript of it.

It was formerly **AIs & Ears**, which is now retired. Its code and history, along with `ais-and-ears-v2`, were merged into this repository.

## What works now

- **Raw audio capture** (`apps/sensory-native`, `packages/capture`): the Expo SDK 58 app records the microphone as 16-bit mono PCM at 24 kHz and streams it to the engine over a WebSocket (`/api/capture-stream`). The engine saves one WAV file per session. If the engine can't be reached, the app saves the most recent 30 seconds as a WAV on the phone. Capture only runs while the app is open on screen.
- **Music analysis** (`packages/music-analysis`): uses ffmpeg to measure duration, RMS and peak volume, loudness, silence, onset rate and a rough BPM, and draws a spectrogram.
- **Gemini ears** (`services/engine/src/lib/geminiEars.ts`): sends the audio itself to Gemini, which describes the voices, music, ambience and notable events. There is no transcription step. It listens to a 16 kHz copy of up to the first two minutes of a recording. The original WAV is not changed.
- **Hearing packets** (`services/engine/src/lib/hearingPipeline.ts`): each analyzed session gets a JSON file with the measurements and Gemini's description, plus a spectrogram image. Without `GEMINI_API_KEY`, or if Gemini fails, the packet still has the measurements and spectrogram.
- **Capture and hearing now line up:** the hearing step finds the WAV files that capture saves. An earlier filename mismatch is fixed.

Capture has not been tested on a real phone yet, and the app does not request hearing packets yet.

### Hearing endpoints

These need a valid engine session.

| Method and path | What it does |
| --- | --- |
| `POST /api/hearing/:sessionId` | Analyze the session's recording and save a hearing packet |
| `GET /api/hearing/:sessionId` | Get the saved packet |
| `GET /api/hearing/:sessionId/spectrogram` | Get the spectrogram PNG |

> **Privacy:** Google may use audio sent through the Gemini API free tier to improve its products. Don't send private or sensitive audio through it.

## Not started

- Eyes: camera input in the new app
- Termux audio bridge (`services/termux-bridge`)
- `/v1` endpoints on the engine (`services/engine/src/v1`)
- Call quality tools (`packages/call-quality`)
- Middleman contract package (`packages/middleman-contract`)

## Layout

```
apps/
  sensory-native/          Main app (Expo SDK 58)
  sensory-native-legacy/   Older app (Expo SDK 54)
  web/                     Vite + React web client

services/
  engine/                  Node server: capture, hearing, music analysis, voice and vision routes
  token-worker/            Cloudflare Worker for realtime voice tokens
  api-v2/                  Early Fastify API scaffold
  termux-bridge/           Placeholder

packages/
  capture/                 PCM capture, framing and WAV helpers
  music-analysis/          Audio measurements and spectrograms
  audio-core/              Audio format detection and PCM/WAV helpers
  theme/                   Iznite neon theme colors
  db/                      Database schema (Drizzle, Postgres)
  api-spec/, api-zod/, api-client-react/   API spec and generated code
  call-quality/            Placeholder
  middleman-contract/      Placeholder

tools/                     Check and helper scripts
docs/                      Deployment, legal, notes and archive
```

## Run it

You need Node 22 or newer and pnpm.

```bash
pnpm install
```

**Engine** (port 3000 by default):

```bash
pnpm --filter @iznite-sensory/engine dev
```

**App in Expo Go**, with the phone and computer on the same Wi-Fi:

```bash
cd apps/sensory-native && EXPO_PUBLIC_API_URL=http://<your-computer-ip>:3000 pnpm exec expo start --go
```

Scan the QR code, start a capture, then stop it. The WAV appears in the engine's capture folder.

## Environment variables

Set these in the shell or on the host. Never commit their values. `services/engine/.env.example` lists the other engine settings.

| Name | Used for |
| --- | --- |
| `GEMINI_API_KEY` | Turns on Gemini ears |
| `GEMINI_MODEL` | Changes the Gemini model, or a primary and a backup as `primary,backup`. If the first try fails with a timeout or a temporary error, Gemini ears retries once, on the backup if one is set. Defaults: `gemini-3.8-flash`, with `gemini-3.7-flash` as the backup |
| `CAPTURE_OUTPUT_DIR` | Where recordings and hearing packets are saved (default: `iznite-capture` in the system temp folder) |
| `AUTO_HEAR_ON_CAPTURE` | Set to `true` to analyze each recording when it ends |
| `DATABASE_URL` | Postgres for sessions; without it they are kept in memory |
| `OWNER_PASS` | Owner access |
| `XAI_API_KEY` | Live voice and vision |
| `FFMPEG_BIN` | Uses a specific ffmpeg instead of the bundled one |
| `PORT` | Engine port |
| `EXPO_PUBLIC_API_URL` | Engine address for the app |
| `EXPO_PUBLIC_CAPTURE_WS_URL` | Capture WebSocket address, if it differs from the engine address |

Anything starting with `EXPO_PUBLIC_` is built into the app and visible to users, so never put a secret in one.

## Checks

```bash
pnpm typecheck
pnpm test
pnpm lint
```
