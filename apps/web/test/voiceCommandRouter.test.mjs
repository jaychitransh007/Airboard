import assert from "node:assert/strict";
import test from "node:test";

import { readFileSync } from "node:fs";

import {
  VOICE_ANSWER_WINDOW_MS,
  VOICE_COALESCE_ACTIVITY_HOLD_MS,
  VOICE_COALESCE_HOLD_MS,
  VOICE_COALESCE_CONTINUATION_MAX_HOLD_MS,
  VOICE_COALESCE_MAX_HOLD_MS,
  VOICE_COALESCE_LATE_GATED_FINAL_MS,
  VOICE_COALESCE_TRAILING_GRACE_MS,
  VOICE_FOLLOW_UP_WINDOW_MS,
  VoiceCommandCoalescer,
  VoiceCommandRouter,
  coalescerInterimText,
  isAnswerShapedUtterance,
  wordsToShow,
  isBoardFollowUpUtterance,
  isCommandContinuationUtterance,
  soundsMeantForAiro,
} from "../src/features/board/voiceCommandRouter.ts";
import { isCompleteLocalEditCommand } from "../src/features/board/immediateVoiceCommands.ts";

const MEETING_NEGATIVES = JSON.parse(
  readFileSync(new URL("../../../evals/voice-intent/meeting-negatives.v1.json", import.meta.url), "utf8"),
).utterances.map((utterance) => utterance.text);

function makeRouter(startMs = 100_000) {
  let clock = startMs;
  const router = new VoiceCommandRouter({ now: () => clock });
  return {
    router,
    tick: (ms) => {
      clock += ms;
    },
  };
}

test("wake-word transcripts route exactly one command with the wake stripped", () => {
  const { router } = makeRouter();
  const { decisions, wakeDetected } = router.handleFinalTranscript("Airo, add a circle here");
  assert.equal(wakeDetected, true);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].channel, "wake");
  assert.equal(decisions[0].command, "add a circle here");
});

test("plain meeting talk routes nothing", () => {
  const { router } = makeRouter();
  const { decisions, wakeDetected } = router.handleFinalTranscript(
    "so the user hits the payment API",
  );
  assert.equal(decisions.length, 0);
  assert.equal(wakeDetected, false);
});

test("a wake-only turn arms the next transcript (carryover)", () => {
  const { router, tick } = makeRouter();
  assert.equal(router.handleFinalTranscript("Airo").decisions.length, 0);
  tick(1_000);
  const { decisions } = router.handleFinalTranscript("add a user here");
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].command, "add a user here");
});

test("an open push-to-talk gate outranks the wake router — exactly one decision", () => {
  const { router } = makeRouter();
  router.openGate({ mode: "ptt" });
  const { decisions } = router.handleFinalTranscript("Airo, add a queue here");
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].channel, "gated-ptt");
  // Wake prefix stripped even on the gated path.
  assert.equal(decisions[0].command, "add a queue here");
});

test("Airboard entity mentions do not split a gated semantic narrative", () => {
  const { router } = makeRouter();
  const narrative =
    "User makes a request to Airboard, and, uh, then the authentication service gets fired, and, uh, then user lands to the Airboard page. So create a flow diagram for this.";

  const ambient = router.handleFinalTranscript(narrative);
  assert.equal(ambient.wakeDetected, false);
  assert.deepEqual(ambient.decisions, []);

  router.openGate({ mode: "ptt" });
  const gated = router.handleFinalTranscript(narrative);
  assert.equal(gated.wakeDetected, false);
  assert.equal(gated.decisions.length, 1);
  assert.equal(gated.decisions[0].channel, "gated-ptt");
  assert.equal(gated.decisions[0].command, narrative);
});

test("a leading wake routes one narrative while preserving inner Airboard mentions", () => {
  const { router } = makeRouter();
  const narrative =
    "User makes a request to Airboard, and, uh, then the authentication service gets fired, and, uh, then user lands to the Airboard page. So create a flow diagram for this.";
  const routed = router.handleFinalTranscript(`Airo, ${narrative}`);

  assert.equal(routed.wakeDetected, true);
  assert.equal(routed.decisions.length, 1);
  assert.equal(routed.decisions[0].channel, "wake");
  assert.equal(routed.decisions[0].command, narrative);
});

test("an open gate routes multiple utterances until it closes", () => {
  const { router, tick } = makeRouter();
  router.openGate({ mode: "ptt" });
  assert.equal(router.handleFinalTranscript("add a user here").decisions.length, 1);
  tick(500);
  assert.equal(router.handleFinalTranscript("add an API here").decisions.length, 1);
});

test("a closed gate routes exactly one utterance inside its grace window", () => {
  const { router, tick } = makeRouter();
  router.openGate({ mode: "ptt" });
  router.closeGate("ptt");
  tick(800); // inside the 1600ms ptt grace
  const first = router.handleFinalTranscript("add a database here");
  assert.equal(first.decisions.length, 1);
  assert.equal(first.decisions[0].channel, "gated-ptt");
  // Room talk after the grace gate was used is not routed: the grace gate is
  // single-use. (A command-shaped sentence would still route, but through the
  // follow-up window, not the gate — see the follow-up tests.)
  const second = router.handleFinalTranscript("so that is the payments flow");
  assert.equal(second.decisions.length, 0, "grace gate must be single-use");
  assert.equal(router.snapshot, null);
});

test("a closed gate past its grace window routes nothing and expires", () => {
  const { router, tick } = makeRouter();
  router.openGate({ mode: "ptt" });
  router.closeGate("ptt");
  tick(2_000); // past 1600ms
  const { decisions } = router.handleFinalTranscript("add a database here");
  assert.equal(decisions.length, 0);
  assert.equal(router.snapshot, null);
});

test("speech that begins inside a gate still executes when its final transcript arrives late", () => {
  const { router, tick } = makeRouter();
  router.openGate({ mode: "ptt" });
  router.noteSpeechActivity();
  router.closeGate("ptt");
  tick(5_000); // provider finalization is later than the normal 1600ms gate grace
  const { decisions } = router.handleFinalTranscript("add a database here");
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].channel, "gated-ptt");
  assert.equal(decisions[0].command, "add a database here");
  assert.equal(router.snapshot, null, "the captured utterance consumes the gate exactly once");
});

test("an abandoned captured utterance expires instead of routing later room speech", () => {
  const { router, tick } = makeRouter();
  router.openGate({ mode: "ptt" });
  router.noteSpeechActivity();
  router.closeGate("ptt");
  tick(16_000);
  const { decisions } = router.handleFinalTranscript("add a database here");
  assert.equal(decisions.length, 0);
});

test("scoped gates normalize the utterance and carry the stroke id", () => {
  const { router } = makeRouter();
  router.openGate({ mode: "scoped", strokeId: "stroke-7" });
  const { decisions } = router.handleFinalTranscript("rename to Payments");
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].channel, "gated-scoped");
  assert.equal(decisions[0].command, "rename selected to Payments");
  assert.equal(decisions[0].strokeId, "stroke-7");
});

