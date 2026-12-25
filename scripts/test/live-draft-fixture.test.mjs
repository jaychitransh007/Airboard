import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  acceptDeepgramFinal,
  translateDeepgramFluxMessage,
} from "../../apps/api/src/transcription/deepgramFluxProtocol.ts";
import { validateLiveDrafts } from "../validate-eval-datasets.mjs";

const dataset = JSON.parse(
  await readFile(
    new URL("../../evals/live-drafts/deepgram-flux.v1.json", import.meta.url),
    "utf8",
  ),
);

/** The message Flux sent for a recorded event, as far as the app reads it. */
function turnInfo({ event, turn, confidence, text }) {
  return JSON.stringify({
    type: "TurnInfo",
    event,
    turn_index: turn,
    transcript: text,
    ...(confidence === undefined ? {} : { end_of_turn_confidence: confidence }),
  });
}

function countBy(cases, key) {
  const counts = {};
  for (const testCase of cases) {
    counts[key(testCase)] = (counts[key(testCase)] ?? 0) + 1;
  }
  return counts;
}

function problemsWith(change) {
  const changed = structuredClone(dataset);
  change(changed);
  const failures = [];
  validateLiveDrafts(changed, failures);
  return failures;
}

test("the recordings are all there", () => {
  assert.deepEqual(
    countBy(dataset.cases, ({ kind, endings }) => `${kind}/${endings}`),
    {
      "free_form/forced": 46,
      "pause/natural": 32,
      "simple/forced": 172,
      "simple/natural": 100,
      "wake/forced": 98,
    },
  );
  assert.deepEqual(
    Object.keys(countBy(dataset.cases, ({ voice }) => voice)).sort(),
    ["Aman", "Daniel", "Rishi", "Samantha"],
  );
});

test("every recorded event survives the production translation unchanged", () => {
  for (const testCase of dataset.cases) {
    const seenFinals = new Set();
    let finals = 0;
    for (const recorded of testCase.events) {
      const { events, finalDedupeKey } = translateDeepgramFluxMessage(turnInfo(recorded));
      assert.equal(events.length, 1, testCase.id);
      const [translated] = events;
      const isFinal = recorded.event === "EndOfTurn";
      assert.equal(translated.type, isFinal ? "final" : "partial", testCase.id);
      assert.equal(translated.transcript, recorded.text, testCase.id);
      assert.equal(translated.turnIndex, recorded.turn, testCase.id);
      assert.equal(translated.confidence, recorded.confidence, testCase.id);
      if (isFinal) {
        assert.ok(acceptDeepgramFinal(seenFinals, finalDedupeKey), testCase.id);
        finals += 1;
      }
    }
    assert.ok(finals >= 1, `${testCase.id} has no final`);
  }
});

test("a sentence cut in two by a pause is kept as two turns", () => {
  const cut = dataset.cases.filter(
    ({ kind, events }) => kind === "pause" && events.at(-1).turn > 0,
  );
  assert.equal(cut.length, 8);
});

test("the dataset validator accepts the recordings and names what is wrong", () => {
  assert.deepEqual(problemsWith(() => {}), []);

  for (const [change, expected] of [
    [(d) => { d.privacyClass = "customer"; }, /privacyClass must be synthetic/u],
    [(d) => { d.notes = "x"; }, /dataset has unexpected key notes/u],
    [(d) => { d.recordedWith.apiKey = "x"; }, /recordedWith has unexpected key apiKey/u],
    [(d) => { delete d.recordedWith.model; }, /recordedWith needs provider, model/u],
    [(d) => { d.cases = []; }, /cases must be non-empty/u],
    [(d) => { d.cases[1].id = d.cases[0].id; }, /duplicate case id/u],
    [(d) => { d.cases[0].kind = "ambient"; }, /unknown kind ambient/u],
    [(d) => { d.cases[0].endings = "cut"; }, /unknown endings cut/u],
    [(d) => { d.cases[0].forcedAt = [300]; }, /unexpected key forcedAt/u],
    [(d) => { d.cases[0].pauseMs = 700; }, /pauseMs when its kind is pause/u],
    [(d) => { d.cases[0].text = "Airo make it [[slnc 700]] red"; }, /without speech markup/u],
    [(d) => { d.cases[0].speechEndMs = 1.5; }, /speechEndMs must be a positive whole number/u],
    [(d) => { d.cases[0].events = []; }, /has no events/u],
    [(d) => { d.cases[0].events[0].event = "TurnResumed"; }, /unknown name TurnResumed/u],
    [(d) => { d.cases[0].events[0].words = []; }, /event 0 has unexpected key words/u],
    [(d) => { d.cases[0].events[0].text = ""; }, /only an EndOfTurn may be empty/u],
    [(d) => { d.cases[0].events[0].confidence = 7; }, /confidence must be between 0 and 1/u],
    [(d) => { d.cases[0].events[0].afterSpeechMs = 60_000; }, /event 1 goes back in time/u],
    [(d) => { d.cases[0].events[0].turn = 9; }, /event 1 goes back to an earlier turn/u],
    [(d) => { d.cases[0].events = d.cases[0].events.slice(0, 1); }, /needs a final with words/u],
    [(d) => { d.cases[0].endings = "none"; }, /unless its endings are none/u],
  ]) {
    const failures = problemsWith(change);
    assert.equal(failures.length, 1, `${expected}: ${failures.join("; ")}`);
    assert.match(failures[0], expected);
  }
});

test("a recording that never ended is allowed when it says so", () => {
  assert.deepEqual(
    problemsWith((d) => {
      d.cases[0].endings = "none";
      d.cases[0].events = d.cases[0].events.filter(({ event }) => event !== "EndOfTurn");
    }),
    [],
  );
});
