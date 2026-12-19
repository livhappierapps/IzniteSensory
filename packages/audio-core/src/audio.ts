/**
 * audio.ts — the single source of truth for audio formats in this monorepo.
 *
 * Isomorphic (no Node APIs): used by the API server, the web client and the
 * native app. Owns
 *   - container detection from magic bytes (never from file names or hints),
 *   - extension / MIME / ffmpeg-demuxer naming per container,
 *   - legacy `format` hint handling,
 *   - base64 validation and PCM chunk helpers,
 *   - strict PCM16 WAV parsing.
 * Transcoding (ffmpeg) is Node-only and lives in the API server's
 * `lib/audioFormat.ts`, which builds on everything exported here.
 */

/** The one format xAI Realtime accepts and every analysis path normalizes to. */
export const PCM_SAMPLE_RATE = 24_000;

export type AudioContainer =
  | "wav" // RIFF/WAVE (may still be non-PCM16 or the wrong rate)
  | "mp4" // ISO-BMFF: .m4a / .mp4 / .3gp (Android MPEG_4 + AAC)
  | "adts" // raw AAC with ADTS headers (Android AAC_ADTS)
  | "ogg"
  | "webm" // Matroska/WebM (browser MediaRecorder)
  | "amr"
  | "mp3"
  | "flac"
  | "caf" // Apple Core Audio Format
  | "pcm"; // no recognizable header: raw PCM16

export interface AudioFormatInfo {
  /** ffmpeg input demuxer (`-f`); null when ffmpeg is never needed. */
  demuxer: string | null;
  /** Honest file extension, with leading dot. */
  extension: string;
  mime: string;
  /** Legacy client `format` hints that agree with this container. */
  hints: readonly string[];
}

/** Naming for every container. Add a format here and nowhere else. */
export const AUDIO_FORMATS: Record<AudioContainer, AudioFormatInfo> = {
  wav: { demuxer: "wav", extension: ".wav", mime: "audio/wav", hints: ["wav", "pcm16"] },
  mp4: {
    demuxer: "mp4",
    extension: ".m4a",
    mime: "audio/mp4",
    hints: ["m4a", "mp4", "3gp", "3gpp", "aac"],
  },
  adts: { demuxer: "aac", extension: ".aac", mime: "audio/aac", hints: ["aac"] },
  ogg: { demuxer: "ogg", extension: ".ogg", mime: "audio/ogg", hints: ["ogg", "opus"] },
  webm: { demuxer: "matroska", extension: ".webm", mime: "audio/webm", hints: ["webm"] },
  amr: { demuxer: "amr", extension: ".amr", mime: "audio/amr", hints: ["amr"] },
  mp3: { demuxer: "mp3", extension: ".mp3", mime: "audio/mpeg", hints: ["mp3"] },
  flac: { demuxer: "flac", extension: ".flac", mime: "audio/flac", hints: ["flac"] },
  caf: { demuxer: "caf", extension: ".caf", mime: "audio/x-caf", hints: ["caf"] },
  pcm: { demuxer: null, extension: ".pcm", mime: "audio/L16;rate=24000;channels=1", hints: [] },
};

export const audioExtension = (c: AudioContainer): string => AUDIO_FORMATS[c].extension;
export const audioMime = (c: AudioContainer): string => AUDIO_FORMATS[c].mime;

const KNOWN_HINTS = new Set(Object.values(AUDIO_FORMATS).flatMap((f) => f.hints));

/** Is `hint` a `format` value we recognize? (Anything else is rejected, never passed to ffmpeg.) */
export function isKnownFormatHint(hint: string): boolean {
  return KNOWN_HINTS.has(hint.toLowerCase());
}

/** Does a legacy `format` hint agree with the sniffed container? */
export function formatHintMatches(hint: string, container: AudioContainer): boolean {
  return AUDIO_FORMATS[container].hints.includes(hint.toLowerCase());
}