test("scoped grace is long enough for grab-release-speak", () => {
  const { router, tick } = makeRouter();
  router.openGate({ mode: "scoped", strokeId: "s1" });
  router.closeGate("scoped");
  tick(6_000); // within the 8000ms scoped grace
  const { decisions } = router.handleFinalTranscript("delete");
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].command, "delete selected");
});

test("closing a gate that is not open is a no-op; snapshot reflects open state", () => {
  const { router } = makeRouter();
  router.closeGate("ptt");
  assert.equal(router.snapshot, null);
  router.openGate({ mode: "scoped", strokeId: "s2" });
  assert.deepEqual(router.snapshot, { mode: "scoped", strokeId: "s2", open: true });
  router.closeGate("ptt"); // wrong mode — ignored
  assert.equal(router.snapshot.open, true);
  router.closeGate("scoped");
  assert.equal(router.snapshot.open, false);
});

test("reset drops gates and wake carryover", () => {
  const { router } = makeRouter();
  router.handleFinalTranscript("Airo"); // arms carryover
  router.openGate({ mode: "ptt" });
  router.reset();
  assert.equal(router.snapshot, null);
  const { decisions } = router.handleFinalTranscript("add a user here");
  assert.equal(decisions.length, 0, "carryover must not survive reset");
});

test("an open palm gate keeps routing every sentence while held (with speech activity)", () => {
  const { router, tick } = makeRouter();
  router.openGate({ mode: "ptt" });
  tick(300);
  router.noteSpeechActivity();
  tick(900);
  const first = router.handleFinalTranscript("add a user");
  assert.equal(first.decisions[0]?.channel, "gated-ptt");
  assert.deepEqual(router.snapshot, { mode: "ptt", open: true }, "captured utterance must not consume an open gate");
  tick(1_500);
  router.noteSpeechActivity();
  tick(900);
  const second = router.handleFinalTranscript("users sign in through the auth service");
  assert.equal(second.decisions.length, 1);
  assert.equal(second.decisions[0].channel, "gated-ptt");
  assert.equal(second.decisions[0].command, "users sign in through the auth service");
  tick(1_500);
  router.noteSpeechActivity();
  router.closeGate("ptt");
  tick(3_000);
  const late = router.handleFinalTranscript("the cache sits in front of it");
  assert.equal(late.decisions[0]?.channel, "gated-ptt", "speech begun under the palm still lands after the drop");
  assert.equal(router.snapshot, null);
});

test("speech that began before the palm went up is not grabbed by the gate", () => {
  const { router, tick } = makeRouter();
  router.noteSpeechActivity(); // a normal sentence to the room starts
  tick(1_200);
  router.noteSpeechActivity();
  router.openGate({ mode: "ptt" }); // palm raised just after finishing it
  tick(400);
  router.noteSpeechActivity();
  const { decisions } = router.handleFinalTranscript("so that is how billing works today");
  assert.equal(decisions.length, 0);
  assert.equal(router.snapshot?.open, true, "the gate stays open for the real command");
  tick(500);
  router.noteSpeechActivity();
  tick(800);
  const command = router.handleFinalTranscript("add a billing service");
  assert.equal(command.decisions[0]?.channel, "gated-ptt");
});

test("speech starting within the short lead before the gate opens still belongs to it", () => {
  const { router, tick } = makeRouter();
  router.noteSpeechActivity();
  tick(200);
  router.openGate({ mode: "ptt" });
  tick(700);
  const { decisions } = router.handleFinalTranscript("add a database");
  assert.equal(decisions[0]?.channel, "gated-ptt");
});

test("an explicit speech-start timestamp decides ownership", () => {
  const { router, tick } = makeRouter(50_000);
  tick(1_000);
  router.openGate({ mode: "ptt" }); // opened at 51_000
  router.noteSpeechStart(50_000); // VAD says speech began a second earlier
  assert.equal(router.handleFinalTranscript("we shipped it last week").decisions.length, 0);
  router.noteSpeechStart(51_100);
  assert.equal(router.handleFinalTranscript("add a cache").decisions[0]?.channel, "gated-ptt");
});

test("an abandoned interim does not make the next utterance look old", () => {
  const { router, tick } = makeRouter();
  router.noteSpeechActivity(); // interim that never finalizes
  tick(5_000);
  router.openGate({ mode: "ptt" });
  tick(200);
  router.noteSpeechActivity();
  tick(800);
  assert.equal(router.handleFinalTranscript("add a queue").decisions[0]?.channel, "gated-ptt");
});

test("follow-up window: a command-shaped next sentence routes without a wake word", () => {
  const { router, tick } = makeRouter();
  assert.equal(router.handleFinalTranscript("Airo, add a database").decisions.length, 1);
  assert.equal(router.windows.followUpOpen, true);
  tick(3_000);
  const next = router.handleFinalTranscript("and connect it to the API");
  assert.equal(next.decisions.length, 1);
  assert.equal(next.decisions[0].channel, "follow-up");
  assert.equal(next.decisions[0].wakePhrase, "follow-up");
  assert.equal(next.decisions[0].command, "and connect it to the API");
  tick(4_000); // the follow-up itself restarts the window
  const third = router.handleFinalTranscript("Rename it to Orders.");
  assert.equal(third.decisions[0]?.channel, "follow-up");
  tick(2_000);
  assert.equal(router.handleFinalTranscript("the billing one").decisions[0]?.channel, "follow-up");
});

test("follow-up window: room talk is ignored and closes the window; fillers do not", () => {
  const { router, tick } = makeRouter();
  router.handleFinalTranscript("Airo, add a database");
  tick(1_000);
  assert.equal(router.handleFinalTranscript("um").decisions.length, 0);
  assert.equal(router.windows.followUpOpen, true, "a filler keeps the window");
  assert.equal(router.handleFinalTranscript("so anyway the numbers look good").decisions.length, 0);
  assert.equal(router.windows.followUpOpen, false);
  assert.equal(router.handleFinalTranscript("add a cache").decisions.length, 0, "window closed by room talk");
});

test("follow-up window expires", () => {
  const { router, tick } = makeRouter();
  router.handleFinalTranscript("Airo, add a database");
  tick(VOICE_FOLLOW_UP_WINDOW_MS + 1);
  assert.equal(router.handleFinalTranscript("add a cache").decisions.length, 0);
  assert.equal(router.handleFinalTranscript("make sure the API is up").decisions.length, 0);
});

test("follow-up window: idioms and narration are not commands", () => {
  const { router, tick } = makeRouter();
  for (const talk of ["make sure we ship on Friday", "let's move on", "the arrow keys are broken", "so call it done"]) {
    router.handleFinalTranscript("Airo, add a database");
    tick(500);
    assert.equal(router.handleFinalTranscript(talk).decisions.length, 0, talk);
  }
});

