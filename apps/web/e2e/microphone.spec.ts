import { expect, test, type Page } from "@playwright/test";
import { launchOptionsWith } from "./support/launchOptions";
import { signIn } from "./support/signedInApi";
import { standInVoice } from "./support/voiceService";
import { type AirboardTestWindow } from "./support/testHooks";

/**
 * E2E path: whether Airo can hear, said on the board at all times, and the
 * microphone button that mutes it. The microphone, its audio worklet and the
 * voice socket run for real; only the speech service is a stand-in.
 */

// A fake microphone (it beeps), with permission given the way a person gives
// it: Chrome's own switch for tests also lifts its rule about clicking first.
// Without that switch only the full browser can open a microphone, not the
// headless shell that Playwright otherwise starts.
test.use({
  channel: process.env.AIRBOARD_E2E_CHANNEL ?? "chromium",
  launchOptions: launchOptionsWith(["--use-fake-device-for-media-stream"]),
});
test.describe.configure({ mode: "parallel" });

const ORIGIN = "http://127.0.0.1:3100";

function boardLabels(page: Page) {
  return page.evaluate(() =>
    (window as unknown as Partial<AirboardTestWindow>).__airboardTestHooks?.getBoardSummary().labels ?? [],
  );
}

async function openBoard(page: Page) {
  const api = await signIn(page, { boards: [{ title: "Voice", state: null }] });
  await page.goto(`/app/boards/${api.boardId("Voice")}`);
  await expect(page.getByTestId("share-board")).toBeVisible({ timeout: 30_000 });
}

const microphone = (page: Page) => page.getByTestId("microphone-button");
const notice = (page: Page) => page.getByTestId("airo-notice");

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem("airboard.onboarding.v1", "done"));
});

test("a board opened from a link hears without a click", async ({ page, context }) => {
  await context.grantPermissions(["microphone"], { origin: ORIGIN });
  await standInVoice(page, { sockets: false });
  // Chrome counts every look Playwright takes at the page as a click on it,
  // and so its own stand-in sockets. This one lives in the page, which says
  // in the console when the first sound reaches it, and whether it was clicked.
  await page.addInitScript(() => {
    const Socket = window.WebSocket;
    class SpeechSocket extends EventTarget {
      binaryType = "arraybuffer";
      bufferedAmount = 0;
      readyState = 0;
      constructor() {
        super();
        setTimeout(() => {
          this.readyState = 1;
          this.dispatchEvent(new Event("open"));
        });
      }
      send(message: unknown) {
        if (typeof message !== "string") {
          console.log(`first sound, clicked: ${navigator.userActivation.hasBeenActive}`);
          return;
        }
        const ready = { type: "transcription.ready", provider: "deepgram", model: "test-model", sampleRate: 16_000 };
        setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(ready) })));
      }
      close() {
        this.readyState = 3;
      }
    }
    window.WebSocket = new Proxy(Socket, {
      construct: (target, [url, ...rest]) =>
        String(url).includes("/transcription/ws") ? new SpeechSocket() : new target(url as string, ...(rest as [])),
    });
  });
  const api = await signIn(page, { boards: [{ title: "Voice", state: null }] });
  const heard = page.waitForEvent("console", { predicate: (message) => message.text().startsWith("first sound"), timeout: 40_000 });
  await page.goto(`/app/boards/${api.boardId("Voice")}`);
  expect((await heard).text()).toBe("first sound, clicked: false");
  await expect(microphone(page)).toHaveText("Listening");
});

test("the button says Airo is listening, where the sound goes, and a spoken command draws", async ({ page, context }) => {
  await context.grantPermissions(["microphone"], { origin: ORIGIN });
  const voice = await standInVoice(page);
  await openBoard(page);
  await expect(microphone(page)).toHaveText("Listening", { timeout: 20_000 });
  await expect(microphone(page)).toHaveAttribute("title", /goes to Deepgram, a speech service in the US/);
  await expect.poll(() => voice.bytesHeard, { timeout: 10_000 }).toBeGreaterThan(0);
  voice.say("Airo, add a database called Orders.");
  await expect.poll(() => boardLabels(page), { timeout: 10_000 }).toEqual(["Orders"]);
});

test("mute stops the sound at once, holds after a reload, and ends only with a click", async ({ page, context }) => {
  await context.grantPermissions(["microphone"], { origin: ORIGIN });
  const voice = await standInVoice(page);
  await openBoard(page);
  await expect(microphone(page)).toHaveText("Listening", { timeout: 20_000 });
  await expect.poll(() => voice.bytesHeard, { timeout: 10_000 }).toBeGreaterThan(0);

  await microphone(page).click();
  await expect(microphone(page)).toHaveText("Muted");
  await expect(notice(page)).toContainText("Airo is muted");
  const heardBefore = voice.bytesHeard;
  // Using the board doesn't bring it back.
  await page.locator("canvas.board-canvas").click({ position: { x: 300, y: 300 } });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(1_500);
  expect(voice.bytesHeard).toBe(heardBefore);
  expect(voice.streams).toHaveLength(1);

  await page.reload();
  await expect(microphone(page)).toHaveText("Muted", { timeout: 30_000 });
  await page.waitForTimeout(1_500);
  expect(voice.streams).toHaveLength(1);

  await microphone(page).click();
  await expect(microphone(page)).toHaveText("Listening", { timeout: 15_000 });
  expect(voice.streams).toHaveLength(2);
});

