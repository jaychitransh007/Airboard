import { blockedMediaHelp } from "./mediaPermissionHelp.ts";
import type { MediaPermissionState } from "./mediaPermissionPreference.ts";
import { VOICE_DISCLOSURE } from "./voiceDisclosure.ts";

/** The voice session as the board sees it. A planned stream change is not a reconnect. */
export type VoiceLink = "off" | "starting" | "listening" | "reconnecting";

/** Why voice went off by itself. */
export type VoiceEnd = {
  why: "paused" | "other-tab" | "failed";
  /** Using the board, or an open palm, is enough to bring voice back. */
  wakeable: boolean;
  /** What went wrong, in words for the person. */
  message?: string;
  /** The microphone itself is the problem, not the connection. */
  microphone?: boolean;
};

/** What a click on the microphone button does. */
export type MicrophoneAction = "mute" | "unmute" | "start" | "start-audio" | "explain";

export type MicrophoneStatus = {
  kind:
    | "listening"
    | "starting"
    | "reconnecting"
    | "held"
    | "silenced"
    | "muted"
    | "paused"
    | "other-tab"
    | "failed"
    | "declined"
    | "blocked"
    | "off";
  /** On the button. */
  label: string;
  /** The whole story, in a sentence or two. */
  detail: string;
  action: MicrophoneAction;
};

const TYPING_STILL_WORKS = "You can still type commands.";
export const INPUT_MUTED_MESSAGE = `Airo can't hear you: the microphone is muted on your computer. Turn it on with its key or switch, or in your sound settings. ${TYPING_STILL_WORKS}`;
export const NOT_STARTED_MESSAGE = `Airo isn't listening. Click the microphone button to start its voice. ${TYPING_STILL_WORKS}`;
export const NO_MICROPHONE_MESSAGE = `Airo can't hear you: no microphone was found. Plug one in or turn one on. ${TYPING_STILL_WORKS}`;

/**
 * The one answer to "can Airo hear me, and if not, why?". The microphone
 * button, the Airo panel, the open-palm hint and the first-run card all read
 * it, so none of them can claim to listen when nothing is heard.
 */
export function microphoneStatus(input: {
  /** Voice can't run on this board at all: an admin, a preference, or no sign-in. */
  offReason: string | null;
  muted: boolean;
  /** Voice settings from the API: still loading, usable, or not. */
  service: "loading" | "ready" | "unavailable";
  link: VoiceLink;
  /** The browser is holding the microphone's sound back until a click. */
  audioHeld: boolean;
  /** The computer has muted the microphone, so only silence arrives. */
  inputMuted: boolean;
  permission: MediaPermissionState;
  cameraPermission: MediaPermissionState;
  /** The browser asked, and the answer was not yes. */
  declined: boolean;
  end: VoiceEnd | null;
  userAgent: string;
}): MicrophoneStatus {
  if (input.offReason) {
    return {
      kind: "off",
      label: "Voice off",
      detail: `Airo's voice is off: ${input.offReason} ${TYPING_STILL_WORKS}`,
      action: "explain",
    };
  }
  if (input.muted) {
    return {
      kind: "muted",
      label: "Muted",
      detail: "Airo is muted and hears nothing. Click the microphone button to unmute.",
      action: "unmute",
    };
  }
  if (input.link !== "off") {
    if (input.audioHeld) {
      return {
        kind: "held",
        label: "Click to talk",
        detail: "Airo can't hear you yet. Click anywhere on the board to start the microphone.",
        action: "start-audio",
      };
    }
    if (input.inputMuted) {
      return { kind: "silenced", label: "Mic is off", detail: INPUT_MUTED_MESSAGE, action: "mute" };
    }
    if (input.link === "listening") {
      return {
        kind: "listening",
        label: "Listening",
        detail: `Airo is listening, and acts when you say “Airo”. ${VOICE_DISCLOSURE} Click to mute.`,
        action: "mute",
      };
    }
    return input.link === "reconnecting"
      ? {
          kind: "reconnecting",
          label: "Reconnecting…",
          detail: `Airo can't hear you right now, and is reconnecting. ${TYPING_STILL_WORKS}`,
          action: "mute",
        }
      : {
          kind: "starting",
          label: "Starting…",
          detail: "Airo's voice is starting. If your browser asks, allow the microphone.",
          action: "mute",
        };
  }
  if (input.permission === "denied") {
    return {
      kind: "blocked",
      label: "Mic blocked",
      detail: blockedMediaHelp(
        input.cameraPermission === "denied" ? "camera and microphone" : "microphone",
        input.userAgent,
      ),
      action: "explain",
    };
  }
  if (input.service === "unavailable") {
    return {
      kind: "off",
      label: "Voice off",
      detail: `Airo's voice isn't available right now. ${TYPING_STILL_WORKS}`,
      action: "explain",
    };
  }
  if (input.declined) {
    return {
      kind: "declined",
      label: "Allow mic",
      detail: `Your browser didn't allow the microphone. Click the microphone button to be asked again. ${TYPING_STILL_WORKS}`,
      action: "start",
    };
  }
  if (input.end) {
    const { why, message } = input.end;
    return {
      kind: why,
      label: { paused: "Paused", "other-tab": "In another tab", failed: "Not listening" }[why],
      detail:
        message ??
        {
          paused: "Airo's voice paused after a long quiet stretch. Click the board, or hold an open palm, to wake it.",
          "other-tab": "Airo is listening in your other Airboard tab. Click this board to move it here.",
          failed: VOICE_FAILED,
        }[why],
      action: "start",
    };
  }
  return {
    kind: "starting",
    label: "Starting…",
    detail: "Airo's voice is starting. If your browser asks, allow the microphone.",
    action: "mute",
  };
}

const VOICE_FAILED = `Airo's voice stopped working. Click the microphone button to try again. ${TYPING_STILL_WORKS}`;

/** Faults whose own message is written for the person at the board. */
const EXPLAINED_VOICE_FAULTS = new Set([
  "MICROPHONE_UNAVAILABLE",
  "TRANSCRIPTION_RECONNECT_FAILED",
  "TRANSCRIPTION_PROFILE_LIMIT",
  "TRANSCRIPTION_CAPACITY_REACHED",
  "DAILY_VOICE_LIMIT",
  "SERVICE_VOICE_LIMIT",
  "ACTIVE_ENTITLEMENT_REQUIRED",
  "VOICE_DISABLED_BY_ADMIN",
  "AUTHORIZATION_UNAVAILABLE",
  "POLICY_UNAVAILABLE",
]);

/** What to say when voice ends with a fault; the rest speak to developers. */
export function voiceFaultMessage(message: string, code: string | undefined): string {
  return code && EXPLAINED_VOICE_FAULTS.has(code) ? message : VOICE_FAILED;
}