test("follow-up window: meeting imperatives never route, real board follow-ups do", () => {
  const meetingImperatives = [
    "please rename the branch before you merge it",
    "delete the feature flag once the rollout completes",
    "move the config into the environment file instead",
    "remove the console logs before shipping please",
    "make a note that we owe legal a response by Friday",
    "create a ticket for the flaky test and assign it to me",
    "add Priya to the invite when you get a chance",
    "place the order before the discount expires",
    "insert a slide about churn after the revenue one",
    "draw a line under it and let's move on",
    "please add your input on the proposal",
    "add the document to the shared drive",
    "make an end of it and ship",
    "make it black and white for the printout",
    "select all the options that apply in the form",
    "please distribute the meeting minutes after this call",
    "and then move the API to the new cluster next sprint",
  ];
  for (const talk of [...meetingImperatives, ...MEETING_NEGATIVES]) {
    const { router, tick } = makeRouter();
    router.handleFinalTranscript("Airo, add a database");
    tick(2_000);
    assert.deepEqual(router.handleFinalTranscript(talk).decisions, [], talk);
    assert.equal(isBoardFollowUpUtterance(talk), false, talk);
  }
  for (const followUp of [
    "add a cache",
    "and connect it to the API",
    "make it red",
    "rename it to Orders",
    "delete the database",
    "can you also connect it to the API",
    "now delete that",
    "add a box called Friday",
    "scratch that",
    "no, I meant a cache",
    "the billing one",
  ]) {
    const { router, tick } = makeRouter();
    router.handleFinalTranscript("Airo, add a database");
    tick(2_000);
    assert.equal(router.handleFinalTranscript(followUp).decisions[0]?.channel, "follow-up", followUp);
  }
});

test("noteCommandSettled restarts the follow-up window from when the result landed", () => {
  const { router, tick } = makeRouter();
  router.handleFinalTranscript("Airo, create a diagram where a user calls the API");
  tick(6_000); // planner time
  router.noteCommandSettled();
  tick(6_000);
  assert.equal(router.handleFinalTranscript("add a cache").decisions[0]?.channel, "follow-up");
});

test("answer window takes the next sentence of any shape, once", () => {
  const { router, tick } = makeRouter();
  assert.equal(router.handleFinalTranscript("billing").decisions.length, 0);
  router.openAnswerWindow();
  assert.equal(router.windows.answerOpen, true);
  tick(4_000);
  const answer = router.handleFinalTranscript("Billing, I think.");
  assert.equal(answer.decisions.length, 1);
  assert.equal(answer.decisions[0].channel, "answer");
  assert.equal(answer.decisions[0].wakePhrase, "answer");
  assert.equal(answer.decisions[0].command, "Billing, I think.");
  assert.equal(router.windows.answerOpen, false);
  tick(500);
  // Afterwards only command-shaped follow-ups route.
  assert.equal(router.handleFinalTranscript("and the other thing is pricing").decisions.length, 0);
});

test("answer window ignores asides and long talk, and closes after one answer", () => {
  const { router, tick } = makeRouter();
  router.openAnswerWindow();
  for (const aside of [
    "hmm let me think about that",
    "sorry Bob, go ahead",
    "I'm not sure we should even have that service in the diagram at all honestly",
    "We should let Priya go",
    "Between us, we may lose the Meridian contract",
  ]) {
    assert.equal(router.handleFinalTranscript(aside).decisions.length, 0, aside);
    assert.equal(router.windows.answerOpen, true, `${aside} leaves the question open`);
    tick(500);
  }
  assert.equal(router.handleFinalTranscript("Orders").decisions[0]?.channel, "answer");
  assert.equal(router.windows.answerOpen, false);
  tick(500);
  assert.equal(router.handleFinalTranscript("Payments").decisions.length, 0, "one answer only");

  // A long but command-shaped answer is still an answer.
  router.openAnswerWindow();
  const long = "connect the billing service to the payments API and the ledger database please";
  assert.equal(isAnswerShapedUtterance(long), true);
  assert.equal(router.handleFinalTranscript(long).decisions[0]?.channel, "answer");
});

test("answer window expires and is closed by a wake command", () => {
  const { router, tick } = makeRouter();
  router.openAnswerWindow();
  tick(VOICE_ANSWER_WINDOW_MS + 1);
  assert.equal(router.handleFinalTranscript("the billing service").decisions.length, 0);

  router.openAnswerWindow(5_000);
  const wake = router.handleFinalTranscript("Airo, delete the payments service");
  assert.equal(wake.decisions[0]?.channel, "wake");
  assert.equal(router.windows.answerOpen, false);
  router.openAnswerWindow();
  router.closeAnswerWindow();
  assert.equal(router.windows.answerOpen, false);
});

test("a gate-claimed turn drops a stale bare-wake carryover", () => {
  const { router, tick } = makeRouter();
  router.handleFinalTranscript("Airo");
  router.openGate({ mode: "ptt" });
  assert.equal(router.handleFinalTranscript("add a user").decisions[0]?.channel, "gated-ptt");
  router.closeGate("ptt");
  tick(VOICE_FOLLOW_UP_WINDOW_MS + 2_000);
  assert.equal(router.handleFinalTranscript("we should talk to legal").decisions.length, 0);
});

test("mid-sentence wakes and mishearings route through the router", () => {
  const { router, tick } = makeRouter();
  const cases = [
    ["And now Airo, add a database", "add a database"],
    ["so as I was saying airo add a cache", "add a cache"],
    ["Thanks Airo. Add a queue.", "Add a queue."],
    ["Hey Arrow, add a user", "add a user"],
    ["Aero rename the API to Gateway", "rename the API to Gateway"],
  ];
  for (const [transcript, command] of cases) {
    tick(VOICE_FOLLOW_UP_WINDOW_MS + 1);
    const { decisions } = router.handleFinalTranscript(transcript);
    assert.equal(decisions.length, 1, transcript);
    assert.equal(decisions[0].channel, "wake", transcript);
    assert.equal(decisions[0].command, command, transcript);
  }
  for (const talk of [
    "Arrow keys are broken in the editor",
    "Aero dynamics is a different team",
    "the Airboard page loads after sign in",
    "draw an arrow here on the whiteboard later",
    "I told Airo about it yesterday",
    "I told the team Airo can add a database for us",
    "did you see airo delete the database",
  ]) {
    tick(VOICE_FOLLOW_UP_WINDOW_MS + 1);
    assert.equal(router.handleFinalTranscript(talk).decisions.length, 0, talk);
  }
});

test("reset closes the follow-up and answer windows", () => {
  const { router } = makeRouter();
  router.handleFinalTranscript("Airo, add a database");
  router.openAnswerWindow();
  router.reset();
  assert.deepEqual(router.windows, { followUpOpen: false, answerOpen: false });
  assert.equal(router.handleFinalTranscript("add a cache").decisions.length, 0);
});

/* ---------------------------- VoiceCommandCoalescer ---------------------------- */

function makeCoalescer(overrides = {}) {
  let clock = 0;
  let nextId = 1;
  const timers = new Map();
  const flushed = [];
  const infos = [];
  const holds = [];
  const coalescer = new VoiceCommandCoalescer({
    onFlush: (decision, info) => {
      flushed.push(decision);
      infos.push(info);
    },
    onHold: (decision) => holds.push(decision.command),
    now: () => clock,
    setTimer: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { at: clock + ms, callback });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
    ...overrides,
  });
  const tick = (ms) => {
    const target = clock + ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      clock = due[1].at;
      due[1].callback();
    }
    clock = target;
  };
  return { coalescer, flushed, infos, holds, tick, now: () => clock };
}

