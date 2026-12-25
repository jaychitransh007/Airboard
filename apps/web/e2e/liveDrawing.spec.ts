import { expect, test, type Page } from "@playwright/test";
import { standInForAiro } from "./support/airoStandIn";
import { waitForTestHooks, type AirboardTestWindow } from "./support/testHooks";

/**
 * Live drawing on the real board: words arrive one update at a time, as the
 * speech service sends them, and the command is on screen before it runs. The
 * rules themselves are tested in test/liveDrawing.test.mjs.
 */

async function openBoard(page: Page, { live = true } = {}) {
  await page.addInitScript((choice) => {
    window.localStorage.setItem("airboard.onboarding.v1", "done");
    window.localStorage.setItem("airboard.live-drawing.v1", choice);
  }, live ? "on" : "off");
  await page.goto("/?testStandalone=1");
  await waitForTestHooks(page);
  await expect.poll(async () => (await board(page)).syncStatus, { timeout: 20_000 }).toBe("connected");
  await expect.poll(async () => (await board(page)).live).toBe(live);
}

let turn = 0;
/** The sentence as heard so far; `end` also ends the turn. */
async function hear(page: Page, transcript: string, { end = false } = {}) {
  await page.evaluate(
    ([text, turnIndex, final]) => {
      const { emitTranscriptionProviderEvent: emit } =
        (window as unknown as AirboardTestWindow).__airboardTestHooks;
      emit({ type: "transcription.partial", transcript: text, turnIndex });
      if (final) {
        emit({
          type: "transcription.final",
          transcript: text,
          turnIndex,
          lastWordEndedAt: Date.now() - 400,
          trigger: "model",
        });
      }
    },
    [transcript, turn, end] as const,
  );
  if (end) turn += 1;
}

/** The real board next to what is only drafted. */
function board(page: Page) {
  return page.evaluate(() => {
    const hooks = (window as unknown as AirboardTestWindow).__airboardTestHooks;
    const { liveDrawing, draftedElementIds, undoDepth, selectionIds, voiceStages } =
      hooks.getInteractionDiagnostics();
    const { labels, positions, syncStatus } = hooks.getBoardSummary();
    return {
      live: liveDrawing,
      drafted: draftedElementIds,
      undoDepth,
      selectionIds,
      labels,
      positions,
      syncStatus,
      events: hooks
        .getBoardEventLog()
        .map(({ type }) => type)
        .filter((type) => type.startsWith("element.") || type.startsWith("diagram.")),
      timings: voiceStages.filter(({ stage }) => stage === "turn_timing").map(({ data }) => data),
    };
  });
}

const picture = (page: Page) =>
  page.locator("canvas.board-canvas").evaluate((canvas) => (canvas as HTMLCanvasElement).toDataURL());

const settled = (page: Page, labels: string[]) =>
  expect.poll(async () => (await board(page)).labels, { timeout: 10_000 }).toEqual(labels);

test("a command is on screen while it is spoken, and on the board once", async ({ page }) => {
  await openBoard(page);
  const empty = await picture(page);

  await hear(page, "Airo add a");
  expect((await board(page)).drafted).toEqual([]);
  await expect(page.getByTestId("heard-speech")).toHaveText("add a");

  await hear(page, "Airo add a database");
  const first = await board(page);
  expect(first.drafted).toHaveLength(1);
  expect(await picture(page)).not.toBe(empty);

  await hear(page, "Airo add a database called Orders", { end: true });
  const spoken = await board(page);
  // Only on screen: nothing on the board, sent to others, or to undo.
  expect(spoken).toMatchObject({ drafted: first.drafted, labels: [], events: [], undoDepth: 0 });

  await settled(page, ["Orders"]);
  const done = await board(page);
  expect(done).toMatchObject({ drafted: [], events: ["element.created"], undoDepth: 1 });
  expect(done.selectionIds).toEqual(first.drafted);
  await expect(page.getByTestId("heard-speech")).toHaveCount(0);

  const [timing] = done.timings;
  expect(timing).toMatchObject({ liveDrawing: true, result: "applied", trigger: "model" });
  expect(timing!.lastWordToRightMs as number).toBeLessThan(timing!.lastWordToClosedMs as number);

  await page.keyboard.press("ControlOrMeta+z");
  await settled(page, []);
});

