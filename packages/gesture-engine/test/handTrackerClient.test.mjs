import assert from "node:assert/strict";
import test, { beforeEach, mock } from "node:test";

import { serveHandTracking } from "../src/handTracking.worker.ts";

const HAND = { handedness: "right", handednessScore: 0.9, landmarks: [{ x: 0.1, y: 0.2 }] };

/** Everything that happened, in order, so tests can check what overlapped. */
let events;
let liveDetectors;

beforeEach(() => {
  events = [];
  liveDetectors = 0;
  globalThis.OffscreenCanvas = class {};
  globalThis.VideoFrame = FakeVideoFrame;
  delete globalThis.createImageBitmap;
  FakeVideoFrame.all = [];
  mock.timers.reset();
  mock.timers.enable({ apis: ["setInterval"] });
  mock.method(console, "warn", () => undefined);
});

class FakeImage {
  closed = 0;
  close() {
    this.closed += 1;
  }
}

class FakeVideoFrame extends FakeImage {
  static all = [];
  constructor(video) {
    super();
    if (video.captureError) throw video.captureError;
    this.picture = video.picture;
    FakeVideoFrame.all.push(this);
  }
}

/** A worker the test answers for by hand. Like a real one, it takes messages after it ended. */
class FakeWorker {
  sent = [];
  terminated = false;
  onmessage = null;
  onerror = null;
  onmessageerror = null;

  postMessage(message, transfer = []) {
    if (this.refuses) throw this.refuses;
    this.sent.push({ message, transfer });
  }
  terminate() {
    this.terminated = true;
    events.push("worker ended");
  }
  reply(data) {
    this.onmessage?.({ data });
  }
  get frames() {
    return this.sent.filter(({ message }) => message.type === "frame").map(({ message }) => message);
  }
  answer(hands = []) {
    const { timestampMs } = this.frames.at(-1);
    this.reply({ type: "result", frame: { timestampMs, hands, inferenceMs: 20 } });
  }
}

/** MediaPipe for the main thread mode. */
function fakeRuntime(detectForVideo = () => ({ landmarks: [], worldLandmarks: [], handednesses: [] })) {
  return {
    FilesetResolver: { forVisionTasks: async () => ({}) },
    HandLandmarker: {
      async createFromOptions() {
        events.push("main detector opened");
        liveDetectors += 1;
        return {
          detectForVideo,
          close() {
            liveDetectors -= 1;
          },
        };
      },
    },
  };
}

const video = (over = {}) => ({ readyState: 4, videoWidth: 1280, picture: "first", ...over });

let pageLoads = 0;
/** A failed worker is remembered per page load, so every test loads its own. */
async function loadPage() {
  pageLoads += 1;
  return (await import(`../src/handTrackerClient.ts?page=${pageLoads}`)).createHandTracker;
}

function recorder() {
  const results = [];
  const errors = [];
  return {
    results,
    errors,
    callbacks: {
      onResult: (frame) => {
        events.push(`result ${frame.timestampMs}`);
        results.push(frame);
      },
      onError: (error) => {
        events.push("error");
        errors.push(error);
      },
    },
  };
}

/** A tracker in worker mode, ready, with nothing submitted yet. */
async function runningWorker(createHandTracker) {
  const worker = new FakeWorker();
  const seen = recorder();
  const starting = (createHandTracker ?? (await loadPage()))({ runtime: fakeRuntime() }, seen.callbacks, {
    createWorker: () => worker,
  });
  worker.reply({ type: "ready" });
  const tracker = await starting;
  assert.equal(tracker.mode, "worker");
  return { worker, tracker, ...seen };
}

async function assertWorkerNotTriedAgain(createHandTracker) {
  const createWorker = mock.fn(() => new FakeWorker());
  const next = await createHandTracker({ runtime: fakeRuntime() }, recorder().callbacks, { createWorker });
  assert.equal(next.mode, "main");
  assert.equal(createWorker.mock.callCount(), 0);
}

function seconds(count) {
  for (let second = 0; second < count; second += 1) mock.timers.tick(1000);
}

