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
import { useKeepAwake } from "expo-keep-awake";
import {
  CaptureController,
  DEFAULT_SAMPLE_RATE,
  type AudioLevels,
  type PcmFrame,
  type PermissionState,
} from "@iznite-sensory/capture";
import { colors, radius, space } from "@iznite-sensory/theme";
import { API_URL, getCaptureWsUrl, signIn } from "../src/api";
import { captureButton, saveButton, signInButton, type TransportMode } from "../src/buttons";
import { CaptureClient, type CaptureOutcome } from "../src/captureClient";
import { MoreApps } from "../src/MoreApps";

const SESSION_ERRORS = new Set(["session_required", "invalid_session", "session_expired"]);

/** Keeps the screen on while mounted: capture stops when the screen locks. */
function KeepAwake() {
  useKeepAwake();
  return null;
}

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
  // Kept in memory only, so closing the app signs out.
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [credential, setCredential] = useState("");
  const [signingIn, setSigningIn] = useState(false);
  const [savingLocal, setSavingLocal] = useState(false);
  const [captureId, setCaptureId] = useState<string | null>(null);
  const [listeners, setListeners] = useState(0);
  const [transport, setTransport] = useState<TransportMode>("idle");
  const [levels, setLevels] = useState<AudioLevels>(INITIAL_LEVELS);
  const [sampleRate, setSampleRate] = useState(DEFAULT_SAMPLE_RATE);
  const [framesSent, setFramesSent] = useState(0);
  const [framesAcked, setFramesAcked] = useState(0);
  const [bufferedSec, setBufferedSec] = useState(0);
  const [statusNote, setStatusNote] = useState("Sign in to start.");
  const [savedWavUri, setSavedWavUri] = useState<string | null>(null);

  const clientRef = useRef<CaptureClient | null>(null);
  const busyRef = useRef(false);
  const isCapturingRef = useRef(false);
  const controllerRef = useRef<CaptureController | null>(null);

  const { stream } = useAudioStream({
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

    clientRef.current?.send(frame);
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

  const saveFallback = useCallback(
    async (why: string) => {
      try {
        const uri = await saveLocalWav();
        setStatusNote(
          uri ? `${why} The last 30 seconds are saved on this phone.` : `${why} No audio was saved.`,
        );
      } catch {
        setStatusNote(`${why} Saving on this phone failed too.`);
      }
    },
    [saveLocalWav],
  );

  const stopCapture = useCallback(
    async (reason = "") => {
      if (!isCapturingRef.current) return;
      isCapturingRef.current = false;
      const client = clientRef.current;
      setTransport("saving");
      setStatusNote("Saving…");
      try {
        await controllerRef.current?.stop();
      } catch {
        // The audio already sent can still be saved.
      }
      const outcome: CaptureOutcome = client
        ? await client.finish()
        : { saved: false, code: "not_connected", message: "Not connected to the engine" };
      clientRef.current = null;
      setLevels(INITIAL_LEVELS);
      setListeners(0);
      if (outcome.saved) {
        setCaptureId(outcome.capture.captureId);
        setStatusNote(
          `${reason}Saved ${outcome.capture.durationSeconds}s (${outcome.capture.totalFrames} frames).`,
        );
      } else {
        await saveFallback(`${reason}${outcome.message}.`);
        if (SESSION_ERRORS.has(outcome.code)) setSessionId(null);
      }
      setTransport("idle");
      busyRef.current = false;
    },
    [saveFallback],
  );

  const startCapture = useCallback(async () => {
    if (busyRef.current || !sessionId) return;
    busyRef.current = true;
    setTransport("starting");
    setStatusNote("Starting…");
    setSavedWavUri(null);
    setCaptureId(null);
    setFramesSent(0);
    setFramesAcked(0);
    setBufferedSec(0);
    setListeners(0);

    const controller = controllerRef.current;
    try {
      // Ask first: the permission dialog takes the app out of the foreground,
      // which would otherwise count as leaving the app and stop the capture.
      if ((await controller?.ensurePermission()) !== "granted") {
        throw new Error(
          "Microphone access is off, so nothing was captured. Allow it for Iznite Sensory in your phone's Settings, then try again.",
        );
      }
      setTransport("connecting");
      setStatusNote("Connecting. A sleeping engine can take a minute; audio is kept meanwhile.");
      const client = new CaptureClient({
        url: getCaptureWsUrl(),
        sessionId,
        onStarted: (id) => {
          setCaptureId(id);
          if (!isCapturingRef.current) return;
          setTransport("streaming");
          setStatusNote("Live. Connected agents hear this as it happens.");
        },
        onAck: setFramesAcked,
        onListeners: setListeners,
        onEnd: (outcome) => {
          // Already stopping: stopCapture reports the outcome.
          if (clientRef.current !== client || !isCapturingRef.current) return;
          if (outcome.saved || SESSION_ERRORS.has(outcome.code)) {
            void stopCapture();
          } else {
            setListeners(0);
            setTransport("local-fallback");
            setStatusNote(`${outcome.message}. Keeping the last 30 seconds on this phone.`);
          }
        },
      });
      clientRef.current = client;
      isCapturingRef.current = true;
      await controller?.start();
      // Stop was pressed while the microphone was still opening.
      if (!isCapturingRef.current) await controller?.stop();
    } catch (err) {
      isCapturingRef.current = false;
      const client = clientRef.current;
      clientRef.current = null;
      void client?.finish(0);
      busyRef.current = false;
      setTransport("idle");
      setStatusNote(
        `Couldn't start: ${err instanceof Error ? err.message : "the microphone did not open."}`,
      );
    }
  }, [sessionId, stopCapture]);

  const saveBuffered = useCallback(async () => {
    setSavingLocal(true);
    try {
      setStatusNote(
        (await saveLocalWav())
          ? "Saved the last 30 seconds in this app's storage on this phone."
          : "There was no audio to save.",
      );
    } catch (err) {
      setStatusNote(`Couldn't save: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingLocal(false);
    }
  }, [saveLocalWav]);

  const submitCredential = useCallback(async () => {
    if (!credential.trim()) {
      setStatusNote("Enter your owner pass or session ID first.");
      return;
    }
    setSigningIn(true);
    setStatusNote("Signing in. A sleeping engine can take a minute.");
    try {
      setSessionId(await signIn(credential));
      setCredential("");
      setStatusNote("Ready.");
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : "Sign-in failed.");
    } finally {
      setSigningIn(false);
    }
  }, [credential]);

  // Foreground-only enforcement: stop capture immediately if app leaves active state.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (nextState) => {
      if (nextState !== "active" && isCapturingRef.current) {
        void stopCapture("Stopped because the app left the screen. ");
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
  const main = captureButton(transport, sessionId !== null);
  const save = saveButton(transport, bufferedSec, savingLocal);
  const login = signInButton(credential, signingIn);
  const capturing = !main.disabled && transport !== "idle";

  return (
    <ScrollView contentContainerStyle={styles.root}>
      <Stack.Screen options={{ title: "Iznite Sensory" }} />
      {capturing ? <KeepAwake /> : null}

      <View style={styles.headerRow}>
        <Text style={styles.title}>Live Capture</Text>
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
        Raw microphone audio ({sampleRate} Hz, 16-bit), sent live to your connected agents. Records
        only while this screen is open.
      </Text>

      <View style={styles.card}>
        <Text style={styles.label}>Status</Text>
        <Text style={styles.statusText}>{statusNote}</Text>
        {captureId ? <Text style={styles.uriText}>Capture ID: {captureId}</Text> : null}
        {savedWavUri ? <Text style={styles.uriText}>{savedWavUri}</Text> : null}
      </View>

      {sessionId ? null : (
        <View style={styles.card}>
          <Text style={styles.label}>Owner pass or session ID</Text>
          <TextInput
            style={styles.input}
            value={credential}
            onChangeText={setCredential}
            editable={!signingIn}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="Paste it here"
            placeholderTextColor={colors.textMuted}
            onSubmitEditing={() => void submitCredential()}
          />
          <Pressable
            style={[styles.secondaryBtn, login.disabled && styles.btnDisabled]}
            disabled={login.disabled}
            onPress={() => void submitCredential()}
          >
            <Text style={styles.secondaryBtnText}>{login.label}</Text>
          </Pressable>
          {login.hint ? <Text style={styles.stat}>{login.hint}</Text> : null}
          <Text style={styles.stat}>Engine: {API_URL}</Text>
        </View>
      )}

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
          <Text style={styles.stat}>Listening: {listeners}</Text>
        </View>
      </View>

      <Pressable
        style={[
          styles.primaryBtn,
          capturing ? styles.stopBtn : styles.startBtn,
          main.disabled && styles.btnDisabled,
        ]}
        disabled={main.disabled}
        onPress={() => void (capturing ? stopCapture() : startCapture())}
      >
        <Text style={styles.primaryBtnText}>{main.label}</Text>
      </Pressable>
      {main.hint ? <Text style={styles.stat}>{main.hint}</Text> : null}

      <Pressable
        style={[styles.secondaryBtn, save.disabled && styles.btnDisabled]}
        disabled={save.disabled}
        onPress={() => void saveBuffered()}
      >
        <Text style={styles.secondaryBtnText}>{save.label}</Text>
      </Pressable>
      {save.hint ? <Text style={styles.stat}>{save.hint}</Text> : null}

      <MoreApps />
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