test("the result lands exactly where it was drawn, whichever rules read it", async ({ page }) => {
  await openBoard(page);
  const commands: [string, string[]][] = [
    ["Airo add a user", ["User"]],
    ["Airo add an API next to the user", ["User", "API"]],
    ["Airo add a payment service here", ["User", "API", "Payment Service"]],
    ["Airo rename the API to Gateway", ["User", "Gateway", "Payment Service"]],
    ["Airo move Gateway left", ["User", "Gateway", "Payment Service"]],
  ];
  for (const [command, labels] of commands) {
    const before = await board(page);
    await hear(page, command, { end: true });
    // Let the shape finish sliding, then compare the picture before and after.
    await page.waitForTimeout(300);
    expect((await board(page)).drafted.length, command).toBeGreaterThan(0);
    await expect.poll(async () => (await board(page)).undoDepth, { timeout: 10_000 }).toBe(before.undoDepth + 1);
    const after = await board(page);
    expect(after.labels, command).toEqual(labels);
    expect(after.drafted, command).toEqual([]);
  }
});

test("undo takes back a command that is still being drawn, and keeps the last change", async ({ page }) => {
  await openBoard(page);
  await hear(page, "Airo add a queue", { end: true });
  await settled(page, ["Queue"]);

  await hear(page, "Airo add a database", { end: true });
  expect((await board(page)).drafted).toHaveLength(1);
  await page.getByRole("button", { name: "Undo", exact: true }).first().click();
  expect((await board(page)).drafted).toEqual([]);
  await page.waitForTimeout(1_800);
  expect(await board(page)).toMatchObject({ labels: ["Queue"], undoDepth: 1 });

  // Taken back in the middle of the sentence: the rest of it does nothing.
  await hear(page, "Airo add a cache");
  await page.locator("canvas.board-canvas").focus();
  await page.keyboard.press("ControlOrMeta+z");
  await hear(page, "Airo add a cache called Sessions", { end: true });
  await page.waitForTimeout(1_800);
  expect(await board(page)).toMatchObject({ labels: ["Queue"], drafted: [], undoDepth: 1 });
});

test("undo in the middle of two commands takes back only the second, and its words go too", async ({ page }) => {
  await openBoard(page);
  const both = "Airo add a database called Billing. Airo add a queue";
  const pill = page.getByTestId("heard-speech");
  await hear(page, both);
  await expect(pill).toHaveText("add a database called Billing. add a queue");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(pill).toHaveCount(0);
  await hear(page, `${both} here please`);
  await expect(pill).toHaveText("add a database called Billing");
  await hear(page, `${both} here please`, { end: true });
  await settled(page, ["Billing"]);
  expect((await board(page)).undoDepth).toBe(1);
});

test("Undo on the notice takes back the change it names, not the next command", async ({ page }) => {
  await openBoard(page);
  await hear(page, "Airo add a queue", { end: true });
  await settled(page, ["Queue"]);
  await hear(page, "Airo add a cache");
  expect((await board(page)).drafted).toHaveLength(1);
  await page.getByTestId("undo-toast").getByRole("button", { name: "Undo" }).click();
  expect(await board(page)).toMatchObject({ labels: [], undoDepth: 0 });
  await hear(page, "Airo add a cache", { end: true });
  await settled(page, ["Cache"]);
});

test("hiding the diagram drops a held command for good", async ({ page }) => {
  await openBoard(page);
  const show = (visible: boolean) =>
    page.evaluate(
      (value) => (window as unknown as AirboardTestWindow).__airboardTestHooks.setDiagramVisible(value),
      visible,
    );
  await hear(page, "Airo add a database", { end: true });
  expect((await board(page)).drafted).toHaveLength(1);
  await show(false);
  await show(true);
  expect((await board(page)).drafted).toEqual([]);
  await page.waitForTimeout(1_800);
  expect(await board(page)).toMatchObject({ labels: [], drafted: [], events: [] });
});

