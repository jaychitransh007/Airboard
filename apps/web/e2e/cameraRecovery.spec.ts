import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { launchOptionsWith } from "./support/launchOptions";
import { signIn } from "./support/signedInApi";
import { waitForTestHooks, withHooks } from "./support/testHooks";

/**
 * E2E path: the camera and hand tracking bring themselves back, with nothing to
 * press. The tests of the tracker run with hands tracked in a worker and on the
 * page, and check that there is never more than one camera stream or tracker.
 */

test.use({
  launchOptions: launchOptionsWith(["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"]),
  permissions: ["camera", "microphone"],
});
test.setTimeout(120_000);

type MediaLog = {
  /** While set, asking for the camera fails with this error. */
  cameraError: string | null;
  cameraRequests: number;
  /** Every camera stream the board was given. */
  cameras: MediaStream[];
  mostLiveCameras: number;
  /** The worker path only: what each hand tracking worker was asked to use. */
  confidences: number[];
  liveWorkers: number;
  mostLiveWorkers: number;
};
type MediaWindow = Window & { __media: MediaLog };

/** Opens a board whose camera and hand trackers are counted from the first one on. */
async function openBoard(page: Page, trackedIn: "worker" | "page", cameraError: string | null = null) {
  await page.addInitScript((failsWith) => {
    const log: MediaLog = {
      cameraError: failsWith,
      cameraRequests: 0,
      cameras: [],
      mostLiveCameras: 0,
      confidences: [],
      liveWorkers: 0,
      mostLiveWorkers: 0,
    };
    (window as unknown as MediaWindow).__media = log;

    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (constraints?.video) {
        log.cameraRequests += 1;
        if (log.cameraError) throw new DOMException("No camera for this test", log.cameraError);
      }
      const stream = await getUserMedia(constraints);
      if (stream.getVideoTracks().length > 0) {
        log.cameras.push(stream);
        const live = log.cameras.filter((camera) => camera.getVideoTracks()[0]!.readyState === "live").length;
        log.mostLiveCameras = Math.max(log.mostLiveCameras, live);
      }
      return stream;
    };

    window.Worker = class extends Worker {
      private handTracking = false;
      override postMessage(message: any, options?: any) {
        const request = message as { type?: string; options?: { minTrackingConfidence?: number } };
        if (request?.type === "init") {
          this.handTracking = true;
          log.confidences.push(request.options!.minTrackingConfidence!);
          log.liveWorkers += 1;
          log.mostLiveWorkers = Math.max(log.mostLiveWorkers, log.liveWorkers);
        }
        super.postMessage(message, options);
      }
      override terminate() {
        if (this.handTracking) log.liveWorkers -= 1;
        this.handTracking = false;
        super.terminate();
      }
    };
  }, cameraError);

  await page.route("**/transcription/config", async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as { features: object };
    await route.fulfill({
      response,
      json: { ...config, features: { ...config.features, handTrackingWorker: trackedIn === "worker" } },
    });
  });

  // Both paths fetch the hand model once for each tracker they open.
  const model = { loads: 0, held: null as Promise<void> | null };
  await page.route("**/hand_landmarker.task", async (route) => {
    model.loads += 1;
    await model.held;
    await route.continue();
  });
  /** Keeps hand tracking loading until the returned function is called. */
  const holdModel = () => {
    let release!: () => void;
    model.held = new Promise((resolve) => (release = resolve));
    return release;
  };

  const start = async () => {
    await page.goto("/?testStandalone=1");
    await page.getByRole("button", { name: "Got it" }).click();
    await waitForTestHooks(page);
  };
  return { model, holdModel, start };
}

const mediaLog = (page: Page) =>
  page.evaluate(() => {
    const { cameras, ...log } = (window as unknown as MediaWindow).__media;
    const live = cameras.filter((camera) => camera.getVideoTracks()[0]!.readyState === "live");
    const preview = document.querySelector<HTMLVideoElement>("video.camera-preview");
    return {
      ...log,
      cameras: cameras.length,
      liveCameras: live.length,
      previewIsLive: live.length === 1 && preview?.srcObject === live[0],
    };
  });

/** The camera is unplugged or another app takes it: the browser ends its track. */
const loseCamera = (page: Page) =>
  page.evaluate(() => {
    const track = (window as unknown as MediaWindow).__media.cameras.at(-1)!.getVideoTracks()[0]!;
    track.stop();
    track.dispatchEvent(new Event("ended"));
  });

/** From now on, asking for the camera fails with this error, or works again. */
const setCameraError = (page: Page, error: string | null) =>
  page.evaluate((failsWith) => {
    (window as unknown as MediaWindow).__media.cameraError = failsWith;
  }, error);

const cameraRequests = (page: Page) => mediaLog(page).then((log) => log.cameraRequests);

async function openBoardSettings(page: Page) {
  await page.getByRole("button", { name: "More board actions" }).click();
  await page.getByRole("menuitem", { name: "Board settings" }).click();
}

