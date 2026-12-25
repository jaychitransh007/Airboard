import assert from "node:assert/strict";
import test from "node:test";
import { microphoneCommand } from "../src/features/board/microphoneMute.ts";
import { microphoneStatus, voiceFaultMessage } from "../src/features/board/microphoneStatus.ts";

const CHROME = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0 Safari/537.36";
const status = (input = {}) =>
  microphoneStatus({
    offReason: null,
    muted: false,
    service: "ready",
    link: "off",
    audioHeld: false,
    inputMuted: false,
    permission: "granted",
    cameraPermission: "granted",
    declined: false,
    end: null,
    userAgent: CHROME,
    ...input,
  });

test("only a running, unheld, unmuted session says Airo is listening", () => {
  const listening = status({ link: "listening" });
  assert.equal(listening.label, "Listening");
  assert.equal(listening.action, "mute");
  assert.match(listening.detail, /Deepgram, a speech service in the US/);
  for (const input of [
    { link: "starting" },
    { link: "reconnecting" },
    { link: "listening", audioHeld: true },
    { link: "listening", inputMuted: true },
    { link: "listening", muted: true },
    { link: "listening", offReason: "your workspace admin turned voice off." },
    {},
  ]) {
    assert.notEqual(status(input).kind, "listening", JSON.stringify(input));
  }
});

test("every reason Airo can't hear has its own name, explanation and way out", () => {
  const cases = [
    [{ offReason: "your workspace admin turned voice off." }, "off", "explain", /admin turned voice off/],
    [{ muted: true }, "muted", "unmute", /muted and hears nothing/],
    [{ link: "starting", audioHeld: true }, "held", "start-audio", /Click anywhere on the board/],
    [{ link: "listening", inputMuted: true }, "silenced", "mute", /muted on your computer/],
    [{ permission: "denied" }, "blocked", "explain", /turn Microphone on/],
    [{ permission: "denied", cameraPermission: "denied" }, "blocked", "explain", /turn Camera and Microphone on/],
    [{ service: "unavailable" }, "off", "explain", /isn't available right now/],
    [{ declined: true, permission: "prompt" }, "declined", "start", /didn't allow the microphone/],
    [{ end: { why: "paused", wakeable: true } }, "paused", "start", /long quiet stretch/],
    [{ end: { why: "other-tab", wakeable: true } }, "other-tab", "start", /other Airboard tab/],
    [{ end: { why: "failed", wakeable: true, message: "The line dropped." } }, "failed", "start", /^The line dropped\.$/],
    [{ end: { why: "failed", wakeable: false } }, "failed", "start", /stopped working/],
  ];
  for (const [input, kind, action, detail] of cases) {
    const result = status(input);
    assert.equal(result.kind, kind);
    assert.equal(result.action, action);
    assert.match(result.detail, detail);
  }
});

test("while the browser is still asking, voice is starting, not broken", () => {
  assert.equal(status({ permission: "prompt" }).kind, "starting");
  assert.equal(status({ service: "loading", permission: "prompt" }).kind, "starting");
});

test("a fault written for developers is not shown to the person at the board", () => {
  assert.match(voiceFaultMessage("Audio frames must contain PCM16 samples.", "INVALID_AUDIO_FRAME"), /stopped working/);
  assert.match(voiceFaultMessage("Realtime transcription failed.", undefined), /stopped working/);
  const limit = "You've used today's Airo voice minutes.";
  assert.equal(voiceFaultMessage(limit, "DAILY_VOICE_LIMIT"), limit);
});

test("mute and unmute are whole commands, never part of one", () => {
  for (const text of ["mute", "Mute.", "mute yourself", "mute the microphone", "please mute", "stop listening", "turn off the mic", "turn the mic off", "can you mute yourself please"]) {
    assert.equal(microphoneCommand(text), "mute", text);
  }
  for (const text of ["unmute", "start listening", "turn on the microphone", "turn the mic on"]) {
    assert.equal(microphoneCommand(text), "unmute", text);
  }
  for (const text of ["add a mute button", "mute the red box", "stop", "mute everyone", "rename it to mute", "stop listening to the queue"]) {
    assert.equal(microphoneCommand(text), null, text);
  }
});
