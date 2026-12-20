# Music Analysis (`@iznite-sensory/music-analysis`)

FFmpeg-based audio feature extraction, spectrogram rendering, and downsampling helpers for Iznite Sensory.

## Capabilities

- `extractAudioFeatures(wavPath)`: duration, sample rate, channel count, RMS/peak volume (`volumedetect`), EBU R128 integrated loudness and loudness range (`ebur128`), silence ratio (`silencedetect`), and a lightweight PCM16 onset-rate / rough BPM estimate.
- `generateSpectrogram(wavPath, outputPngPath)`: renders a PNG spectrogram via `showspectrumpic`.
- `downsampleWavForGemini(wavPath, outputWavPath)`: downsamples to compact mono PCM16 WAV (default 16 kHz, 120 s cap) for inline audio upload.
- `analyzeWavFile(wavPath, spectrogramPath)`: runs feature extraction and spectrogram rendering together.

Uses `ffmpeg-static` by default (overrideable with `FFMPEG_BIN`) and runs `ffmpeg` with a stripped environment (`PATH` only).