const wakeDecision = (command, transcript = `Airo, ${command}`) => ({
  channel: "wake",
  command,
  transcript,
  wakePhrase: "Airo",
});

test("coalescer merges a continuation spoken after a thinking pause", () => {
  const { coalescer, flushed, tick } = makeCoalescer();
  coalescer.push(wakeDecision("add a database"));
  tick(600);
  assert.equal(flushed.length, 0);
  assert.equal(coalescer.offerContinuation("Called Orders."), true);
  tick(VOICE_COALESCE_HOLD_MS - 1);
  assert.equal(flushed.length, 0, "a merge starts a fresh hold");
  tick(1);
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].command, "add a database called Orders.");
  assert.equal(flushed[0].channel, "wake");
  assert.equal(flushed[0].transcript, "Airo, add a database Called Orders.");
});

test("coalescer flushes after the hold when nothing follows", () => {
  const { coalescer, flushed, tick } = makeCoalescer();
  coalescer.push(wakeDecision("add a database"));
  tick(VOICE_COALESCE_HOLD_MS - 1);
  assert.equal(flushed.length, 0);
  tick(1);
  assert.equal(flushed.length, 1, "a lone command runs ~1.2 s after its final");
  assert.equal(coalescer.offerContinuation("called Orders"), false, "too late: nothing is held");
  coalescer.noteSpeechActivity(); // no-op with nothing held
  tick(10_000);
  assert.equal(flushed.length, 1);
});

test("coalescer: speech activity keeps the command held through a real thinking pause", () => {
  // "Airo, add a database… [1.5 s pause] …called Orders" with a 1.2 s ASR
  // end-of-turn: the first final lands 1.2 s into the pause, the speaker
  // resumes 0.3 s later, interims stream, and the continuation's final lands
  // 1.2 s + finalization after the last word.
  const { coalescer, flushed, tick } = makeCoalescer();
  coalescer.push(wakeDecision("add a database"));
  tick(500); // first interim of "called Orders"
  coalescer.noteSpeechActivity();
  tick(300);
  coalescer.noteSpeechActivity();
  tick(300); // last interim; speech ends
  coalescer.noteSpeechActivity();
  tick(1_400); // end-of-turn silence + finalization
  assert.equal(flushed.length, 0, "still held while the continuation finalizes");
  assert.equal(coalescer.offerContinuation("called Orders"), true);
  tick(VOICE_COALESCE_HOLD_MS);
  assert.deepEqual(flushed.map((d) => d.command), ["add a database called Orders"]);
});

test("coalescer: speech activity cannot stretch a hold past the hard cap", () => {
  const { coalescer, flushed, tick } = makeCoalescer();
  coalescer.push(wakeDecision("add a database"));
  for (let elapsed = 0; elapsed < VOICE_COALESCE_MAX_HOLD_MS + 2_000; elapsed += 200) {
    coalescer.noteSpeechActivity();
    tick(200);
    if (flushed.length) break;
  }
  assert.equal(flushed.length, 1);
  assert.ok(VOICE_COALESCE_ACTIVITY_HOLD_MS < VOICE_COALESCE_MAX_HOLD_MS);
});

test("coalescer: room talk finalizing during a hold is never merged and ends the stretch", () => {
  const { coalescer, flushed, tick } = makeCoalescer();
  coalescer.push(wakeDecision("add a database"));
  tick(300);
  coalescer.noteSpeechActivity();
  tick(1_000);
  for (const talk of [
    "which honestly is where everything breaks",
    "okay so that is the database guys",
    "nice",
    "great",
    "to be honest",
    "after the call",
    "add the slides to the drive",
  ]) {
    assert.equal(coalescer.offerContinuation(talk), false, talk);
  }
  tick(VOICE_COALESCE_HOLD_MS);
  assert.deepEqual(flushed.map((d) => d.command), ["add a database"]);

  // Same with the palm gate open: room talk is not a continuation.
  coalescer.setGateOpen(true);
  coalescer.push({ channel: "gated-ptt", command: "add a database", transcript: "add a database", wakePhrase: "push-to-talk" });
  assert.equal(coalescer.offerContinuation("okay so that is the database guys"), false);
  coalescer.push({ channel: "gated-ptt", command: "nice", transcript: "nice", wakePhrase: "push-to-talk" });
  assert.deepEqual(flushed.map((d) => d.command), ["add a database", "add a database"]);
  coalescer.setGateOpen(false);
  tick(1_000);
  assert.deepEqual(flushed.map((d) => d.command), ["add a database", "add a database", "nice"]);
});

test("continuation shapes", () => {
  for (const fragment of [
    "called Orders",
    "named the billing service",
    "and connect it to the API",
    "then make it blue",
    "next to the API",
    "right next to the cache",
    "between the user and the API",
    "in red",
    "to the API",
  ]) {
    assert.equal(isCommandContinuationUtterance(fragment, "add a database"), true, fragment);
  }
  assert.equal(isCommandContinuationUtterance("Payments", "rename to"), true);
  assert.equal(isCommandContinuationUtterance("Payments", "add a database"), false);
  assert.equal(isCommandContinuationUtterance("add a cache", "add a database"), false);
  for (const talk of MEETING_NEGATIVES) {
    assert.equal(isCommandContinuationUtterance(talk, "add a database"), false, talk);
  }
});

test("coalescer never merges a sentence with its own wake word", () => {
  const { coalescer, flushed, tick } = makeCoalescer();
  coalescer.push(wakeDecision("add a database"));
  tick(300);
  assert.equal(coalescer.offerContinuation("Airo, add a cache"), false);
  coalescer.push(wakeDecision("add a cache"));
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].command, "add a database");
  tick(VOICE_COALESCE_HOLD_MS);
  assert.deepEqual(flushed.map((d) => d.command), ["add a database", "add a cache"]);
});

test("coalescer does not merge an unaddressed fresh imperative but merges a connective one", () => {
  const { coalescer, flushed, tick } = makeCoalescer();
  coalescer.push(wakeDecision("add a database"));
  assert.equal(coalescer.offerContinuation("add the slides to the drive"), false);
  assert.equal(coalescer.offerContinuation("and connect it to the API"), true);
  tick(VOICE_COALESCE_HOLD_MS);
  assert.equal(flushed[0].command, "add a database and connect it to the API");
});

test("coalescer holds longer while the palm gate is open and flushes on palm drop", () => {
  const { coalescer, flushed, tick } = makeCoalescer();
  coalescer.setGateOpen(true);
  coalescer.push({ channel: "gated-ptt", command: "add a database", transcript: "add a database", wakePhrase: "push-to-talk" });
  tick(1_500);
  assert.equal(flushed.length, 0, "2 s hold while the palm is up");
  coalescer.push({ channel: "gated-ptt", command: "called Orders", transcript: "called Orders", wakePhrase: "push-to-talk" });
  tick(1_900);
  assert.equal(flushed.length, 0);
  coalescer.setGateOpen(false);
  tick(299);
  assert.equal(flushed.length, 0);
  tick(1);
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].command, "add a database called Orders");
  assert.equal(flushed[0].channel, "gated-ptt");
});

