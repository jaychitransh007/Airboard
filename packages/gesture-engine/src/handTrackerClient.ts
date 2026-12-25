import type { HandTrackingReply, HandTrackingRequest } from "./handTracking.worker.ts";
import {
  createHandDetector,
  type HandDetector,
  type HandTrackerFrame,
  type MediaPipeHandTrackerOptions,
} from "./mediapipe.ts";

export type HandTracker = {
  readonly mode: "worker" | "main";
  /**
   * Offers the newest video frame. False when it wasn't taken (busy, no frame
   * yet, closed). A busy tracker takes a newer frame by itself as soon as it is
   * free, so call this at the wanted rate and don't retry a false.
   */
  submit(video: HTMLVideoElement, timestampMs: number): boolean;
  close(): void;
};

export type HandTrackerCallbacks = {
  onResult(frame: HandTrackerFrame): void;
  /** At most once, and not before the first submit; the tracker is dead afterwards. */
  onError(error: unknown): void;
};

export type HandTrackerSettings = {
  /** False keeps detection on the main thread. */
  useWorker?: boolean;
  /** Test seam; production always starts the bundled worker. */
  createWorker?: () => Worker;
};

/** A first visit downloads about 11 MB before the worker is ready. */
const READY_TIMEOUT_SECONDS = 60;
const ANSWER_TIMEOUT_SECONDS = 5;

/** For the page's lifetime: each new try with a broken worker would turn the camera off and on. */
let workerFailed = false;

export async function createHandTracker(
  options: MediaPipeHandTrackerOptions,
  callbacks: HandTrackerCallbacks,
  settings: HandTrackerSettings = {},
): Promise<HandTracker> {
  const createWorker = settings.createWorker ?? (typeof Worker === "function" ? createBundledWorker : null);
  // MediaPipe draws each frame into an OffscreenCanvas when it has no page.
  if (settings.useWorker !== false && !workerFailed && createWorker && typeof OffscreenCanvas === "function") {
    try {
      return createWorkerTracker(await startWorker(createWorker, options), callbacks);
    } catch (error) {
      workerFailed = true;
      console.warn("Hand tracking runs on the main thread: its worker did not start.", error);
    }
  }
  return createMainThreadTracker(await createHandDetector(options), callbacks);
}

// The bundler finds the worker file by this exact expression.
function createBundledWorker(): Worker {
  return new Worker(new URL("./handTracking.worker.ts", import.meta.url), { type: "module" });
}

/** Resolves once the worker has loaded the model; a worker that can't is ended before this rejects. */
function startWorker(createWorker: () => Worker, options: MediaPipeHandTrackerOptions): Promise<Worker> {
  const worker = createWorker();
  return new Promise<Worker>((resolve, reject) => {
    const stopWaiting = afterSeconds(READY_TIMEOUT_SECONDS, () => {
      giveUp(workerError("The hand tracking worker did not become ready"));
    });
    const giveUp = (error: unknown) => {
      stopWaiting();
      endWorker(worker);
      reject(error);
    };
    listen(worker, giveUp, (reply) => {
      if (reply.type === "error") {
        giveUp(rebuiltError(reply));
      } else if (reply.type === "ready") {
        stopWaiting();
        resolve(worker);
      }
    });
    // `runtime` holds functions, which can't be sent to a worker.
    const { runtime: _runtime, ...plainOptions } = options;
    try {
      send(worker, { type: "init", options: plainOptions });
    } catch (error) {
      giveUp(error);
    }
  });
}