test("the worker gets plain options only, and one frame at a time", async () => {
  const createHandTracker = await loadPage();
  const worker = new FakeWorker();
  const { callbacks, results } = recorder();
  const starting = createHandTracker(
    { wasmBaseUrl: "/wasm", minTrackingConfidence: 0.7, runtime: fakeRuntime() },
    callbacks,
    { createWorker: () => worker },
  );
  assert.deepEqual(worker.sent[0].message, {
    type: "init",
    options: { wasmBaseUrl: "/wasm", minTrackingConfidence: 0.7 },
  });
  worker.reply({ type: "ready" });
  const tracker = await starting;

  assert.equal(tracker.submit(video(), 100), true);
  assert.equal(tracker.submit(video(), 133), false);
  assert.equal(tracker.submit(video(), 166), false);
  assert.equal(worker.frames.length, 1);
  assert.deepEqual(worker.sent[1].transfer, [worker.frames[0].image], "the frame is handed over, not copied");

  worker.answer([HAND]);
  assert.deepEqual(results, [{ timestampMs: 100, hands: [HAND], inferenceMs: 20 }]);
  assert.equal(FakeVideoFrame.all.every((frame) => frame.closed === 0), true, "the worker closes its frames");
});

test("a busy tracker takes the newest frame, once, as soon as the result arrives", async (t) => {
  const { worker, tracker, results } = await runningWorker();
  const camera = video();
  tracker.submit(camera, 100);
  camera.picture = "second";
  tracker.submit(camera, 133);
  camera.picture = "third";
  tracker.submit(camera, 166);

  t.mock.method(performance, "now", () => 170);
  worker.answer();
  assert.equal(worker.frames.length, 2);
  assert.equal(worker.frames[1].image.picture, "third");
  assert.equal(worker.frames[1].timestampMs, 170);
  worker.answer();
  assert.equal(worker.frames.length, 2, "one wish gives one frame, however often it was asked");
  assert.deepEqual(results.map((frame) => frame.timestampMs), [100, 170], "empty results are delivered too");
});

test("the worker already has the next frame while the page handles a result", async () => {
  const createHandTracker = await loadPage();
  const worker = new FakeWorker();
  const framesAtResult = [];
  const starting = createHandTracker({}, { onResult: () => framesAtResult.push(worker.frames.length), onError() {} }, {
    createWorker: () => worker,
  });
  worker.reply({ type: "ready" });
  const tracker = await starting;
  tracker.submit(video(), 100);
  tracker.submit(video(), 133);
  worker.answer();
  assert.deepEqual(framesAtResult, [2]);
});

test("timestamps always increase, and the result carries the one that was sent", async (t) => {
  const { worker, tracker, results } = await runningWorker();
  tracker.submit(video(), 100);
  tracker.submit(video(), 133);
  t.mock.method(performance, "now", () => 150.4);
  worker.answer();
  worker.answer();
  // The animation frame that follows can carry an earlier time than the clock just did.
  tracker.submit(video(), 150);
  worker.answer();
  tracker.submit(video(), 90);
  worker.answer();
  assert.deepEqual(worker.frames.map((frame) => frame.timestampMs), [100, 150.4, 151.4, 152.4]);
  assert.deepEqual(results.map((frame) => frame.timestampMs), [100, 150.4, 151.4, 152.4]);
});

test("a video without a picture is skipped, not an error", async () => {
  const { worker, tracker, errors } = await runningWorker();
  assert.equal(tracker.submit(video({ readyState: 1 }), 100), false);
  assert.equal(tracker.submit(video({ videoWidth: 0 }), 133), false);
  assert.equal(worker.frames.length, 0);

  const camera = video();
  assert.equal(tracker.submit(camera, 166), true);
  tracker.submit(camera, 200);
  camera.readyState = 0;
  worker.answer();
  assert.equal(worker.frames.length, 1, "a wanted frame is dropped when the video lost its picture");
  assert.equal(tracker.submit(video(), 233), true);
  assert.deepEqual(errors, []);
});

test("nothing is delivered after close, and the worker is ended", async () => {
  const { worker, tracker, results, errors } = await runningWorker();
  tracker.submit(video(), 100);
  tracker.submit(video(), 133);
  const { onmessage, onerror } = worker;
  tracker.close();
  tracker.close();
  assert.equal(worker.terminated, true);
  assert.deepEqual([worker.onmessage, worker.onerror, worker.onmessageerror], [null, null, null]);

  onmessage({ data: { type: "result", frame: { timestampMs: 100, hands: [HAND], inferenceMs: 20 } } });
  onerror({ message: "late" });
  seconds(10);
  assert.equal(tracker.submit(video(), 166), false);
  assert.deepEqual({ results, errors, frames: worker.frames.length }, { results: [], errors: [], frames: 1 });
});