test("coalescer keeps separate gated imperatives as separate commands", () => {
  const { coalescer, flushed, tick } = makeCoalescer();
  coalescer.setGateOpen(true);
  const gated = (command) => ({ channel: "gated-ptt", command, transcript: command, wakePhrase: "push-to-talk" });
  coalescer.push(gated("add a user"));
  tick(1_000);
  coalescer.push(gated("add a database"));
  assert.deepEqual(flushed.map((d) => d.command), ["add a user"]);
  coalescer.setGateOpen(false);
  tick(300);
  assert.deepEqual(flushed.map((d) => d.command), ["add a user", "add a database"]);
});

test("coalescer merges follow-up fragments, re-normalizes scoped commands, and flushes undo at once", () => {
  const { coalescer, flushed, tick } = makeCoalescer();
  coalescer.push({ channel: "gated-scoped", command: "rename to", transcript: "rename to", wakePhrase: "hold-to-edit", strokeId: "s1" });
  coalescer.push({ channel: "gated-scoped", command: "Payments", transcript: "Payments", wakePhrase: "hold-to-edit", strokeId: "s1" });
  tick(VOICE_COALESCE_HOLD_MS);
  assert.equal(flushed[0].command, "rename selected to Payments");
  assert.equal(flushed[0].strokeId, "s1");

  coalescer.push(wakeDecision("undo"));
  assert.equal(flushed.length, 2, "undo does not wait");
  assert.equal(flushed[1].command, "undo");
});

test("coalescer flush and cancel", () => {
  const { coalescer, flushed, tick } = makeCoalescer();
  coalescer.push(wakeDecision("add a database"));
  assert.equal(coalescer.flush()?.command, "add a database");
  assert.equal(coalescer.pending, null);
  coalescer.push(wakeDecision("add a cache"));
  coalescer.cancel();
  tick(5_000);
  assert.deepEqual(flushed.map((d) => d.command), ["add a database"]);
  assert.equal(coalescer.offerContinuation("um"), false);
});

test("expectsFollowUp reflects the follow-up and answer windows", () => {
  const { router, tick } = makeRouter();
  assert.equal(router.expectsFollowUp(), false);
  router.handleFinalTranscript("Airo, add a database");
  assert.equal(router.expectsFollowUp(), true);
  tick(VOICE_FOLLOW_UP_WINDOW_MS + 1);
  assert.equal(router.expectsFollowUp(), false);
  router.openAnswerWindow();
  assert.equal(router.expectsFollowUp(), true);
});

/* ------------------------- Coalescer latency (W1, W3, W4, W6) ------------------------- */

const gatedDecision = (command, channel = "gated-ptt") => ({
  channel,
  command,
  transcript: command,
  wakePhrase: channel === "gated-ptt" ? "push-to-talk" : "hold-to-edit",
});

test("coalescer flush info: timer, merge and the reason for every flush", () => {
  const { coalescer, flushed, infos, tick } = makeCoalescer();
  // A lone command: the hold runs out.
  coalescer.push(wakeDecision("add a database"));
  tick(VOICE_COALESCE_HOLD_MS);
  assert.deepEqual(infos[0], {
    heldMs: VOICE_COALESCE_HOLD_MS,
    merged: false,
    mergeCount: 0,
    flushReason: "timer",
    lastInterimAgoMs: null,
  });

  // A merged command: heldMs counts from the first hold, not the merge.
  coalescer.push(wakeDecision("add a database"));
  tick(500);
  coalescer.noteSpeechActivity("called");
  tick(700);
  assert.equal(coalescer.offerContinuation("called Orders"), true);
  tick(VOICE_COALESCE_HOLD_MS);
  assert.equal(flushed[1].command, "add a database called Orders");
  assert.deepEqual(infos[1], {
    heldMs: 1_200 + VOICE_COALESCE_HOLD_MS,
    merged: true,
    mergeCount: 1,
    flushReason: "timer",
    lastInterimAgoMs: 700 + VOICE_COALESCE_HOLD_MS,
  });

  // A new routed command flushes the held one.
  coalescer.push(wakeDecision("add a user"));
  tick(100);
  coalescer.push(wakeDecision("add a cache"));
  assert.equal(infos[2].flushReason, "new-command");
  assert.equal(infos[2].heldMs, 100);

  // Undo runs at once (and the held cache flushes first).
  coalescer.push(wakeDecision("undo"));
  assert.deepEqual(infos.slice(3).map((info) => info.flushReason), ["new-command", "immediate"]);
  assert.equal(infos[4].heldMs, 0);

  // Explicit flush.
  coalescer.push(wakeDecision("add a queue"));
  coalescer.flush();
  assert.equal(infos[5].flushReason, "explicit");

  // Palm drop.
  coalescer.setGateOpen(true);
  coalescer.push(gatedDecision("add a service"));
  tick(500);
  coalescer.setGateOpen(false);
  tick(VOICE_COALESCE_TRAILING_GRACE_MS);
  assert.equal(infos[6].flushReason, "gate-drop");
  assert.equal(infos[6].heldMs, 500 + VOICE_COALESCE_TRAILING_GRACE_MS);

  // Room talk ends a stretched hold.
  coalescer.push(wakeDecision("add a gateway"));
  tick(300);
  coalescer.noteSpeechActivity("which honestly");
  tick(400);
  assert.equal(coalescer.offerContinuation("which honestly is where everything breaks"), false);
  tick(VOICE_COALESCE_HOLD_MS);
  assert.equal(infos[7].flushReason, "room-talk");
  assert.equal(flushed.length, 8);
});

test("W3: a gated final that arrives after the palm dropped flushes after the late-final hold", () => {
  const { coalescer, flushed, infos, tick } = makeCoalescer();
  coalescer.setGateOpen(true);
  coalescer.setGateOpen(false);
  // The router sends the late final through the grace-window gate.
  coalescer.push(gatedDecision("add a database"));
  tick(VOICE_COALESCE_LATE_GATED_FINAL_MS - 1);
  assert.equal(flushed.length, 0);
  tick(1);
  assert.equal(flushed.length, 1, "800 ms, not the 1.2 s hold");
  assert.equal(infos[0].flushReason, "gate-drop");

  // Same for hold-to-edit.
  coalescer.push({ ...gatedDecision("add a note", "gated-scoped"), strokeId: "s1" });
  tick(VOICE_COALESCE_LATE_GATED_FINAL_MS);
  assert.equal(flushed.length, 2);
});

test("W3: palm dropped in a thinking pause, continuation resumes after the late final, still merges", () => {
  const { coalescer, flushed, infos, tick } = makeCoalescer();
  coalescer.setGateOpen(true);
  tick(1_200);
  coalescer.setGateOpen(false); // palm drops at 1.2 s, mid-pause
  tick(1_000);
  coalescer.push(gatedDecision("add a database")); // Flux final at 2.2 s
  tick(500);
  coalescer.noteSpeechActivity("called"); // first interim of the resumed speech at 2.7 s
  tick(600);
  assert.equal(flushed.length, 0);
  assert.equal(coalescer.offerContinuation("called Orders"), true); // 3.3 s
  tick(VOICE_COALESCE_HOLD_MS);
  assert.deepEqual(flushed.map((d) => d.command), ["add a database called Orders"]);
  assert.equal(infos[0].merged, true);
});

