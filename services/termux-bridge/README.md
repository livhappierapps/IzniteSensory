# Termux Audio Bridge (`services/termux-bridge`)

Placeholder for the Android Termux persistent raw-audio capture bridge.

No Termux bridge code exists yet. Planned responsibilities:
- Capture raw PCM audio via Termux (`termux-microphone-record` / native audio bridge) on Android devices.
- Stream or chunk audio frames to `services/engine` using the shared interface defined in `packages/capture`.
