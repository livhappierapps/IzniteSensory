# Capture Interface (`@iznite-sensory/capture`)

Reusable raw PCM16 audio capture utilities for Iznite Sensory.

## Audio Format

- **Encoding:** Signed 16-bit little-endian PCM (`pcm_s16le` / `int16`)
- **Channels:** Mono (`1`); multi-channel hardware buffers are downmixed to mono
- **Default Sample Rate:** `24000` Hz (24 kHz, matching `services/engine` and `@iznite-sensory/audio-core`)
- **Accepted Sample Rates:** `8000`–`48000` Hz (hardware actual rate is carried in frame headers and WAV output)

## Binary Upload Framing (`IZP1`)

Each WebSocket binary frame carries a 16-byte little-endian header followed by raw PCM16 payload bytes:

| Offset | Size | Field |
| --- | --- | --- |
| 0 | 4 | Magic ASCII `IZP1` |
| 4 | 4 | `seq` (uint32) |
| 8 | 4 | `sampleRate` (uint32) |
| 12 | 2 | `channels` (uint16, must be 1) |
| 14 | 2 | `flags` (uint16, reserved = 0) |
| 16 | N | Raw PCM16 little-endian bytes (even, > 0) |

Control frames (`capture.start`, `capture.stop`) and server responses (`capture.started`, `capture.ack`, `capture.listeners`, `capture.finalized`, `capture.error`) are JSON text messages. `capture.start` needs a valid `sessionId`.