test("W3: speech right after a late gated final still extends the hold and merges the continuation", () => {
  const { coalescer, flushed, tick } = makeCoalescer();
  coalescer.setGateOpen(true);
  coalescer.setGateOpen(false);
  coalescer.push(gatedDecision("add a cache"));
  tick(200);
  coalescer.noteSpeechActivity("called");
  tick(VOICE_COALESCE_TRAILING_GRACE_MS);
  assert.equal(flushed.length, 0, "an interim within the grace keeps it held");
  tick(1_000);
  coalescer.noteSpeechActivity("called Orders");
  tick(1_400);
  assert.equal(flushed.length, 0);
  assert.equal(coalescer.offerContinuation("called Orders"), true);
  tick(VOICE_COALESCE_HOLD_MS);
  assert.deepEqual(flushed.map((d) => d.command), ["add a cache called Orders"]);
});

test("W3: a wake-word final still holds the full 1.2 s; a final while the palm is up keeps the gate hold", () => {
  const { coalescer, flushed, tick } = makeCoalescer();
  coalescer.push(wakeDecision("add a database"));
  tick(VOICE_COALESCE_TRAILING_GRACE_MS);
  assert.equal(flushed.length, 0);
  tick(VOICE_COALESCE_HOLD_MS - VOICE_COALESCE_TRAILING_GRACE_MS);
  assert.equal(flushed.length, 1);

  coalescer.setGateOpen(true);
  coalescer.push(gatedDecision("add a cache"));
  tick(1_500);
  assert.equal(flushed.length, 1, "palm still up: the gate hold applies");
});

const withImmediate = () => makeCoalescer({
  flushImmediately: (decision) => isCompleteLocalEditCommand(decision.command),
});

test("W4: complete local edits run at once; creates and open-ended commands keep the hold", () => {
  assert.equal(isCompleteLocalEditCommand("make it red"), true);
  assert.equal(isCompleteLocalEditCommand("delete this"), true);
  assert.equal(isCompleteLocalEditCommand("delete selected"), true);
  assert.equal(isCompleteLocalEditCommand("make it bigger"), true);
  assert.equal(isCompleteLocalEditCommand("zoom to fit"), true);
  // A named target can still be narrowed by "… called Orders" / "… next to the API".
  assert.equal(isCompleteLocalEditCommand("delete the cache"), false);
  assert.equal(isCompleteLocalEditCommand("delete the box"), false);
  assert.equal(isCompleteLocalEditCommand("make the database blue"), false);
  assert.equal(isCompleteLocalEditCommand("focus on the cache"), false);
  assert.equal(isCompleteLocalEditCommand("add a database"), false);
  assert.equal(isCompleteLocalEditCommand("rename it to Foo"), false);
  assert.equal(isCompleteLocalEditCommand("move it left"), false);
  assert.equal(isCompleteLocalEditCommand("connect the API to the cache"), false);

  const { coalescer, flushed, infos, holds, tick } = withImmediate();
  coalescer.push(wakeDecision("make it red"));
  assert.deepEqual(flushed.map((d) => d.command), ["make it red"], "flushes at 0 ms");
  assert.equal(infos[0].flushReason, "immediate");
  coalescer.push(wakeDecision("delete this"));
  assert.equal(flushed.length, 2);
  assert.deepEqual(holds, [], "an immediate command is never offered for speculation");

  coalescer.push(wakeDecision("add a database"));
  assert.equal(flushed.length, 2, "a create keeps the hold");
  tick(VOICE_COALESCE_HOLD_MS);
  assert.equal(flushed.length, 3);
});

for (const [head, tail] of [
  ["delete the box", "called Orders"],
  ["delete the cache", "next to the API"],
  ["delete the database", "below the cache"],
  ["delete the arrow", "from the API"],
  ["make the database blue", "next to the API"],
  ["focus on the cache", "next to the API"],
]) {
  test(`W4: a named-target edit keeps the hold so "${tail}" merges into "${head}"`, () => {
    const { coalescer, flushed, infos, tick } = withImmediate();
    coalescer.push(wakeDecision(head));
    assert.equal(flushed.length, 0, "not flushed at once");
    tick(300);
    coalescer.noteSpeechActivity(tail.split(" ")[0]);
    tick(600);
    assert.equal(coalescer.offerContinuation(tail), true);
    tick(VOICE_COALESCE_HOLD_MS);
    assert.deepEqual(flushed.map((d) => d.command), [`${head} ${tail}`]);
    assert.equal(infos[0].merged, true);
  });
}

test("W4: with the palm open a complete edit still holds", () => {
  const { coalescer, flushed, tick } = withImmediate();
  coalescer.setGateOpen(true);
  coalescer.push(gatedDecision("make it red"));
  tick(1_000);
  assert.equal(flushed.length, 0);
  coalescer.setGateOpen(false);
  tick(VOICE_COALESCE_TRAILING_GRACE_MS);
  assert.deepEqual(flushed.map((d) => d.command), ["make it red"]);
});

test("W4: a dangling command holds even when the predicate says complete", () => {
  const { coalescer, flushed, tick } = makeCoalescer({ flushImmediately: () => true });
  coalescer.push(wakeDecision("rename it to"));
  assert.equal(flushed.length, 0);
  assert.equal(coalescer.offerContinuation("Payments"), true);
  tick(VOICE_COALESCE_HOLD_MS);
  assert.deepEqual(flushed.map((d) => d.command), ["rename it to Payments"]);
});

test("W4: a connective follow-up after an immediate edit is its own command", () => {
  const { coalescer, flushed, tick } = withImmediate();
  coalescer.push(wakeDecision("make it red"));
  assert.equal(flushed.length, 1);
  // Nothing is held any more, so the follow-up is not merged into it.
  assert.equal(coalescer.offerContinuation("and connect it to the API"), false);
  coalescer.push({
    channel: "follow-up",
    command: "and connect it to the API",
    transcript: "and connect it to the API",
    wakePhrase: "follow-up",
  });
  tick(VOICE_COALESCE_HOLD_MS);
  assert.deepEqual(flushed.map((d) => d.command), ["make it red", "and connect it to the API"]);
});

test("W6: an interim that carries the wake word flushes the held command at once", () => {
  const { coalescer, flushed, infos, tick } = makeCoalescer();
  coalescer.push(wakeDecision("add a database"));
  tick(400);
  coalescer.noteSpeechActivity("Airo, add a");
  assert.deepEqual(flushed.map((d) => d.command), ["add a database"]);
  assert.equal(infos[0].flushReason, "wake-interim");
  assert.equal(infos[0].heldMs, 400);

  // An ordinary interim only extends the hold.
  coalescer.push(wakeDecision("add a cache"));
  tick(1_000);
  coalescer.noteSpeechActivity("called");
  tick(VOICE_COALESCE_HOLD_MS);
  assert.equal(flushed.length, 1);
  tick(VOICE_COALESCE_ACTIVITY_HOLD_MS);
  assert.equal(flushed.length, 2);
  assert.equal(infos[1].flushReason, "timer");

  // Activity reported without text (a late interim of the finalized turn) only extends.
  coalescer.push(wakeDecision("add a queue", "Airo, add a queue"));
  coalescer.noteSpeechActivity();
  assert.equal(flushed.length, 2);
  tick(VOICE_COALESCE_ACTIVITY_HOLD_MS);
  assert.equal(flushed.length, 3);
});

