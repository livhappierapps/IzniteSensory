import { afterEach, describe, expect, it, vi } from "vitest";
import { signIn } from "./api";
import {
  captureButton,
  openLink,
  saveButton,
  signInButton,
  type TransportMode,
} from "./buttons";

const MODES: TransportMode[] = [
  "idle", "starting", "connecting", "streaming", "saving", "local-fallback",
];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("buttons", () => {
  it("always explains a disabled button", () => {
    const states = MODES.flatMap((mode) => [
      captureButton(mode, true),
      captureButton(mode, false),
      saveButton(mode, 0, false),
      saveButton(mode, 5, false),
      saveButton(mode, 5, true),
    ]).concat(signInButton("", false), signInButton(" ", false), signInButton("x", true));
    for (const state of states) expect(Boolean(state.hint)).toBe(state.disabled);
  });

  it("enables each button when its action is possible", () => {
    expect(captureButton("idle", true)).toMatchObject({ label: "Start Live Capture", disabled: false });
    for (const mode of ["connecting", "streaming", "local-fallback"] as const) {
      expect(captureButton(mode, true)).toMatchObject({ label: "Stop Capture", disabled: false });
    }
    expect(saveButton("idle", 5, false).disabled).toBe(false);
    expect(signInButton("pass", false).disabled).toBe(false);
  });

  it("reports a link that will not open", async () => {
    expect(await openLink("https://x.test", async () => true)).toBeNull();
    expect(await openLink("https://x.test", () => Promise.reject(new Error("no browser")))).toContain(
      "https://x.test",
    );
  });
});

describe("signIn when the engine is unreachable", () => {
  it("reports a network failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Network request failed")));
    await expect(signIn("pass")).rejects.toThrow("Could not reach the engine");
  });

  it("gives up instead of waiting forever", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    ));
    const result = expect(signIn("pass")).rejects.toThrow("Could not reach the engine");
    await vi.advanceTimersByTimeAsync(90_000);
    await result;
  });
});