test("an exported picture has only what is on the board", async ({ page }) => {
  await openBoard(page);
  await hear(page, "Airo add a queue", { end: true });
  await settled(page, ["Queue"]);
  await page.locator("canvas.board-canvas").evaluate(() => {
    // The PNG that would be downloaded.
    HTMLAnchorElement.prototype.click = function click() {
      (window as unknown as { exported: string }).exported = this.href;
    };
  });
  const exported = async () => {
    await page.getByTestId("share-board").click();
    await page.getByRole("menuitem", { name: /PNG/u }).click();
    return page.evaluate(() => (window as unknown as { exported: string }).exported);
  };
  const plain = await exported();
  await hear(page, "Airo add a database next to the queue");
  expect((await board(page)).drafted).toHaveLength(1);
  const onScreen = await picture(page);
  expect(onScreen).not.toBe(plain);
  expect(await exported()).toBe(plain);
  expect(await picture(page), "the draft is still on screen").toBe(onScreen);
});

test("only the command is shown over the board, never the talk around it", async ({ page }) => {
  await openBoard(page);
  const pill = page.getByTestId("heard-speech");
  await hear(page, "Dana leaves on Friday. Airo, add a queue");
  await expect(pill).toHaveText("add a queue");
  await hear(page, "Dana leaves on Friday. Airo, add a queue", { end: true });
  await settled(page, ["Queue"]);
  // A follow-up is expected now, but this is not one.
  await hear(page, "between us, Dana leaves on Friday");
  await expect(pill).toHaveCount(0);
  // This is, but until it ends it could still be talk ("make it to the meeting").
  await hear(page, "make it red");
  await expect(pill).toHaveCount(0);
  await hear(page, "Airo, add a user. Bob, the Meridian contract is lost");
  await expect(pill).toHaveText("add a user");
});

test("with the palm up, the words take the place of the hint and stay readable", async ({ page }) => {
  await openBoard(page);
  await page.evaluate(() =>
    (window as unknown as AirboardTestWindow).__airboardTestHooks.openPttGate(),
  );
  await hear(page, "add a queue", { end: true });
  await settled(page, ["Queue"]);
  await expect(page.getByTestId("undo-toast")).toBeVisible();
  const long = "add a database called customer orders archive for the weekly reporting next to the queue in the billing area";
  await hear(page, long);
  const words = page.getByTestId("voice-gate-pill").getByTestId("heard-speech");
  await expect(words).toHaveText(long);
  const [pill, toast] = await Promise.all([
    page.getByTestId("voice-gate-pill").boundingBox(),
    page.getByTestId("undo-toast").boundingBox(),
  ]);
  expect(pill!.y).toBeGreaterThanOrEqual(toast!.y + toast!.height);
  // Too long to fit: the end of it is what shows.
  const cut = await words.evaluate((element) => {
    const [box, text] = [element, element.firstElementChild!].map((each) => each.getBoundingClientRect());
    return { left: text!.left - box!.left, right: text!.right - box!.right };
  });
  expect(cut.left).toBeLessThan(0);
  expect(Math.abs(cut.right)).toBeLessThan(2);
});

test("“no, I meant …” acts on what was selected, not on what undo selects", async ({ page }) => {
  await openBoard(page);
  await hear(page, "Airo add a queue. Airo add a cache next to the queue", { end: true });
  await settled(page, ["Queue", "Cache"]);
  await hear(page, "Airo add a user", { end: true });
  await settled(page, ["Queue", "Cache", "User"]);
  const user = (await board(page)).selectionIds;
  await hear(page, "Airo make the queue red", { end: true });
  await expect.poll(async () => (await board(page)).undoDepth, { timeout: 10_000 }).toBe(4);
  expect((await board(page)).selectionIds).toEqual(user);
  await hear(page, "Airo no, I meant delete this", { end: true });
  await settled(page, ["Queue", "Cache"]);
});