test("W6: a bare wake word interim (narration about Airo) only extends the hold", () => {
  const { coalescer, flushed, tick } = makeCoalescer();
  coalescer.push(wakeDecision("add a database"));
  tick(400);
  coalescer.noteSpeechActivity("Airo");
  assert.equal(flushed.length, 0, "\"Airo\" alone does not flush");
  tick(300);
  coalescer.noteSpeechActivity("Airo is great");
  tick(300);
  assert.equal(coalescer.offerContinuation("Airo is great"), false);
  assert.equal(flushed.length, 0, "the room-talk final leaves the hold in place");
  tick(400);
  coalescer.noteSpeechActivity("called");
  tick(500);
  assert.equal(coalescer.offerContinuation("called Orders"), true);
  tick(VOICE_COALESCE_HOLD_MS);
  assert.deepEqual(flushed.map((d) => d.command), ["add a database called Orders"]);
});

test("W6: a late interim of the finalized turn is only activity; a new turn's interim can flush", () => {
  assert.equal(coalescerInterimText("Airo, add a", 3, 3), undefined);
  assert.equal(coalescerInterimText("Airo, add a", 4, 3), "Airo, add a");
  assert.equal(coalescerInterimText("Airo, add a", undefined, 3), "Airo, add a");
  assert.equal(coalescerInterimText("Airo, add a", 0, undefined), "Airo, add a");

  const { coalescer, flushed } = makeCoalescer();
  coalescer.push(wakeDecision("add a database", "Airo, add a database"));
  // Flux sends one more interim of turn 3 after its final.
  coalescer.noteSpeechActivity(coalescerInterimText("Airo, add a database", 3, 3));
  assert.equal(flushed.length, 0, "the finalized turn's own words do not flush it");
  coalescer.noteSpeechActivity(coalescerInterimText("Airo, add a cache", 4, 3));
  assert.deepEqual(flushed.map((d) => d.command), ["add a database"]);
});

test("onHold fires for a new held command, on a merge and on a gate change, never for undo or cancel", () => {
  const { coalescer, holds, tick } = makeCoalescer();
  coalescer.push(wakeDecision("add a database"));
  assert.deepEqual(holds, ["add a database"]);
  coalescer.offerContinuation("called Orders");
  assert.deepEqual(holds, ["add a database", "add a database called Orders"]);
  coalescer.offerContinuation("which honestly is where everything breaks");
  assert.equal(holds.length, 2, "room talk does not change the held command");
  coalescer.setGateOpen(true);
  assert.equal(holds.length, 3);
  coalescer.setGateOpen(false);
  tick(VOICE_COALESCE_TRAILING_GRACE_MS);
  coalescer.push(wakeDecision("undo"));
  coalescer.push(wakeDecision("cancel"));
  assert.equal(holds.length, 4);
  // A merge through the push path (gated continuation).
  coalescer.setGateOpen(true);
  coalescer.push(gatedDecision("add a user"));
  coalescer.push(gatedDecision("called Priya"));
  assert.deepEqual(holds.slice(-2), ["add a user", "add a user called Priya"]);
});

test("peek says what a final would do, on any channel, and changes nothing", () => {
  const cases = [
    ["wake", "Airo, add a circle here", () => {}],
    ["wake", "Hey Airo, add a database and connect it to the API", () => {}],
    ["wake", "so then Airo, delete the queue", () => {}],
    ["gate", "add a circle here", ({ router }) => {
      router.openGate("ptt");
      router.noteSpeechActivity();
    }],
    ["follow-up", "connect it to the API", ({ router }) => {
      router.handleFinalTranscript("Airo, add a database");
      router.noteCommandSettled();
    }],
    ["nothing", "we should add a database next week", () => {}],
    ["nothing", "Airo", () => {}],
  ];
  for (const [channel, transcript, prepare] of cases) {
    const peeked = makeRouter();
    const plain = makeRouter();
    prepare(peeked);
    prepare(plain);
    const words = transcript.split(" ");
    let last = [];
    words.forEach((_, index) => {
      last = peeked.router.peek(words.slice(0, index + 1).join(" "));
    });
    const { decisions } = plain.router.handleFinalTranscript(transcript);
    assert.deepEqual(last, decisions, transcript);
    assert.equal(decisions.length > 0, channel !== "nothing", transcript);
    assert.deepEqual(peeked.router.handleFinalTranscript(transcript).decisions, decisions, `${transcript}, after peeking`);
  }

  // Said before the command, the name alone still addresses the next sentence.
  const { router } = makeRouter();
  router.handleFinalTranscript("Airo");
  assert.equal(router.peek("add a circle").length, 1);
  assert.equal(router.peek("add a circle").length, 1, "peeking didn't use the name up");
  assert.equal(router.handleFinalTranscript("add a circle").decisions.length, 1);
});

test("previewContinuation reads like the merge it announces, and leaves the hold alone", () => {
  const { coalescer, flushed, holds, tick } = makeCoalescer();
  assert.equal(coalescer.previewContinuation("called Orders"), null, "nothing is held");
  coalescer.push(wakeDecision("add a database"));
  const preview = coalescer.previewContinuation("Called Orders.");
  assert.equal(preview.command, "add a database called Orders.");
  assert.equal(coalescer.pending.command, "add a database");
  assert.equal(coalescer.previewContinuation("we ship on Friday"), null);
  assert.equal(coalescer.previewContinuation("Airo, called Orders"), null, "a new command");
  assert.equal(holds.length, 1);

  coalescer.offerContinuation("Called Orders.");
  assert.equal(coalescer.pending.command, preview.command);
  tick(VOICE_COALESCE_HOLD_MS);
  assert.equal(flushed[0].transcript, preview.transcript);
});

test("only live drawing keeps a command held past the limit, and only for its own continuation", () => {
  for (const [liveDrawing, words, ran] of [
    [true, "called customer orders archive", "add a database called customer orders archive"],
    [false, "called customer orders archive", "add a database"],
    [true, "so what did everyone do on the weekend", "add a database"],
  ]) {
    const { coalescer, flushed, tick } = makeCoalescer({ liveDrawing: () => liveDrawing });
    coalescer.push(wakeDecision("add a database"));
    for (let ms = 0; ms < VOICE_COALESCE_MAX_HOLD_MS + 1_000; ms += 500) {
      coalescer.noteSpeechActivity(words);
      tick(500);
    }
    coalescer.offerContinuation(words);
    tick(VOICE_COALESCE_CONTINUATION_MAX_HOLD_MS);
    assert.deepEqual(flushed.map(({ command }) => command), [ran]);
  }
});

