#!/usr/bin/env node
/**
 * Example AI listener. Waits for a capture, saves the live raw audio as a WAV,
 * then downloads the engine's WAV of the same capture. Needs Node 22+, nothing else.
 *
 *   ENGINE_URL=https://your-engine LISTEN_KEY=<bridge key or session ID> \
 *     node tools/ai-listener-example.mjs [output folder]
 *
 * It reconnects if the connection drops. Set ONCE=1 to exit after one capture.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const base = (process.env.ENGINE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const key = process.env.LISTEN_KEY;
const outDir = process.argv[2] ?? ".";
if (!key) {
  console.error("Set LISTEN_KEY to the bridge key or a session ID.");
  process.exit(1);
}
const headers = { Authorization: `Bearer ${key}` };
const FRAME_HEADER_BYTES = 16; // IZP1 header; everything after it is PCM16 LE mono

function wav(pcm, sampleRate) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

async function save(capture, chunks) {
  const live = Buffer.concat(chunks);
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, `${capture.captureId}.live.wav`), wav(live, capture.sampleRate));
  const res = await fetch(base + capture.audioUrl, { headers });
  if (!res.ok) throw new Error(`Download failed: ${res.status}`);
  const pulled = Buffer.from(await res.arrayBuffer());
  await writeFile(path.join(outDir, `${capture.captureId}.wav`), pulled);
  console.log(
    `saved ${capture.captureId}: live ${live.length} bytes, download ${pulled.length - 44} bytes, ` +
      `identical: ${pulled.subarray(44).equals(live)}`,
  );
}

function listen() {
  let following = null;
  let chunks = [];
  const ws = new WebSocket(base.replace(/^http/, "ws") + "/api/listen", { headers });
  ws.binaryType = "arraybuffer";
  ws.onopen = () => console.log("connected, waiting for audio");
  ws.onmessage = ({ data }) => {
    if (typeof data !== "string") {
      // Live audio: hand this buffer to your model instead of only saving it.
      chunks.push(Buffer.from(data, FRAME_HEADER_BYTES));
      return;
    }
    const msg = JSON.parse(data);
    if (msg.type === "listen.following") {
      following = msg.captureId;
      chunks = [];
      console.log("hearing", following);
    } else if (msg.type === "capture.stopped" && msg.capture.captureId === following) {
      save(msg.capture, chunks)
        .catch((err) => console.error(err.message))
        .finally(() => process.env.ONCE && process.exit());
    }
  };
  ws.onerror = () => {};
  ws.onclose = ({ code }) => {
    console.log(`disconnected (${code}), retrying in 5 s`);
    setTimeout(listen, 5000);
  };
}

listen();
