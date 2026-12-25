import {
  createHandDetector,
  type HandDetector,
  type HandTrackerFrame,
  type HandTrackerImage,
  type MediaPipeHandTrackerOptions,
} from "./mediapipe.ts";

/**
 * Hand detection in its own thread. Frames in, landmarks out: every gesture
 * decision stays on the page.
 */

export type HandTrackingRequest =
  | { type: "init"; options: Omit<MediaPipeHandTrackerOptions, "runtime"> }
  /** The frame is transferred: the worker owns it and closes it. */
  | { type: "frame"; image: VideoFrame | ImageBitmap; timestampMs: number };

export type HandTrackingReply =
  | { type: "ready" }
  | { type: "result"; frame: HandTrackerFrame }
  /** The detector is broken; the page ends this worker. */
  | { type: "error"; name: string; message: string };

/** The little of the worker's global that is used, because the types here are the page's. */
export type HandTrackingScope = {
  onmessage: ((event: { data: HandTrackingRequest }) => void) | null;
  postMessage(reply: HandTrackingReply): void;
};

export function serveHandTracking(
  scope: HandTrackingScope,
  openDetector: typeof createHandDetector = createHandDetector,
): void {
  let detector: HandDetector | null = null;

  const replyError = (error: unknown) => {
    scope.postMessage({
      type: "error",
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
    });
  };

  const detect = (image: HandTrackerImage & { close(): void }, timestampMs: number) => {
    try {
      if (!detector) throw new Error("A frame arrived before hand tracking was ready");
      scope.postMessage({ type: "result", frame: detector.detect(image, timestampMs) });
    } catch (error) {
      replyError(error);
    } finally {
      // An open VideoFrame holds one of the camera's few buffers.
      image.close();
    }
  };

  scope.onmessage = ({ data }) => {
    if (data.type === "frame") {
      detect(data.image, data.timestampMs);
      return;
    }
    openDetector(data.options).then((opened) => {
      detector = opened;
      scope.postMessage({ type: "ready" });
    }, replyError);
  };
}

// Node has no `self`, so tests can import this file and pass their own scope.
if (typeof self !== "undefined") serveHandTracking(self as unknown as HandTrackingScope);