test("closing from inside a result stops the next frame", async () => {
  const createHandTracker = await loadPage();
  const worker = new FakeWorker();
  const seen = recorder();
  const starting = createHandTracker(
    {},
    { ...seen.callbacks, onResult: (frame) => { seen.callbacks.onResult(frame); tracker.close(); } },
    { createWorker: () => worker },
  );
  worker.reply({ type: "ready" });
  const tracker = await starting;
  tracker.submit(video(), 100);
  tracker.submit(video({ captureError: new Error("no picture") }), 133);
  worker.answer();
  assert.equal(seen.results.length, 1);
  assert.deepEqual(seen.errors, [], "the page closed the tracker, so a failed next frame is of no interest");
  assert.equal(worker.terminated, true);
});

const FAILED_STARTS = {
  // What Chrome does with a worker the security policy refuses: an event without a message.
  "a refused worker": (worker) => worker.onerror({}),
  "a model that does not load": (worker) => worker.reply({ type: "error", name: "TypeError", message: "no model" }),
  "a message that cannot be read": (worker) => worker.onmessageerror({}),
  "a worker that never gets ready": () => seconds(60),
};

for (const [name, breakIt] of Object.entries(FAILED_STARTS)) {
  test(`${name} falls back to the main thread, for good`, async () => {
    const createHandTracker = await loadPage();
    const worker = new FakeWorker();
    const { callbacks, results, errors } = recorder();
    const starting = createHandTracker({ runtime: fakeRuntime() }, callbacks, { createWorker: () => worker });
    breakIt(worker);
    const tracker = await starting;

    assert.equal(tracker.mode, "main");
    assert.deepEqual(events, ["worker ended", "main detector opened"], "the two never run together");
    tracker.submit(video(), 100);
    assert.equal(results.length, 1);
    assert.deepEqual(errors, []);
    assert.equal(console.warn.mock.callCount(), 1, "the fallback leaves a trace in the console");

    await assertWorkerNotTriedAgain(createHandTracker);
  });
}

test("a slow first download is not a failure", async () => {
  const createHandTracker = await loadPage();
  const worker = new FakeWorker();
  const starting = createHandTracker({}, recorder().callbacks, { createWorker: () => worker });
  seconds(59);
  worker.reply({ type: "ready" });
  assert.equal((await starting).mode, "worker");
  seconds(60);
  assert.equal(worker.terminated, false);
});

test("a worker constructor that throws falls back too", async () => {
  const createHandTracker = await loadPage();
  const tracker = await createHandTracker({ runtime: fakeRuntime() }, recorder().callbacks, {
    createWorker: () => {
      throw new Error("no workers here");
    },
  });
  assert.equal(tracker.mode, "main");
});

test("options the worker can't take fall back at once, without waiting for the timeout", async () => {
  const createHandTracker = await loadPage();
  const worker = new FakeWorker();
  worker.refuses = new Error("could not be cloned");
  const tracker = await createHandTracker({ runtime: fakeRuntime() }, recorder().callbacks, {
    createWorker: () => worker,
  });
  assert.equal(tracker.mode, "main");
  assert.deepEqual(events, ["worker ended", "main detector opened"]);
});

test("when the main thread can't load hand tracking either, the caller hears of it", async () => {
  const createHandTracker = await loadPage();
  const runtime = fakeRuntime();
  runtime.FilesetResolver.forVisionTasks = async () => {
    throw new Error("offline");
  };
  const worker = new FakeWorker();
  const starting = createHandTracker({ runtime }, recorder().callbacks, { createWorker: () => worker });
  worker.onerror({});
  await assert.rejects(starting, /offline/);
});

test("a worker that breaks while running is reported once and not used again", async () => {
  const createHandTracker = await loadPage();
  const { worker, tracker, results, errors } = await runningWorker(createHandTracker);
  tracker.submit(video(), 100);
  const { onmessage, onerror } = worker;
  worker.reply({ type: "error", name: "RangeError", message: "graph is broken" });
  onmessage({ data: { type: "error", name: "Error", message: "again" } });
  onerror({ message: "again" });
  seconds(10);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].name, "RangeError", "traces record the error's name");
  assert.equal(errors[0].message, "graph is broken");
  assert.equal(worker.terminated, true);
  assert.equal(tracker.submit(video(), 133), false);
  assert.deepEqual(results, []);

  await assertWorkerNotTriedAgain(createHandTracker);
});

