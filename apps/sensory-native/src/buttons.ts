/**
 * What each button on the capture screen says and does in every state.
 * Rule: a button either acts or shows why it can't, so every disabled state
 * must have a hint.
 */

export type TransportMode =
  | "idle"
  | "starting"
  | "connecting"
  | "streaming"
  | "saving"
  | "local-fallback";

export interface ButtonState {
  label: string;
  disabled: boolean;
  hint: string | null;
}

export function captureButton(transport: TransportMode, signedIn: boolean): ButtonState {
  switch (transport) {
    case "starting":
      return { label: "Starting…", disabled: true, hint: "Waiting for the microphone." };
    case "saving":
      return { label: "Saving…", disabled: true, hint: "Waiting for the save to finish." };
    case "idle":
      return signedIn
        ? { label: "Start Live Capture", disabled: false, hint: null }
        : { label: "Start Live Capture", disabled: true, hint: "Sign in first to start a capture." };
    default:
      return { label: "Stop Capture", disabled: false, hint: null };
  }
}

export function saveButton(
  transport: TransportMode,
  bufferedSeconds: number,
  saving: boolean,
): ButtonState {
  const label = "Save Last 30 Seconds on This Phone";
  if (saving) return { label: "Saving…", disabled: true, hint: "Writing the file." };
  if (transport !== "idle") {
    return { label, disabled: true, hint: "Available after the capture stops." };
  }
  if (bufferedSeconds <= 0) {
    return { label, disabled: true, hint: "Nothing to save yet. Make a capture first." };
  }
  return { label, disabled: false, hint: null };
}

export function signInButton(credential: string, signingIn: boolean): ButtonState {
  if (signingIn) {
    return { label: "Signing in…", disabled: true, hint: "A sleeping engine can take a minute." };
  }
  return credential.trim()
    ? { label: "Sign in", disabled: false, hint: null }
    : { label: "Sign in", disabled: true, hint: "Enter your owner pass or session ID first." };
}

/** Open a link. Returns a message to show if it could not be opened. */
export async function openLink(
  url: string,
  open: (url: string) => Promise<unknown>,
): Promise<string | null> {
  try {
    await open(url);
    return null;
  } catch {
    return `Couldn't open the link. Visit ${url} in your browser.`;
  }
}