/** How many camera frames were searched for hands since the camera started. */
const detections = (page: Page) =>
  withHooks(
    page,
    (hooks) =>
      hooks
        .getInteractionDiagnostics()
        .gestureTrace.filter((event) => event.stage === "perception_health" && event.data.status === "ok").length,
  );

/** One camera and one tracker, and the tracker answers for new camera frames. */
async function expectHandsTracked(page: Page) {
  await expect(page.getByTestId("canvas-copilot").getByText("Watching for your hands")).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => mediaLog(page).then((log) => log.previewIsLive), { timeout: 15_000 }).toBe(true);
  // The count starts over with each camera, and is capped: watch it grow from empty.
  await withHooks(page, (hooks) => hooks.clearEvalJournals());
  await expect.poll(() => detections(page), { timeout: 15_000 }).toBeGreaterThanOrEqual(3);
}

async function expectNeverTwo(page: Page, trackedIn: "worker" | "page") {
  const log = await mediaLog(page);
  expect(log.mostLiveCameras).toBe(1);
  expect(log.mostLiveWorkers).toBe(trackedIn === "worker" ? 1 : 0);
  expect(log.liveWorkers).toBe(trackedIn === "worker" ? 1 : 0);
}

for (const trackedIn of ["worker", "page"] as const) {
  test.describe(`hands tracked in the ${trackedIn}`, () => {
    test("a camera lost while hand tracking loads comes back with one tracker", async ({ page }) => {
      const { model, holdModel, start } = await openBoard(page, trackedIn);
      const release = holdModel();
      await start();
      await expect.poll(() => model.loads, { timeout: 45_000 }).toBe(1);
      await expect.poll(() => mediaLog(page).then((log) => log.previewIsLive)).toBe(true);

      await loseCamera(page);
      // The camera is back before the model has arrived.
      await expect.poll(() => mediaLog(page).then((log) => log.cameras), { timeout: 15_000 }).toBe(2);
      await page.waitForTimeout(500);
      release();

      await expectHandsTracked(page);
      await expectNeverTwo(page, trackedIn);
      // The model that was already on its way is used, not loaded again.
      expect(model.loads).toBe(1);
    });

    test("hand tracking that finishes loading without a camera waits for the camera", async ({ page }) => {
      const { model, holdModel, start } = await openBoard(page, trackedIn);
      const release = holdModel();
      await start();
      await expect.poll(() => model.loads, { timeout: 45_000 }).toBe(1);
      await expect.poll(() => mediaLog(page).then((log) => log.previewIsLive)).toBe(true);

      // The model arrives in the second before the camera is tried again.
      await loseCamera(page);
      release();

      await expect.poll(() => mediaLog(page).then((log) => log.cameras), { timeout: 15_000 }).toBe(2);
      await expectHandsTracked(page);
      await expectNeverTwo(page, trackedIn);
    });

    test("a camera lost while an older retry still waits comes back too", async ({ page }) => {
      const { start } = await openBoard(page, trackedIn);
      await start();
      await expectHandsTracked(page);
      // Each loss waits longer before the next try: 1, 2, 4, then 8 seconds.
      for (let loss = 1; loss <= 3; loss += 1) {
        await loseCamera(page);
        await expect.poll(() => mediaLog(page).then((log) => log.cameras), { timeout: 15_000 }).toBe(loss + 1);
        await expectHandsTracked(page);
      }
      await loseCamera(page);
      const eightSecondsOver = Date.now() + 8_000;

      // Coming back to the tab brings the camera back sooner. The camera is then lost again.
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expectHandsTracked(page);
      expect((await mediaLog(page)).cameras).toBe(5);
      expect(Date.now(), "the older retry still waits").toBeLessThan(eightSecondsOver);
      await loseCamera(page);

      await expect.poll(() => mediaLog(page).then((log) => log.cameras), { timeout: 30_000 }).toBe(6);
      await expectHandsTracked(page);
      await expectNeverTwo(page, trackedIn);
    });

    test("dragging the confidence slider applies the value it ends on", async ({ page }) => {
      const { model, holdModel, start } = await openBoard(page, trackedIn);
      await start();
      await expectHandsTracked(page);
      await openBoardSettings(page);
      await page.getByText("Advanced settings").click();
      const slider = page.getByLabel("Hand confidence");
      await slider.scrollIntoViewIfNeeded();
      const box = (await slider.boundingBox())!;
      const at = (part: number) => [box.x + box.width * part, box.y + box.height / 2] as const;

      await page.mouse.move(...at(0.4));
      await page.mouse.down();
      await page.mouse.move(...at(0.7), { steps: 12 });
      await page.mouse.up();
      const dragged = Number(await slider.inputValue());
      expect(dragged).toBeGreaterThan(0.7);
      // Once for the drag, not once for each of its steps.
      await expect.poll(() => model.loads, { timeout: 15_000 }).toBe(2);
      await expectHandsTracked(page);
      if (trackedIn === "worker") {
        await expect.poll(() => mediaLog(page).then((log) => log.confidences.at(-1))).toBe(dragged);
      }
      expect(model.loads).toBe(2);

      // A value set while the camera restarts for an earlier one counts as well.
      const release = holdModel();
      await slider.press("ArrowLeft");
      await expect.poll(() => model.loads, { timeout: 15_000 }).toBe(3);
      await slider.press("ArrowLeft");
      const last = Number(await slider.inputValue());
      expect(last).toBeCloseTo(dragged - 0.02);
      release();
      await expect.poll(() => model.loads, { timeout: 30_000 }).toBe(4);
      await expectHandsTracked(page);
      if (trackedIn === "worker") expect((await mediaLog(page)).confidences.at(-1)).toBe(last);
      await expectNeverTwo(page, trackedIn);
    });

    test("a camera another app is using as the board opens starts once it is free", async ({ page }) => {
      const { model, start } = await openBoard(page, trackedIn, "NotReadableError");
      await start();
      await expect.poll(() => cameraRequests(page), { timeout: 45_000 }).toBeGreaterThanOrEqual(3);
      await setCameraError(page, null);

      await expectHandsTracked(page);
      await expectNeverTwo(page, trackedIn);
      // Hand tracking waited for the camera instead of loading for every try.
      expect(model.loads).toBe(1);
    });
  });
}