/** Identify the audio container from its first bytes. */
export function sniffContainer(buf: Uint8Array): AudioContainer {
  const ascii = (start: number, end: number) =>
    buf.length >= end ? String.fromCharCode(...buf.subarray(start, end)) : "";
  // Any RIFF header counts as WAV, even when damaged, so it is never mistaken
  // for raw PCM (the WAV path validates it strictly).
  if (ascii(0, 4) === "RIFF") return "wav";
  if (ascii(4, 8) === "ftyp") return "mp4";
  if (ascii(0, 4) === "OggS") return "ogg";
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3)
    return "webm";
  if (ascii(0, 5) === "#!AMR") return "amr";
  if (ascii(0, 4) === "fLaC") return "flac";
  if (ascii(0, 4) === "caff") return "caf";
  if (ascii(0, 3) === "ID3") return "mp3";
  if (buf.length >= 2 && buf[0] === 0xff) {
    // 12-bit sync word. ADTS has layer bits == 00; MPEG audio (mp3) has != 00.
    if ((buf[1] & 0xf6) === 0xf0) return "adts";
    if ((buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0) return "mp3";
  }
  return "pcm";
}

// ── base64 / PCM chunks ──────────────────────────────────────────────────────

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Strict standard-alphabet base64 with padding; optionally capped in length. */
export function isValidBase64(s: string, maxChars = Number.POSITIVE_INFINITY): boolean {
  return s.length > 0 && s.length <= maxChars && s.length % 4 === 0 && BASE64_RE.test(s);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  // Chunked: String.fromCharCode(...bigArray) overflows the call stack.
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const raw = atob(b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/**
 * Join base64 PCM chunks into one base64 PCM payload. Chunks that are not
 * valid base64 are skipped. Returns "" when nothing usable remains.
 */
export function concatPcmBase64(chunks: readonly string[]): string {
  let binary = "";
  for (const chunk of chunks) {
    try {
      binary += atob(chunk);
    } catch {
      /* skip corrupted chunk */
    }
  }
  return binary ? btoa(binary) : "";
}

/** base64 of a PCM16 WAV file → base64 of its raw PCM payload (throws if not 24 kHz mono PCM16). */
export function wavBase64ToPcmBase64(b64: string): string {
  return btoa(extractPcm16Wav(atob(b64)));
}

// ── WAV ──────────────────────────────────────────────────────────────────────

/** Validate RIFF/WAVE before extracting raw, little-endian PCM16.
 * Walk word-aligned chunks: iOS/ffmpeg headers are not necessarily 44 bytes.
 * Reject truncation, invalid fmt, compressed/float/stereo audio and wrong rates.
 */
export function extractPcm16Wav(binary: string, requiredRate = PCM_SAMPLE_RATE): string {
  const fail = () => {
    throw new Error(
      `Recording must be an intact PCM16 WAV (${requiredRate} Hz, mono). Compressed or damaged audio was not sent.`,
    );
  };
  const u16 = (o: number) =>
    binary.charCodeAt(o) | (binary.charCodeAt(o + 1) << 8);
  const u32 = (o: number) => (u16(o) | (u16(o + 2) << 16)) >>> 0;
  if (
    binary.length < 12 ||
    binary.slice(0, 4) !== "RIFF" ||
    binary.slice(8, 12) !== "WAVE"
  )
    return fail();
  const end = u32(4) + 8;
  if (end > binary.length || end < 12) return fail();
  let validFormat = false;
  let pcm: string | undefined;
  for (let offset = 12; offset + 8 <= end;) {
    const id = binary.slice(offset, offset + 4),
      size = u32(offset + 4),
      body = offset + 8;
    if (body + size > end) return fail();
    if (id === "fmt ") {
      if (
        size < 16 ||
        u16(body) !== 1 ||
        u16(body + 2) !== 1 ||
        u32(body + 4) !== requiredRate ||
        u32(body + 8) !== requiredRate * 2 ||
        u16(body + 12) !== 2 ||
        u16(body + 14) !== 16
      )
        return fail();
      validFormat = true;
    }
    if (id === "data") {
      if (pcm !== undefined || !size || size % 2) return fail();
      pcm = binary.slice(body, body + size);
    }
    offset = body + size + (size % 2);
  }
  if (!validFormat || !pcm) return fail();
  return pcm;
}
