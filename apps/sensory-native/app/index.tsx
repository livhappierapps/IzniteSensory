import { useCallback, useEffect, useRef, useState } from "react";
import {
  AppState,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Stack } from "expo-router";
import {
  getRecordingPermissionsAsync,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioStream,
  type AudioStreamBuffer,
} from "expo-audio";
import { File, Paths } from "expo-file-system";
import {
  CaptureController,
  DEFAULT_SAMPLE_RATE,
  encodePcmFrame,
  type AudioLevels,
  type CaptureServerMessage,
  type PcmFrame,
  type PermissionState,
} from "@iznite-sensory/capture";
import { colors, radius, space } from "@iznite-sensory/theme";
import { getCaptureWsUrl } from "../src/api";

type TransportMode = "idle" | "connecting" | "streaming" | "local-fallback";

const INITIAL_LEVELS: AudioLevels = {
  rms: 0,
  peak: 0,
  dbfs: -100,
  vu: 0,
  clipping: false,
};

function mapPermission(granted: boolean, status?: string): PermissionState {
  if (granted) return "granted";
  if (status === "denied") return "denied";
  return "undetermined";
}

// Foreground-only raw PCM16 capture screen. Pink is always paired with turquoise.
export default function CaptureScreen() {
  const [wsUrl, setWsUrl] = useState(() => getCaptureWsUrl());
  const [transport, setTransport] = useState<TransportMode>("idle");
  const [levels, setLevels] = useState<AudioLevels>(INITIAL_LEVELS);
  const [sampleRate, setSampleRate] = useState(DEFAULT_SAMPLE_RATE);
  const [framesSent, setFramesSent] = useState(0);
  const [framesAcked, setFramesAcked] = useState(0);
  const [bufferedSec, setBufferedSec] = useState(0);
  const [statusNote, setStatusNote] = useState("Ready — foreground raw PCM16 capture.");
  const [savedWavUri, setSavedWavUri] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const wsStartedRef = useRef(false);
  const fallbackRef = useRef(false);
  const isCapturingRef = useRef(false);
  const controllerRef = useRef<CaptureController | null>(null);

  const { stream, isStreaming } = useAudioStream({
    sampleRate: DEFAULT_SAMPLE_RATE,
    channels: 1,
    encoding: "int16",
    onBuffer: (buf: AudioStreamBuffer) => {
      controllerRef.current?.pushBuffer({
        data: buf.data,
        sampleRate: buf.sampleRate,
        channels: buf.channels,
        encoding: "int16",
        timestampMs: Date.now(),
      });
    },
  });

  const closeSocket = useCallback((sendStop: boolean) => {
    const ws = wsRef.current;
    wsRef.current = null;
    wsStartedRef.current = false;
    if (!ws) return;
    try {
      if (sendStop && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "capture.stop" }));
      }
      ws.close();
    } catch {
      // ignore close errors
    }
  }, []);

  const saveLocalWav = useCallback(async (): Promise<string | null> => {
    const ctrl = controllerRef.current;
    if (!ctrl || ctrl.bufferedSamples === 0) return null;
    const wavBytes = ctrl.exportWav();
    const filename = `iznite-capture-${Date.now()}.wav`;
    const target = new File(Paths.document, filename);
    target.create({ overwrite: true, intermediates: true });
    await target.write(wavBytes);
    setSavedWavUri(target.uri);
    return target.uri;
  }, []);

  const handleFrame = useCallback((frame: PcmFrame) => {
    setSampleRate(frame.sampleRate);
    setLevels(frame.levels);
    setFramesSent(frame.seq + 1);
    const ctrl = controllerRef.current;
    if (ctrl) setBufferedSec(ctrl.bufferedSeconds);

    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || fallbackRef.current) return;

    if (!wsStartedRef.current) {
      wsStartedRef.current = true;
      ws.send(
        JSON.stringify({
          type: "capture.start",
          sampleRate: frame.sampleRate,
          channels: 1,
          encoding: "pcm_s16le",
        }),
      );
    }

    const packet = encodePcmFrame({
      seq: frame.seq,
      sampleRate: frame.sampleRate,
      channels: 1,
      pcmBytes: frame.pcmBytes,
    });
    ws.send(packet);
  }, []);

  if (!controllerRef.current) {
    controllerRef.current = new CaptureController({
      sampleRate: DEFAULT_SAMPLE_RATE,
      ringBufferSeconds: 30,
      permissions: {
        getPermission: async () => {
          const p = await getRecordingPermissionsAsync();
          return mapPermission(p.granted, p.status);
        },
        requestPermission: async () => {
          const p = await requestRecordingPermissionsAsync();
          return mapPermission(p.granted, p.status);
        },
      },
      source: {
        start: async () => {
          await setAudioModeAsync({
            allowsRecording: true,
            playsInSilentMode: true,
            shouldPlayInBackground: false,
            allowsBackgroundRecording: false,
          });
          await stream.start();
        },
        stop: () => {
          stream.stop();
        },
      },
      onFrame: handleFrame,
    });
  }

  const stopCapture = useCallback(
    async (reason?: string) => {
      if (!isCapturingRef.current) return;
      isCapturingRef.current = false;

      const wasFallback = fallbackRef.current;
      await controllerRef.current?.stop();
      closeSocket(!wasFallback);
      setTransport("idle");
      setLevels(INITIAL_LEVELS);

      if (wasFallback) {
        try {
          const uri = await saveLocalWav();
          setStatusNote(
            uri
              ? `Stopped (local fallback). Saved WAV to ${uri}`
              : reason ?? "Stopped (local fallback, no samples captured).",
          );
        } catch (err) {
          setStatusNote(
            `Stopped, but local WAV save failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        setStatusNote(reason ?? "Capture stopped and server WAV finalized.");
      }
    },
    [closeSocket, saveLocalWav],
  );

  const startCapture = useCallback(async () => {
    if (isCapturingRef.current) return;
    setSavedWavUri(null);
    setFramesSent(0);
    setFramesAcked(0);
    setBufferedSec(0);
    fallbackRef.current = false;
    wsStartedRef.current = false;
    setTransport("connecting");
    setStatusNote("Connecting to engine WebSocket…");

    const ws = new WebSocket(wsUrl.trim());
    wsRef.current = ws;

    ws.onopen = () => {
      if (wsRef.current !== ws) return;
      fallbackRef.current = false;
      setTransport("streaming");
      setStatusNote("Streaming raw PCM16 frames to engine.");
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as CaptureServerMessage;
        if (msg.type === "capture.ack") {
          setFramesAcked(msg.receivedFrames);
        } else if (msg.type === "capture.finalized") {
          setStatusNote(
            `Engine saved ${msg.wavFileName} (${msg.durationSeconds}s, ${msg.totalFrames} frames).`,
          );
        } else if (msg.type === "capture.error") {
          setStatusNote(`Engine error (${msg.code}): ${msg.message}`);
        }
      } catch {
        // ignore non-JSON frames
      }
    };

    ws.onerror = () => {
      if (!isCapturingRef.current) return;
      fallbackRef.current = true;
      setTransport("local-fallback");
      setStatusNote("Engine WS unreachable — capturing to local WAV fallback.");
    };

    ws.onclose = () => {
      if (!isCapturingRef.current) return;
      fallbackRef.current = true;
      setTransport("local-fallback");
      setStatusNote("Engine WS closed — continuing in local WAV fallback.");
    };

    try {
      isCapturingRef.current = true;
      await controllerRef.current?.start();
    } catch (err) {
      isCapturingRef.current = false;
      closeSocket(false);
      setTransport("idle");
      setStatusNote(err instanceof Error ? err.message : "Failed to start capture.");
    }
  }, [closeSocket, wsUrl]);

  // Foreground-only enforcement: stop capture immediately if app leaves active state.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (nextState) => {
      if (nextState !== "active" && isCapturingRef.current) {
        void stopCapture("Capture stopped automatically (foreground-only mode).");
      }
    });
    return () => {
      sub.remove();
      if (isCapturingRef.current) {
        void stopCapture();
      }
    };
  }, [stopCapture]);

  const vuPercent = Math.round(levels.vu * 100);
  const capturing = isStreaming || transport === "streaming" || transport === "local-fallback";

  return (
    <ScrollView contentContainerStyle={styles.root}>
      <Stack.Screen options={{ title: "Iznite Sensory — Capture" }} />

      <View style={styles.headerRow}>
        <Text style={styles.title}>Raw PCM16 Capture</Text>
        <View
          style={[
            styles.badge,
            transport === "streaming"
              ? styles.badgeLive
              : transport === "local-fallback"
                ? styles.badgeFallback
                : styles.badgeIdle,
          ]}
        >
          <Text style={styles.badgeText}>{transport.toUpperCase()}</Text>
        </View>
      </View>

      <Text style={styles.sub}>
        Foreground-only live mic stream ({sampleRate} Hz, 16-bit mono PCM).
      </Text>

      <View style={styles.card}>
        <Text style={styles.label}>Engine WebSocket URL</Text>
        <TextInput
          style={styles.input}
          value={wsUrl}
          onChangeText={setWsUrl}
          editable={!capturing}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder="ws://192.168.1.x:3000/api/capture-stream"
          placeholderTextColor={colors.textMuted}
        />
      </View>

      <View style={styles.card}>
        <View style={styles.meterHeader}>
          <Text style={styles.label}>VU / Level</Text>
          <Text style={[styles.meterDb, levels.clipping && styles.clippingText]}>
            {levels.dbfs.toFixed(1)} dBFS {levels.clipping ? "CLIP" : ""}
          </Text>
        </View>
        <View style={styles.meterTrack}>
          <View
            style={[
              styles.meterFill,
              { width: `${vuPercent}%` },
              levels.clipping ? styles.meterFillClip : styles.meterFillNormal,
            ]}
          />
        </View>
        <View style={styles.statsRow}>
          <Text style={styles.stat}>Frames: {framesSent}</Text>
          <Text style={styles.stat}>Acked: {framesAcked}</Text>
          <Text style={styles.stat}>Buffer: {bufferedSec.toFixed(1)}s</Text>
        </View>
      </View>

      <Pressable
        style={[styles.primaryBtn, capturing ? styles.stopBtn : styles.startBtn]}
        onPress={() => void (capturing ? stopCapture() : startCapture())}
      >
        <Text style={styles.primaryBtnText}>
          {capturing ? "Stop Capture" : "Start Live Capture"}
        </Text>
      </Pressable>

      <Pressable
        style={[styles.secondaryBtn, (capturing || bufferedSec === 0) && styles.btnDisabled]}
        disabled={capturing || bufferedSec === 0}
        onPress={async () => {
          try {
            const uri = await saveLocalWav();
            if (uri) setStatusNote(`Saved local WAV: ${uri}`);
          } catch (err) {
            setStatusNote(`WAV save failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }}
      >
        <Text style={styles.secondaryBtnText}>Save Buffered Audio as Local WAV</Text>
      </Pressable>

      <View style={styles.card}>
        <Text style={styles.label}>Status</Text>
        <Text style={styles.statusText}>{statusNote}</Text>
        {savedWavUri ? <Text style={styles.uriText}>{savedWavUri}</Text> : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: {
    flexGrow: 1,
    backgroundColor: colors.background,
    padding: space.lg,
    gap: space.md,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  title: { color: colors.text, fontSize: 24, fontWeight: "700" },
  sub: { color: colors.textMuted, fontSize: 13 },
  badge: {
    paddingHorizontal: space.sm,
    paddingVertical: space.xs,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  badgeIdle: { borderColor: colors.textMuted },
  badgeLive: { borderColor: colors.turquoise },
  badgeFallback: { borderColor: colors.gold },
  badgeText: { color: colors.text, fontSize: 11, fontWeight: "700" },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: space.md,
    borderWidth: 1,
    borderColor: colors.surfaceRaised,
    gap: space.sm,
  },
  label: { color: colors.textMuted, fontSize: 12, fontWeight: "600", textTransform: "uppercase" },
  input: {
    backgroundColor: colors.background,
    color: colors.text,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.turquoise,
    paddingHorizontal: space.sm,
    paddingVertical: space.sm,
    fontSize: 13,
  },
  meterHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  meterDb: { color: colors.turquoise, fontSize: 13, fontWeight: "700" },
  clippingText: { color: colors.neonPink },
  meterTrack: {
    height: 14,
    backgroundColor: colors.background,
    borderRadius: radius.pill,
    overflow: "hidden",
    borderWidth: 1,
    borderColor: colors.surfaceRaised,
  },
  meterFill: { height: "100%", borderRadius: radius.pill },
  meterFillNormal: { backgroundColor: colors.turquoise },
  meterFillClip: { backgroundColor: colors.neonPink },
  statsRow: { flexDirection: "row", justifyContent: "space-between" },
  stat: { color: colors.textMuted, fontSize: 12 },
  primaryBtn: {
    paddingVertical: space.md,
    borderRadius: radius.md,
    alignItems: "center",
    borderWidth: 2,
  },
  startBtn: { backgroundColor: colors.surfaceRaised, borderColor: colors.turquoise },
  stopBtn: { backgroundColor: colors.surfaceRaised, borderColor: colors.neonPink },
  primaryBtnText: { color: colors.text, fontSize: 16, fontWeight: "700" },
  secondaryBtn: {
    paddingVertical: space.sm,
    borderRadius: radius.md,
    alignItems: "center",
    borderWidth: 1,
    borderColor: colors.gold,
  },
  btnDisabled: { opacity: 0.45 },
  secondaryBtnText: { color: colors.gold, fontSize: 14, fontWeight: "600" },
  statusText: { color: colors.text, fontSize: 13 },
  uriText: { color: colors.turquoise, fontSize: 11 },
});
