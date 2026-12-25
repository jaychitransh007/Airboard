import { useEffect, useState } from "react";
import type {
  CameraStatus,
  ObjectGestureState,
  VoiceGateUi,
} from "../engine/boardTypes";
import type { UndoSource } from "../history/boardHistory";
import type { MicrophoneStatus } from "../microphoneStatus";
import { VOICE_DISCLOSURE } from "../voiceDisclosure";

export type BoardNoticesProps = {
  airoNotice: { id: number; tone: "warning" | "question" | "info"; detail: string } | null;
  /** What Airo is hearing right now, or "" when nobody is talking to it. */
  heardSpeech: string;
  undoToast: { id: number; detail: string } | null;
  undoLastAction: (source?: UndoSource) => void;
  voiceGate: VoiceGateUi | null;
  microphone: MicrophoneStatus;
  cameraStatus: CameraStatus;
  objectGestureState: ObjectGestureState;
  handCue: { id: number; text: string; x: number; y: number; tone: "info" | "warning" } | null;
  onboardingVisible: boolean;
  finishOnboarding: () => void;
};

/** The words on screen go away this long after the last one, whatever happens. */
const HEARD_SPEECH_VISIBLE_MS = 4_000;
/** The words, or "" once they have been up long enough. */
function useRecentSpeech(text: string): string {
  const [faded, setFaded] = useState("");
  useEffect(() => {
    setFaded("");
    const timer = window.setTimeout(() => setFaded(text), HEARD_SPEECH_VISIBLE_MS);
    return () => window.clearTimeout(timer);
  }, [text]);
  return text === faded ? "" : text;
}

/**
 * The command Airo hears while it is being spoken, so that a misheard name is
 * seen at once. Hidden from screen readers: it repeats the person's own words.
 * When there is not enough room, the latest words are the ones that show.
 */
function HeardWords({ text }: { text: string }) {
  return (
    <span className="heard-words" aria-hidden="true" data-testid="heard-speech">
      <span>{text}</span>
    </span>
  );
}

/** What the open-palm hint says while Airo can't hear. */
function unheardReason({ kind }: MicrophoneStatus): string {
  if (kind === "muted") return "Airo is muted";
  if (kind === "silenced") return "your computer's microphone is muted";
  if (kind === "starting" || kind === "reconnecting") return "one moment, Airo's voice is starting";
  return kind === "held" ? "click the board so Airo can hear you" : "Airo's voice is off";
}

/** Voice works here, or is about to: worth suggesting to a newcomer. */
function voiceWorks({ kind }: MicrophoneStatus): boolean {
  return ["listening", "starting", "reconnecting", "held", "silenced", "paused", "other-tab"].includes(kind);
}

/**
 * The on-board notices over the canvas: Airo's notice, the undo toast, the
 * voice and hand pills, the hand cue and the first-run card.
 */
export function BoardNotices({
  airoNotice,
  heardSpeech,
  undoToast,
  undoLastAction,
  voiceGate,
  microphone,
  cameraStatus,
  objectGestureState,
  handCue,
  onboardingVisible,
  finishOnboarding,
}: BoardNoticesProps) {
  const heardWords = useRecentSpeech(heardSpeech);
  const hears = microphone.kind === "listening";
  return (
    <>
      {airoNotice ? (
        <div
          className={`airo-notice ${airoNotice.tone}`}
          role="status"
          aria-live="polite"
          data-testid="airo-notice"
        >
          <span aria-hidden="true">{{ question: "?", warning: "!", info: "✓" }[airoNotice.tone]}</span>
          <span className="airo-notice-detail">{airoNotice.detail}</span>
        </div>
      ) : null}
      {heardWords && !voiceGate ? (
        <div className="heard-speech-pill">
          <HeardWords text={heardWords} />
        </div>
      ) : null}
      {undoToast ? (
        <div className="undo-toast" role="status" aria-live="polite" data-testid="undo-toast">
          <span className="undo-toast-detail">{undoToast.detail}</span>
          <button type="button" onClick={() => undoLastAction("toast")}>
            Undo
          </button>
        </div>
      ) : null}
      {voiceGate ? (
        <div
          className={`voice-gate-pill ${hears ? "armed" : "unarmed"}`}
          role="status"
          data-testid="voice-gate-pill"
        >
          <span className="voice-gate-dot" aria-hidden="true" />
          {/* The words take the hint's place, so nothing else covers them. */}
          {heardWords ? <HeardWords text={heardWords} /> : null}
          <span className={heardWords ? "sr-only" : ""}>
            {voiceGate.mode === "ptt"
              ? hears
                ? "Listening — speak a board command"
                : `Open palm detected — ${unheardReason(microphone)}`
              : hears
                ? `Editing “${voiceGate.label}” — “rename to …”, “delete”, “connect to …”`
                : `Holding “${voiceGate.label}” — ${unheardReason(microphone)}`}
          </span>
        </div>
      ) : null}
      {cameraStatus === "active" &&
      objectGestureState !== "hover" &&
      objectGestureState !== "no target" ? (
        <div
          className={`object-gesture-pill ${voiceGate || heardWords ? "with-voice" : ""}`}
          role="status"
          aria-live="polite"
        >
          {objectGestureState === "placing"
            ? "Placement locked — move, then reopen"
            : objectGestureState === "erase"
              ? "Erase locked — sweep, then reopen"
              : "Move locked — move, then reopen"}
        </div>
      ) : null}
      {handCue ? (
        <div
          key={handCue.id}
          className={`hand-cue ${handCue.tone}`}
          role="status"
          aria-live="polite"
          data-testid="hand-cue"
          style={{ left: handCue.x, top: handCue.y }}
        >
          {handCue.text}
        </div>
      ) : null}
      {onboardingVisible ? (
        // A corner card, not a dialog: the board stays usable behind it,
        // and it closes by itself after the first change.
        <aside className="onboarding-overlay" aria-label="Build by talking and pointing">
          <div className="onboarding-card">
            <h2>Build by talking and pointing</h2>
            <ol className="onboarding-commands">
              {voiceWorks(microphone) ? (
                <>
                  <li>Say <code>Airo, add a user</code>, or hold an open palm still and speak.</li>
                  <li>
                    Describe a flow: <code>Airo, users sign in through the auth service, which checks the user database</code>.
                  </li>
                </>
              ) : (
                <>
                  <li>Click <strong>✦ Airo</strong> at the right edge, then type <code>add a user</code>.</li>
                  <li>
                    Describe a flow: <code>users sign in through the auth service, which checks the user database</code>.
                  </li>
                </>
              )}
              <li>Close your hand over a shape to move it; open it to drop.</li>
              <li>
                {voiceWorks(microphone)
                  ? <>Changes apply at once. Say <code>Airo, undo</code> to take one back.</>
                  : "Changes apply at once. The arrow at the bottom left takes one back."}
              </li>
            </ol>
            {voiceWorks(microphone) ? (
              <p className="onboarding-listening">
                <strong>Airo listens while a board is open.</strong> {VOICE_DISCLOSURE} Mute it any
                time with the microphone button at the top.
              </p>
            ) : null}
            <p className="onboarding-aside">
              This card closes after your first change.{" "}
              <a href="/help/using-the-board/gestures" target="_blank" rel="noreferrer">
                All camera gestures
              </a>
            </p>
            <button type="button" className="secondary" onClick={finishOnboarding}>
              Got it
            </button>
          </div>
        </aside>
      ) : null}
    </>
  );
}
