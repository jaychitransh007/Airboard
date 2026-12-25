import { useCallback, useEffect, useRef, useState } from "react";

const STORAGE_KEY = "airboard.microphone.v1";

function readMuted(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "muted";
  } catch {
    return false;
  }
}

/**
 * Whether the person muted Airo. It holds for every board in this browser and
 * after a reload, so nothing listens again until they say so. `onChange` runs
 * when another tab changes it.
 */
export function useMicrophoneMute(onChange: (muted: boolean) => void): {
  muted: boolean;
  /** The current answer, for callbacks and for code that runs before a render. */
  isMuted: () => boolean;
  setMuted: (muted: boolean) => void;
} {
  // The server renders without storage; the first effect corrects it.
  const [muted, setMutedState] = useState(false);
  const mutedRef = useRef<boolean | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const isMuted = useCallback(() => (mutedRef.current ??= readMuted()), []);
  const apply = useCallback((next: boolean) => {
    mutedRef.current = next;
    setMutedState(next);
  }, []);
  const setMuted = useCallback(
    (next: boolean) => {
      apply(next);
      try {
        if (next) window.localStorage.setItem(STORAGE_KEY, "muted");
        else window.localStorage.removeItem(STORAGE_KEY);
      } catch {
        // Storage can be unavailable; mute still holds in this tab.
      }
    },
    [apply],
  );

  useEffect(() => {
    apply(isMuted());
    const onStorage = (event: StorageEvent) => {
      // A null key means all of storage was cleared.
      if (event.key !== STORAGE_KEY && event.key !== null) return;
      const next = readMuted();
      if (next === mutedRef.current) return;
      apply(next);
      onChangeRef.current(next);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [apply, isMuted]);

  return { muted, isMuted, setMuted };
}

const MICROPHONE = String.raw`(?:the\s+|your\s+|my\s+)?(?:mic|mike|microphone)`;
const LEAD_IN = String.raw`(?:please\s+|(?:can|could|would)\s+you\s+(?:please\s+)?)?`;
const MUTE_PATTERN = new RegExp(
  String.raw`^${LEAD_IN}(?:mute(?:\s+(?:yourself|airo|${MICROPHONE}))?|stop\s+listening|turn\s+(?:off\s+${MICROPHONE}|${MICROPHONE}\s+off))(?:\s+please)?$`,
  "iu",
);
const UNMUTE_PATTERN = new RegExp(
  String.raw`^${LEAD_IN}(?:unmute(?:\s+(?:yourself|airo|${MICROPHONE}))?|start\s+listening|turn\s+(?:on\s+${MICROPHONE}|${MICROPHONE}\s+on))(?:\s+please)?$`,
  "iu",
);

/** A whole command that mutes or unmutes Airo, or null. Never part of a longer one. */
export function microphoneCommand(command: string): "mute" | "unmute" | null {
  const text = command.replace(/^[\s,.:;!?]+|[\s,.:;!?]+$/gu, "");
  if (MUTE_PATTERN.test(text)) return "mute";
  return UNMUTE_PATTERN.test(text) ? "unmute" : null;
}
