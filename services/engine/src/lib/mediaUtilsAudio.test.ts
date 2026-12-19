/** Tests for the shared audio module (lib/media-utils/src/audio.ts). */
import { describe, expect, it } from "vitest";
import {
  AUDIO_FORMATS,
  audioExtension,
  audioMime,
  base64ToBytes,
  bytesToBase64,
  concatPcmBase64,
  formatHintMatches,
  isKnownFormatHint,
  isValidBase64,
  sniffContainer,
  wavBase64ToPcmBase64,
  type AudioContainer,
} from "@iznite-sensory/audio-core";
import { planAudio, planAudioBase64, AudioFormatError } from "./audioFormat";

describe("sniffContainer (magic bytes, never file names)", () => {
  const b = (s: string, at = 0) => {
    const buf = Buffer.alloc(16);
    buf.write(s, at, "latin1");
    return buf;
  };
  it.each([
    [b("RIFF____WAVE"), "wav"],
    [b("RIFFbroken!!"), "wav"],
    [b("ftypM4A ", 4), "mp4"],
    [b("ftyp3gp4", 4), "mp4"],
    [b("OggS"), "ogg"],
    [Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0]), "webm"],
    [b("#!AMR\n"), "amr"],
    [b("fLaC"), "flac"],
    [b("caff"), "caf"],
    [b("ID3"), "mp3"],
    [Buffer.from([0xff, 0xf1, 0x50, 0x80]), "adts"],
    [Buffer.from([0xff, 0xfb, 0x90, 0x64]), "mp3"],
    [Buffer.from([1, 0, 2, 0]), "pcm"],
  ])("%#: identifies %s", (buf, expected) =>
    expect(sniffContainer(buf as Buffer)).toBe(expected),
  );
});

describe("format naming table (single source of truth)", () => {
  it("names every container once, honestly", () => {
    expect(audioExtension("mp4")).toBe(".m4a");
    expect(audioMime("mp4")).toBe("audio/mp4");
    expect(audioExtension("wav")).toBe(".wav");
    const exts = Object.values(AUDIO_FORMATS).map((f) => f.extension);
    expect(new Set(exts).size).toBe(exts.length);
  });
  it("only pcm has no ffmpeg demuxer", () => {
    for (const [c, f] of Object.entries(AUDIO_FORMATS))
      expect(f.demuxer === null).toBe(c === "pcm");
  });
  it.each(["wav", "PCM16", "m4a", "mp4", "3gp", "3gpp", "aac", "amr", "ogg", "opus", "webm", "mp3", "flac", "caf"])(
    "accepts legacy hint %s",
    (h) => expect(isKnownFormatHint(h)).toBe(true),
  );
  it.each(["../../evil", "", "exe", "wav; rm"])("rejects hint %j", (h) =>
    expect(isKnownFormatHint(h)).toBe(false),
  );
  it("compares hints against sniffed containers", () => {
    expect(formatHintMatches("m4a", "mp4")).toBe(true);
    expect(formatHintMatches("AAC", "adts")).toBe(true);
    expect(formatHintMatches("wav", "mp4")).toBe(false);
    expect(formatHintMatches("wav", "pcm" as AudioContainer)).toBe(false);
  });
});

describe("base64 helpers", () => {
  it("validates strictly", () => {
    expect(isValidBase64("AAAA")).toBe(true);
    expect(isValidBase64("AAA")).toBe(false);
    expect(isValidBase64("AA=A")).toBe(false);
    expect(isValidBase64("")).toBe(false);
    expect(isValidBase64("AAAA", 3)).toBe(false);
  });
  it("round-trips large buffers without blowing the stack", () => {
    const bytes = Uint8Array.from({ length: 300_000 }, (_, i) => i % 251);
    const b64 = bytesToBase64(bytes);
    expect(b64).toBe(Buffer.from(bytes).toString("base64"));
    expect(Array.from(base64ToBytes(b64).subarray(0, 5))).toEqual([0, 1, 2, 3, 4]);
    expect(base64ToBytes(b64).length).toBe(bytes.length);
  });
  it("concatenates PCM chunks and skips corrupt ones", () => {
    const a = Buffer.from([1, 0, 2, 0]).toString("base64");
    const b = Buffer.from([3, 0, 4, 0]).toString("base64");
    expect(concatPcmBase64([a, "%%%", b])).toBe(
      Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]).toString("base64"),
    );
    expect(concatPcmBase64([])).toBe("");
    expect(concatPcmBase64(["%%%"])).toBe("");
  });
  it("wavBase64ToPcmBase64 strips a valid WAV and rejects others", () => {
    const pcm = Buffer.from([1, 0, 2, 0]);
    const fmt = Buffer.alloc(24);
    fmt.write("fmt ");
    fmt.writeUInt32LE(16, 4);
    fmt.writeUInt16LE(1, 8);
    fmt.writeUInt16LE(1, 10);
    fmt.writeUInt32LE(24000, 12);
    fmt.writeUInt32LE(48000, 16);
    fmt.writeUInt16LE(2, 20);
    fmt.writeUInt16LE(16, 22);
    const data = Buffer.alloc(8);
    data.write("data");
    data.writeUInt32LE(pcm.length, 4);
    const head = Buffer.alloc(12);
    head.write("RIFF");
    head.writeUInt32LE(4 + fmt.length + data.length + pcm.length, 4);
    head.write("WAVE", 8);
    const wav = Buffer.concat([head, fmt, data, pcm]);
    expect(wavBase64ToPcmBase64(wav.toString("base64"))).toBe(pcm.toString("base64"));
    expect(() => wavBase64ToPcmBase64(Buffer.from("RIFFbroken!!").toString("base64"))).toThrow();
  });
});

describe("planAudio (server)", () => {
  it("plans raw PCM, rejects odd/empty, routes compressed to ffmpeg", () => {
    expect(planAudio(Buffer.from([1, 0, 2, 0]))).toMatchObject({ kind: "pcm", container: "pcm" });
    expect(() => planAudio(Buffer.from([1, 0, 2]))).toThrow(AudioFormatError);
    expect(() => planAudio(Buffer.alloc(0))).toThrow(AudioFormatError);
    const m4a = Buffer.alloc(32);
    m4a.write("ftypM4A ", 4);
    expect(planAudio(m4a)).toMatchObject({ kind: "transcode", container: "mp4" });
    // damaged RIFF is never treated as PCM
    expect(planAudio(Buffer.from("RIFFbroken!!"))).toMatchObject({ kind: "transcode", container: "wav" });
  });
  it("planAudioBase64 enforces validity and the size cap", () => {
    expect(() => planAudioBase64("not base64!", 1000)).toThrow(/Invalid or oversized/);
    expect(() => planAudioBase64("AAAAAAAA", 4)).toThrow(/Invalid or oversized/);
    expect(planAudioBase64("AAAAAAAA", 1000).kind).toBe("pcm");
  });
});