test("only live drawing goes by when a follow-up began, and never reopens a closed window", () => {
  for (const [liveDrawing, routed] of [[true, 1], [false, 0]]) {
    let clock = 100_000;
    const router = new VoiceCommandRouter({ now: () => clock, liveDrawing: () => liveDrawing });
    const say = (words, ms) => {
      router.noteSpeechActivity();
      clock += ms;
      router.noteSpeechActivity();
      return router.handleFinalTranscript(words).decisions.length;
    };
    router.handleFinalTranscript("Airo, add a queue");
    clock += VOICE_FOLLOW_UP_WINDOW_MS - 500;
    assert.equal(say("make it red", 1_500), routed);

    router.handleFinalTranscript("Airo, add a queue");
    clock += 1_000;
    router.noteSpeechActivity();
    router.closeFollowUpWindow();
    assert.equal(router.handleFinalTranscript("make it red").decisions.length, 0);
    clock += VOICE_FOLLOW_UP_WINDOW_MS + 500;
    assert.equal(say("make it red", 500), 0, "began too late");

    // The same for a command after "Airo" and a pause, which counts for 10 s.
    router.handleFinalTranscript("Airo");
    clock += 9_000;
    assert.equal(say("add a database called customer orders", 2_000), routed);
  }
});

test("continuesHeldCommand has the last word on what joins a held command", () => {
  const asked = [];
  let answer = false;
  const { coalescer, flushed, tick } = makeCoalescer({
    continuesHeldCommand: (held, text, verdict) => {
      asked.push([held, text, verdict]);
      return answer;
    },
  });
  coalescer.push(wakeDecision("add a database"));
  assert.equal(coalescer.offerContinuation("next to the user"), false);
  answer = true;
  assert.equal(coalescer.offerContinuation("Orders"), true);
  assert.equal(coalescer.offerContinuation("No, thanks"), true);
  assert.deepEqual(asked.map(([, text, verdict]) => [text, verdict]), [
    ["next to the user", "joins"],
    ["Orders", "unclear"],
    ["No, thanks", "refused"],
  ]);
  tick(VOICE_COALESCE_HOLD_MS);
  assert.deepEqual(flushed.map(({ command }) => command), ["add a database Orders No, thanks"]);
});

test("a turn's name tells a late interim apart after the turn numbers start again", () => {
  assert.equal(coalescerInterimText("Airo, add a", "1.1:0", "1.1:0"), undefined);
  assert.equal(coalescerInterimText("Airo, add a", "1.2:0", "1.1:0"), "Airo, add a");
});

test("a board command without Airo's name is noticed, and meeting talk never is", () => {
  for (const said of [
    "Add a cache next to the API.",
    "Connect the user to the database.",
    "Can you add a queue?",
    // "Airo, add a cache" as the speech service often hears it.
    "It will add a cache.",
    "It'll add two boxes.",
    "Hey. I will add a cache.",
  ]) {
    assert.equal(soundsMeantForAiro(said), true, said);
  }
  for (const said of [
    "Euro, make it red.",
    "Error, connect the user to the database.",
    "It will connect the user to the database.",
    "Delete the cache.",
  ]) {
    assert.equal(soundsMeantForAiro(said), true, said);
  }
  for (const said of [
    ...MEETING_NEGATIVES,
    "The second one.", "Undo.", "Make it red.", "It will ship on Friday.",
    "I'll add the user to the group.",
    "I'll call the client back.",
    "Clear the cache and try again.",
    "Create a user in staging and try it yourself.",
    "Remove the server from the pool first.",
    "Put the user first and the rest follows.",
    "Make the client happy.",
    "Change the API key.",
    "It will show the user an error.",
    "Error. Undo.",
    "Error, remove the cache and try again.",
    "Error, put it on the list.",
  ]) {
    assert.equal(soundsMeantForAiro(said), false, said);
  }
});

test("an answer that picks something on the board is taken, whatever words it holds", () => {
  for (const answer of [
    "Yes, the email service please", "The one you just made", "The last one you added",
    "The one we just added", "Yes, that's the one we want", "Let’s go with the second one",
    "Next to the customer database", "To the right of customers", "The shipping service on the right",
    "I mean the customer database", "From the user to the invoice service", "It is the payments database",
    "Sure, the billing service", "Orders", "Customer orders", "The label is Payments", "Both of them please",
    "Yes", "Red", "The first one", "Billing, I think.", "Call it Checkout",
    "It should be Orders.", "Yes, it should be Orders.", "The label should be Orders.", "Sure, call it Orders.",
    "Perfect, make it red.", "Sure thing, make it the database.", "Can you connect it to the cache?",
    "Could you do the first one?", "Either will do.", "The API should connect to the database.",
    "Thanks, the billing one.", "The database is fine.",
  ]) {
    assert.equal(isAnswerShapedUtterance(answer), true, answer);
  }
});

test("talk to the room is not the answer, and leaves the question open", () => {
  for (const talk of [
    "Yeah, that makes sense.", "He is going to resign soon I think.", "Bob got fired.",
    "The salary is ninety thousand.", "The board wants the CEO out by March.", "Okay, thanks everyone.",
    "No problem.", "Can everyone see this?", "Sounds good.", "I agree.", "Good point.",
    "The client we lost last quarter.", "The decision we made on layoffs.", "The server at the restaurant was rude.",
    "He quit.", "One moment.", "There's someone at the door.",
    "Between us, we may lose the Meridian contract",
  ]) {
    const { router } = makeRouter();
    router.openAnswerWindow();
    assert.deepEqual(router.handleFinalTranscript(talk).decisions, [], talk);
    assert.equal(router.handleFinalTranscript("The billing service.").decisions[0]?.channel, "answer", talk);
  }
});

test("calling a person or connecting with one is not a board edit", () => {
  for (const talk of [
    "Call Priya and tell her the contract is dead", "Call Bob about his salary",
    "Connect with Priya about her visa", "And then call Dana", "Call the client about this", "Call them back",
  ]) {
    assert.equal(isBoardFollowUpUtterance(talk), false, talk);
  }
  for (const edit of ["Call it Payments", "call the box Orders", "connect with the database", "name this Dana",
    "Connect with arrows", "Connect with both", "Name everything Worker", "Name all of them Worker"]) {
    assert.equal(isBoardFollowUpUtterance(edit), true, edit);
  }
});

test("only the part of a command that is about the drawing is shown", () => {
  for (const [command, shown] of [
    ["add a user. Okay so moving on we need to talk about Priya's salary.", "add a user"],
    ["add a user. Bob, the Meridian contract is lost.", "add a user"],
    ["add a user okay so we need to talk about Priya's salary", "add a user"],
    ["add a user. Make it red. Priya is leaving. Add a queue.", "add a user. Make it red"],
    ["add a database. Called Orders. Next to the API.", "add a database. Called Orders. Next to the API"],
    ["users sign in through the auth service. It checks the user database.", "users sign in through the auth service. It checks the user database"],
    ["add a queue", "add a queue"],
    ["add a database. The client is suing us.", "add a database"],
    ["Okay. Login goes to the dashboard.", "Login goes to the dashboard"],
    ["add a user on the right so they can log in", "add a user on the right so they can log in"],
  ]) {
    assert.equal(wordsToShow(command), shown);
  }
  // Still being said: "add Priya to the invite" looks like an edit until its last word.
  assert.equal(wordsToShow("add a user. Add Priya to the", { finished: false }), "add a user");
  assert.equal(wordsToShow("add a user. Add a queue. And", { finished: false }), "add a user. Add a queue");
});