test("a worker that stops answering for five seconds is reported once", async () => {
  const { worker, tracker, errors } = await runningWorker();
  seconds(30);
  assert.deepEqual(errors, [], "an idle worker owes no answer");
  tracker.submit(video(), 100);
  seconds(4);
  worker.answer();
  tracker.submit(video(), 5000);
  seconds(4);
  assert.deepEqual(errors, []);
  seconds(1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].name, "HandTrackingWorkerError");
  assert.equal(worker.terminated, true);
  seconds(10);
  assert.equal(errors.length, 1);
});

test("a failure before the first submit waits for it", async () => {
  const { worker, tracker, errors } = await runningWorker();
  worker.onerror({ message: "died while the camera prompt was open" });
  assert.deepEqual(errors, []);
  assert.equal(tracker.submit(video(), 100), false);
  assert.equal(errors.length, 1);
  tracker.submit(video(), 133);
  assert.equal(errors.length, 1);

  const other = await runningWorker();
  other.worker.onerror({ message: "died too" });
  other.tracker.close();
  assert.equal(other.tracker.submit(video(), 100), false);
  assert.deepEqual(other.errors, [], "nobody wants the error of a closed tracker");
});

test("a frame that can't be sent is closed, and reported after the finished result", async () => {
  const { worker, tracker, errors } = await runningWorker();
  tracker.submit(video(), 100);
  tracker.submit(video(), 133);
  worker.refuses = new Error("could not be cloned");
  worker.answer();
  assert.deepEqual(events, ["worker ended", "result 100", "error"]);
  assert.equal(errors[0].message, "could not be cloned");
  assert.deepEqual(FakeVideoFrame.all.map((frame) => frame.closed), [0, 1]);
});

test("a picture that can't be captured is an error, as it is on the main thread", async () => {
  const { worker, tracker, errors } = await runningWorker();
  assert.equal(tracker.submit(video({ captureError: new Error("no picture") }), 100), false);
  assert.deepEqual(errors.map((error) => error.message), ["no picture"]);
  assert.equal(worker.terminated, true);
});

test("without VideoFrame it sends an ImageBitmap, and stays busy while that is made", async () => {
  delete globalThis.VideoFrame;
  const made = [];
  globalThis.createImageBitmap = () => new Promise((resolve, reject) => made.push({ resolve, reject }));
  const { worker, tracker, results, errors } = await runningWorker();

  assert.equal(tracker.submit(video(), 100), true);
  assert.equal(tracker.submit(video(), 133), false);
  assert.equal(made.length, 1);
  const first = new FakeImage();
  made[0].resolve(first);
  await settled();
  assert.equal(worker.frames[0].image, first);
  assert.equal(first.closed, 0);
  worker.answer();
  assert.equal(results.length, 1);

  tracker.close();
  const late = new FakeImage();
  made[1].resolve(late);
  await settled();
  assert.equal(late.closed, 1, "a picture that arrives after close is closed here");
  assert.equal(worker.frames.length, 1);

  const other = await runningWorker();
  other.tracker.submit(video(), 100);
  made[2].reject(new Error("no picture"));
  await settled();
  assert.deepEqual([errors.length, other.errors.length], [0, 1]);
});

test("the main thread is used when the worker is off or can't run here", async () => {
  const createHandTracker = await loadPage();
  const createWorker = mock.fn(() => new FakeWorker());
  const start = (settings) => createHandTracker({ runtime: fakeRuntime() }, recorder().callbacks, settings);
  assert.equal((await start({ useWorker: false, createWorker })).mode, "main");
  assert.equal((await start({ useWorker: true })).mode, "main", "Node has no Worker global, like an old browser");
  delete globalThis.OffscreenCanvas;
  assert.equal((await start({ createWorker })).mode, "main");
  assert.equal(createWorker.mock.callCount(), 0);
  assert.equal(console.warn.mock.callCount(), 0, "none of these is a fault");
});