function createWorkerTracker(worker: Worker, callbacks: HandTrackerCallbacks): HandTracker {
  let closed = false;
  let lastTimestampMs = -Infinity;
  /** The timestamp of the one frame the worker has, or null when it is free. */
  let awaitedTimestampMs: number | null = null;
  /** Set when a frame was offered while the worker was busy. */
  let wantedFrom: HTMLVideoElement | null = null;
  let stopWaiting = () => {};
  // Held until the first submit, because a page that is still starting the
  // camera can't act on an error yet, and while a finished result is delivered.
  let holdErrors = true;
  let failure: { error: unknown } | null = null;

  const end = () => {
    closed = true;
    wantedFrom = null;
    stopWaiting();
    endWorker(worker);
  };

  const reportFailure = () => {
    if (holdErrors || !failure) return;
    const { error } = failure;
    failure = null;
    callbacks.onError(error);
  };

  const fail = (error: unknown) => {
    if (closed) return;
    end();
    workerFailed = true;
    failure = { error };
    reportFailure();
  };

  const sendFrame = (video: HTMLVideoElement, candidateMs: number) => {
    const timestampMs = nextTimestamp(candidateMs, lastTimestampMs);
    lastTimestampMs = timestampMs;
    awaitedTimestampMs = timestampMs;
    stopWaiting = afterSeconds(ANSWER_TIMEOUT_SECONDS, () => {
      fail(workerError("The hand tracking worker stopped answering"));
    });
    const post = (image: VideoFrame | ImageBitmap) => {
      try {
        send(worker, { type: "frame", image, timestampMs }, [image]);
      } catch (error) {
        image.close();
        throw error;
      }
    };
    if (typeof VideoFrame === "function") {
      try {
        post(new VideoFrame(video));
      } catch (error) {
        fail(error);
      }
      return;
    }
    createImageBitmap(video)
      .then((image) => {
        if (closed) image.close();
        else post(image);
      })
      .catch(fail);
  };

  listen(worker, fail, (reply) => {
    if (closed) return;
    if (reply.type === "error") {
      fail(rebuiltError(reply));
      return;
    }
    if (reply.type !== "result" || reply.frame.timestampMs !== awaitedTimestampMs) return;
    stopWaiting();
    awaitedTimestampMs = null;
    holdErrors = true;
    // Send a wanted frame now, before the page works on this result. Waiting
    // for the next animation frame would drop 30 detections a second to 20
    // whenever one takes a little over 33 ms.
    const video = wantedFrom;
    wantedFrom = null;
    if (video && hasFrame(video)) sendFrame(video, performance.now());
    callbacks.onResult(reply.frame);
    holdErrors = false;
    reportFailure();
  });

  return {
    mode: "worker",
    submit(video, timestampMs) {
      holdErrors = false;
      reportFailure();
      if (closed || !hasFrame(video)) return false;
      if (awaitedTimestampMs !== null) {
        wantedFrom = video;
        return false;
      }
      sendFrame(video, timestampMs);
      return !closed;
    },
    close() {
      failure = null;
      if (!closed) end();
    },
  };
}

/** Detects inside submit and delivers the result before submit returns. */
function createMainThreadTracker(detector: HandDetector, callbacks: HandTrackerCallbacks): HandTracker {
  let closed = false;
  let lastTimestampMs = -Infinity;
  return {
    mode: "main",
    submit(video, timestampMs) {
      if (closed || !hasFrame(video)) return false;
      lastTimestampMs = nextTimestamp(timestampMs, lastTimestampMs);
      let frame: HandTrackerFrame;
      try {
        frame = detector.detect(video, lastTimestampMs);
      } catch (error) {
        closed = true;
        try {
          detector.close();
        } catch {
          // A broken detector may refuse to close; the first error is the one that matters.
        }
        callbacks.onError(error);
        return false;
      }
      callbacks.onResult(frame);
      return true;
    },
    close() {
      if (closed) return;
      closed = true;
      detector.close();
    },
  };
}

/** Nothing to detect yet: a video element without a picture is not an error. */
function hasFrame(video: HTMLVideoElement): boolean {
  return video.readyState >= 2 && video.videoWidth > 0;
}

/** One timestamp that doesn't increase breaks a MediaPipe detector for good. */
function nextTimestamp(candidateMs: number, lastMs: number): number {
  return Math.max(candidateMs, lastMs + 1);
}

/**
 * Counts one-second ticks instead of setting one long timer. After the computer
 * slept or the browser froze the tab, a long timer is due at once, before the
 * worker had a chance to answer; here only one tick is.
 */
function afterSeconds(seconds: number, expired: () => void): () => void {
  let left = seconds;
  const timer = setInterval(() => {
    left -= 1;
    if (left > 0) return;
    clearInterval(timer);
    expired();
  }, 1000);
  return () => clearInterval(timer);
}

function send(worker: Worker, request: HandTrackingRequest, transfer: Transferable[] = []): void {
  worker.postMessage(request, transfer);
}

function listen(worker: Worker, failed: (error: unknown) => void, replied: (reply: HandTrackingReply) => void): void {
  worker.onmessage = (event: MessageEvent<HandTrackingReply>) => replied(event.data);
  // A worker the security policy refuses, or whose file is missing, only fires
  // a plain event without a message.
  worker.onerror = (event) => failed(workerError(event.message || "The hand tracking worker did not start or crashed"));
  worker.onmessageerror = () => failed(workerError("A hand tracking message could not be read"));
}

function endWorker(worker: Worker): void {
  worker.onmessage = null;
  worker.onerror = null;
  worker.onmessageerror = null;
  worker.terminate();
}

function workerError(message: string): Error {
  return Object.assign(new Error(message), { name: "HandTrackingWorkerError" });
}

/** Gesture traces record an error's name, so it has to survive the trip. */
function rebuiltError(reply: { name: string; message: string }): Error {
  return Object.assign(new Error(reply.message), { name: reply.name });
}