test("a camera that is busy on a first visit, when the browser still has to ask, starts once it is free", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.permissions, "query", {
      configurable: true,
      value: async () => ({ state: "prompt" }),
    });
  });
  const { start } = await openBoard(page, "worker", "NotReadableError");
  await start();
  // The question itself, the first start, and a retry.
  await expect.poll(() => cameraRequests(page), { timeout: 45_000 }).toBeGreaterThanOrEqual(3);
  await setCameraError(page, null);
  await expectHandsTracked(page);
  await expectNeverTwo(page, "worker");
});

test("a board without a camera waits for one to be plugged in", async ({ page }) => {
  const { start } = await openBoard(page, "worker", "NotFoundError");
  await start();
  await expect.poll(() => cameraRequests(page), { timeout: 45_000 }).toBe(1);
  // Longer than the first two retries would take. Nothing runs in the meantime.
  await page.waitForTimeout(4_000);
  expect(await cameraRequests(page)).toBe(1);
  await expect.poll(() => mediaLog(page).then((log) => log.liveWorkers), { timeout: 15_000 }).toBe(0);

  await setCameraError(page, null);
  await page.evaluate(() => navigator.mediaDevices.dispatchEvent(new Event("devicechange")));
  await expectHandsTracked(page);
  await expectNeverTwo(page, "worker");
});

test("trying a busy camera again leaves the chosen board look alone until the camera is there", async ({ page }) => {
  const { start } = await openBoard(page, "worker", "NotReadableError");
  await start();
  await openBoardSettings(page);
  const neon = page.getByLabel("Lightboard (neon) theme");
  await neon.uncheck();
  const before = await cameraRequests(page);
  await expect.poll(() => cameraRequests(page), { timeout: 20_000 }).toBeGreaterThan(before);
  await expect(neon).not.toBeChecked();

  await setCameraError(page, null);
  await expectHandsTracked(page);
  await expect(neon).toBeChecked();
});

// Nothing takes over a tracker here. Only a worker shows from outside that it was ended.
test("a camera refused while a retry waits ends hand tracking and is not asked for again", async ({ page }) => {
  const { start } = await openBoard(page, "worker");
  await start();
  await expectHandsTracked(page);
  await loseCamera(page);
  await expect(page.getByTestId("canvas-copilot").getByText("Watching for your hands")).toBeHidden();

  await setCameraError(page, "NotAllowedError");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  // Longer than the retry waits.
  await page.waitForTimeout(3_000);
  // The first camera, and the refusal.
  expect(await cameraRequests(page)).toBe(2);
  await expect.poll(() => mediaLog(page).then((log) => log.liveWorkers), { timeout: 15_000 }).toBe(0);
  expect(await mediaLog(page)).toMatchObject({ liveCameras: 0, mostLiveCameras: 1, mostLiveWorkers: 1 });
});

test("leaving a board while hand tracking loads ends the camera and the tracker", async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem("airboard.onboarding.v1", "done"));
  const { model, holdModel } = await openBoard(page, "worker");
  const release = holdModel();
  const board = JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures/shared-board.json"), "utf8")) as {
    title: string;
    state: unknown;
  };
  const api = await signIn(page, { boards: [board] });
  await page.goto(`/app/boards/${api.boardId(board.title)}`);
  await expect.poll(() => model.loads, { timeout: 45_000 }).toBe(1);
  await expect.poll(() => mediaLog(page).then((log) => log.previewIsLive), { timeout: 15_000 }).toBe(true);

  await page.getByRole("link", { name: "Back to boards" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Airboards" })).toBeVisible({ timeout: 30_000 });
  release();
  await expect.poll(() => mediaLog(page).then((log) => log.liveWorkers), { timeout: 15_000 }).toBe(0);
  expect(await mediaLog(page)).toMatchObject({ cameras: 1, liveCameras: 0, mostLiveWorkers: 1 });
});