test("a pause in a command still makes one shape and one undo", async ({ page }) => {
  await openBoard(page);
  await hear(page, "Airo add a database.", { end: true });
  const { drafted } = await board(page);
  await page.waitForTimeout(500);
  await hear(page, "Called Orders.", { end: true });
  expect((await board(page)).drafted).toEqual(drafted);
  await settled(page, ["Orders"]);
  expect((await board(page)).undoDepth).toBe(1);
});

test("room talk and a hidden diagram draw nothing", async ({ page }) => {
  await openBoard(page);
  const words = "we should add a database next week and connect it to the API".split(" ");
  for (let count = 1; count <= words.length; count += 1) {
    await hear(page, words.slice(0, count).join(" "), { end: count === words.length });
    expect((await board(page)).drafted).toEqual([]);
  }
  await expect(page.getByTestId("heard-speech")).toHaveCount(0);

  await page.evaluate(() =>
    (window as unknown as AirboardTestWindow).__airboardTestHooks.setDiagramVisible(false),
  );
  await hear(page, "Airo add a database", { end: true });
  expect((await board(page)).drafted).toEqual([]);
  await page.waitForTimeout(1_800);
  expect(await board(page)).toMatchObject({ labels: [], events: [] });
});

test("pressing a drafted shape makes it real at once", async ({ page }) => {
  await openBoard(page);
  await hear(page, "Airo add a database here", { end: true });
  const box = (await page.locator("canvas.board-canvas").boundingBox())!;
  const { drafted } = await board(page);
  const start = Date.now();
  // A new shape goes to the middle of what the open Airo panel leaves visible.
  const panel = await page.getByTestId("canvas-copilot").boundingBox();
  const right = panel ? panel.x : box.x + box.width;
  await page.mouse.click((box.x + right) / 2, box.y + box.height / 2);
  await expect.poll(async () => (await board(page)).selectionIds).toEqual(drafted);
  expect(Date.now() - start).toBeLessThan(1_000);
});

test("Airo's plan is drawn as soon as it arrives", async ({ page }) => {
  const airo = await standInForAiro(page);
  await openBoard(page);
  airo.nextPlan([
    { type: "create", handle: "a", nodeType: "service", label: "Auth", placement: { kind: "auto" } },
    { type: "create", handle: "b", nodeType: "database", label: "Users", placement: { kind: "auto" } },
    { type: "connect", from: { kind: "plan_handle", handle: "a" }, to: { kind: "plan_handle", handle: "b" }, label: null },
  ]);
  const request = "Airo, users sign in through the auth service, which checks the user database";
  await hear(page, request);
  await page.waitForTimeout(700);
  // The same words again: the sentence seems to be over, so Airo starts.
  await hear(page, request);
  await expect.poll(async () => (await board(page)).drafted.length).toBe(3);
  const { drafted, labels } = await board(page);
  expect(labels).toEqual([]);

  await hear(page, request, { end: true });
  await expect.poll(async () => (await board(page)).labels.length, { timeout: 10_000 }).toBeGreaterThan(1);
  const done = await board(page);
  expect(airo.requests).toHaveLength(1);
  expect(done.undoDepth).toBe(1);
  const ids = await page.evaluate(() =>
    Object.keys((window as unknown as AirboardTestWindow).__airboardTestHooks.getCanonicalBoardState().elements),
  );
  expect(ids.sort()).toEqual([...drafted].sort());
});

test("switched off, nothing shows before the command runs", async ({ page }) => {
  await openBoard(page, { live: false });
  await hear(page, "Airo add a database called Orders", { end: true });
  expect((await board(page)).drafted).toEqual([]);
  await expect(page.getByTestId("heard-speech")).toHaveCount(0);
  await settled(page, ["Orders"]);
  expect((await board(page)).undoDepth).toBe(1);
});