test("“Airo, mute” mutes, after doing what was asked before it", async ({ page, context }) => {
  await context.grantPermissions(["microphone"], { origin: ORIGIN });
  const voice = await standInVoice(page);
  await openBoard(page);
  await expect(microphone(page)).toHaveText("Listening", { timeout: 20_000 });
  voice.say("Airo, add a queue called Emails.");
  voice.say("Airo, mute.");
  await expect(microphone(page)).toHaveText("Muted");
  await expect.poll(() => boardLabels(page)).toEqual(["Emails"]);
  // Typing it turns voice back on.
  const box = page.getByTestId("intent-command-input");
  await box.fill("unmute");
  await box.press("Enter");
  await expect(microphone(page)).toHaveText("Listening", { timeout: 15_000 });
});

test("a mute in one tab holds in the others", async ({ page, context }) => {
  await context.grantPermissions(["microphone"], { origin: ORIGIN });
  await standInVoice(page);
  await openBoard(page);
  await expect(microphone(page)).toHaveText("Listening", { timeout: 20_000 });
  const other = await context.newPage();
  await other.goto(page.url());
  await expect(microphone(other)).toHaveText("Listening", { timeout: 30_000 });
  await expect(microphone(page)).toHaveText("In another tab");
  await microphone(other).click();
  await expect(microphone(page)).toHaveText("Muted");
});

test("a command without Airo's name gets a reminder that never repeats the words", async ({ page, context }) => {
  await context.grantPermissions(["microphone"], { origin: ORIGIN });
  const voice = await standInVoice(page);
  await openBoard(page);
  await expect(microphone(page)).toHaveText("Listening", { timeout: 20_000 });
  voice.say("We should tell the Zebra team about the budget.");
  await page.waitForTimeout(300);
  await expect(notice(page)).toHaveCount(0);
  voice.say("Add a cache next to the Zebra service.");
  await expect(notice(page)).toContainText("Start with its name");
  expect(await page.locator("body").innerText()).not.toMatch(/zebra/i);
  voice.say("Airo.");
  await expect(notice(page)).toContainText("Say what to draw");
});

test("what the room says after a command, or before Airo's name, never shows", async ({ page, context }) => {
  await context.grantPermissions(["microphone"], { origin: ORIGIN });
  const voice = await standInVoice(page);
  await page.addInitScript(() => window.localStorage.setItem("airboard.copilot.v2", "open"));
  await openBoard(page);
  await expect(microphone(page)).toHaveText("Listening", { timeout: 20_000 });
  const shown = () => page.locator("body").innerText();
  voice.say("We may lose the Zebra contract, so Airo, add a cache called Hot.");
  await expect.poll(() => boardLabels(page)).toEqual(["Hot"]);
  await expect(page.getByTestId("canvas-copilot")).toContainText("add a cache called Hot");
  expect(await shown()).not.toMatch(/zebra/i);
  // Right after a command the next one needs no "Airo", so these are weighed.
  for (const soFar of ["Between us", "Between us, the Zebra team", "Between us, the Zebra team is leaving"]) {
    voice.hear(soFar);
    await page.waitForTimeout(150);
    expect(await shown()).not.toMatch(/zebra|between us/i);
  }
  // Taken as a command, since "call" also names shapes, or cut short by the
  // speech service: the words still aren't repeated.
  for (const said of ["Remove Zebra from the project.", "Between us, the Zebra team is leaving."]) {
    voice.hear(said);
    voice.say(said);
    await page.waitForTimeout(1_500);
    expect(await shown()).not.toMatch(/zebra|between us/i);
  }
  expect(await boardLabels(page)).toEqual(["Hot"]);
});

test("a second board window opened beside a listening one doesn't listen too", async ({ page, context }) => {
  await context.grantPermissions(["microphone"], { origin: ORIGIN });
  await standInVoice(page);
  await openBoard(page);
  await expect(microphone(page)).toHaveText("Listening", { timeout: 20_000 });
  const beside = await context.newPage();
  // The person is still using the first window. Playwright gives every page focus.
  await beside.addInitScript(() => {
    document.hasFocus = () => false;
  });
  await beside.goto(page.url());
  await expect(microphone(beside)).toHaveText("In another tab", { timeout: 30_000 });
  await expect(microphone(page)).toHaveText("Listening");
});

test("a lost connection shows on the board until voice is back", async ({ page, context }) => {
  await context.grantPermissions(["microphone"], { origin: ORIGIN });
  const voice = await standInVoice(page);
  await openBoard(page);
  await expect(microphone(page)).toHaveText("Listening", { timeout: 20_000 });
  voice.down = true;
  voice.drop();
  await expect(microphone(page)).toHaveText("Reconnecting…");
  await expect(notice(page)).toContainText("can't hear you right now");
  voice.down = false;
  await expect(microphone(page)).toHaveText("Listening", { timeout: 20_000 });
  await expect(notice(page)).toContainText("listening again");
});

test("a blocked microphone is explained, typing works, and allowing it is enough to be heard", async ({ page, context }) => {
  // Chrome answers "Block" for a test that didn't grant the microphone.
  await standInVoice(page);
  await openBoard(page);
  await expect(microphone(page)).toHaveText("Mic blocked", { timeout: 20_000 });
  await expect(notice(page)).toContainText(/turn Microphone on/);
  await microphone(page).click();
  await expect(notice(page)).toBeVisible();
  const box = page.getByTestId("intent-command-input");
  await box.fill("add a user called Ana");
  await box.press("Enter");
  await expect.poll(() => boardLabels(page)).toEqual(["Ana"]);

  await context.grantPermissions(["microphone"], { origin: ORIGIN });
  await expect(microphone(page)).toHaveText("Listening", { timeout: 15_000 });
});