test("the main thread detects inside submit and delivers before it returns", async () => {
  const createHandTracker = await loadPage();
  const calls = [];
  const camera = video();
  const runtime = fakeRuntime((image, timestampMs) => {
    calls.push({ image, timestampMs });
    return { landmarks: [HAND.landmarks], handednesses: [[{ categoryName: "Right", score: 0.9 }]] };
  });
  const { callbacks, results, errors } = recorder();
  const tracker = await createHandTracker({ runtime }, callbacks, { useWorker: false });

  assert.equal(tracker.submit(video({ readyState: 1 }), 90), false);
  assert.equal(tracker.submit(camera, 100), true);
  assert.equal(results.length, 1);
  assert.deepEqual(results[0].hands, [HAND]);
  assert.equal(results[0].timestampMs, 100);
  assert.ok(results[0].inferenceMs >= 0 && Number.isFinite(results[0].inferenceMs));
  tracker.submit(camera, 100);
  assert.deepEqual(calls, [
    { image: camera, timestampMs: 100 },
    { image: camera, timestampMs: 101 },
  ]);

  tracker.close();
  tracker.close();
  assert.equal(liveDetectors, 0);
  assert.equal(tracker.submit(camera, 200), false);
  assert.deepEqual({ results: results.length, errors }, { results: 2, errors: [] });
});

test("a failed detection on the main thread is reported once and frees the detector", async () => {
  const createHandTracker = await loadPage();
  const { callbacks, results, errors } = recorder();
  const runtime = fakeRuntime(() => {
    throw new RangeError("Packet timestamp mismatch");
  });
  const tracker = await createHandTracker({ runtime }, callbacks, { useWorker: false });
  assert.equal(tracker.submit(video(), 100), false);
  assert.equal(tracker.submit(video(), 133), false);
  tracker.close();
  assert.deepEqual(errors.map((error) => error.name), ["RangeError"]);
  assert.deepEqual(results, []);
  assert.equal(liveDetectors, 0);
});

test("an error thrown by the page's own result handler is not a tracker error", async () => {
  const createHandTracker = await loadPage();
  const errors = [];
  const tracker = await createHandTracker(
    { runtime: fakeRuntime() },
    { onResult: () => { throw new Error("board bug"); }, onError: (error) => errors.push(error) },
    { useWorker: false },
  );
  assert.throws(() => tracker.submit(video(), 100), /board bug/);
  assert.deepEqual(errors, []);
});

/** The worker file with its own global, as the browser runs it. */
function servedWorker(openDetector) {
  const replies = [];
  const scope = { onmessage: null, postMessage: (reply) => replies.push(reply) };
  serveHandTracking(scope, openDetector);
  return { replies, send: (data) => scope.onmessage({ data }) };
}

test("the worker gets ready, answers frames and closes each of them", async () => {
  let given;
  const { replies, send } = servedWorker(async (options) => {
    given = options;
    return { detect: (image, timestampMs) => ({ timestampMs, hands: [image.hand], inferenceMs: 7 }), close() {} };
  });
  send({ type: "init", options: { numHands: 1 } });
  await settled();
  const image = Object.assign(new FakeImage(), { hand: HAND });
  send({ type: "frame", image, timestampMs: 100 });
  assert.deepEqual(given, { numHands: 1 });
  assert.deepEqual(replies, [
    { type: "ready" },
    { type: "result", frame: { timestampMs: 100, hands: [HAND], inferenceMs: 7 } },
  ]);
  assert.equal(image.closed, 1);
});

test("the worker reports what went wrong and still closes the frame", async () => {
  const broken = servedWorker(async () => ({
    detect() {
      throw new RangeError("graph is broken");
    },
    close() {},
  }));
  const early = new FakeImage();
  broken.send({ type: "frame", image: early, timestampMs: 50 });
  assert.equal(broken.replies[0].type, "error");
  assert.equal(early.closed, 1);
  broken.send({ type: "init", options: {} });
  await settled();
  const image = new FakeImage();
  broken.send({ type: "frame", image, timestampMs: 100 });
  assert.deepEqual(broken.replies.at(-1), { type: "error", name: "RangeError", message: "graph is broken" });
  assert.equal(image.closed, 1);

  // MediaPipe's WebAssembly can throw a bare number.
  const failing = servedWorker(() => Promise.reject(5_324_104));
  failing.send({ type: "init", options: {} });
  await settled();
  assert.deepEqual(failing.replies, [{ type: "error", name: "Error", message: "5324104" }]);
});

function settled() {
  return new Promise((resolve) => setImmediate(resolve));
}
