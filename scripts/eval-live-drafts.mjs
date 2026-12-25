#!/usr/bin/env node

/**
 * Replays recorded speech, word update by word update, through live drawing
 * and checks what the presenter would have seen:
 *
 *   - how soon after the last word the right drawing is there, and stays;
 *   - how often something plainly wrong flashes up on the way;
 *   - that ordinary meeting talk never draws anything.
 *
 * Times are those of the recorded messages (speech service in India, computer
 * voices). A real microphone, the trip through our own server and drawing the
 * frame come on top.
 */
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { boardWith, labelOf, makeSpokenBoard, testEnv } from "../apps/web/test/support/spokenBoard.mjs";
import { classifyBrowserWakeTranscript } from "../apps/web/src/features/board/browserSpeech.ts";
import {
  commandForHeardSpeech,
  readLiveDraft,
} from "../apps/web/src/features/board/liveDraft/liveDraftReader.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const load = async (path) => JSON.parse(await readFile(resolve(ROOT, path), "utf8"));
const verbose = process.argv.includes("--verbose");

/** What must hold. The counts are floors, so the result can only get better. */
const LIMITS = {
  typicalMs: 100,
  slowMs: 350,
  wrongFlashesPer100: 3,
  /** Of the drawable commands, how many end exactly as spoken. The rest were misheard. */
  exact: {
    "simple/natural": 35,
    "simple/forced": 62,
    "pause/natural": 24,
    "wake/forced": 62,
    "free_form/forced": 1,
  },
  /**
   * Meeting lines that would draw something if the speaker stopped for half a
   * second at the worst place, right after a command and without the name.
   */
  meetingLinesWithAPause: 2,
};

/** "API" next to "API Gateway" and "User" next to "Client" make names easy to get wrong. */
const SHAPES = {
  User: "user", API: "api", "API Gateway": "api", Database: "database", "Billing Service": "process",
  "Login Service": "process", "Payment Service": "process", "Auth Service": "process", No: "square",
  Client: "user", Planner: "process", Circle: "ellipse", Checkout: "process", Frontend: "process",
  Backend: "process",
};
const SELECTED = ["shape-API"];

/** The differences between two boards as text; `kindOnly` leaves out names and places. */
function changes(before, elements, kindOnly = false) {
  const nameAt = (end) => (end.binding ? labelOf(elements[end.binding.elementId]) : "nothing");
  return Object.values(elements)
    .flatMap((element) => {
      const was = before.elements[element.id];
      if (element === was) return [];
      const { x, y, width, height } = element.transform;
      const label = labelOf(element).toLowerCase();
      if (element.status !== "active") return was ? [`delete ${labelOf(was)}`] : [];
      if (was) {
        const looks = [label, element.shapeKind, element.style, [x, y, width, height].map(Math.round)];
        return [`change ${labelOf(was)}${kindOnly ? "" : ` ${JSON.stringify(looks)}`}`];
      }
      const kind = `new ${element.shapeKind ?? element.kind}`;
      if (kindOnly) return [kind];
      return [
        element.kind === "connector"
          ? `${kind} "${label}" ${nameAt(element.start)} > ${nameAt(element.end)}`
          : `${kind} "${label}" at ${Math.round(x)},${Math.round(y)}`,
      ];
    })
    .sort();
}

/** What is on screen: the board with its drafts, faded shapes counted as deleted. */
function visible(spoken) {
  const { board, opacity } = spoken.screen();
  const elements = { ...board.elements };
  for (const [id, alpha] of opacity) {
    if (spoken.board().elements[id]?.status === "active" && alpha < 0.5) {
      elements[id] = { ...elements[id], status: "deleted" };
    }
  }
  return elements;
}

/** The board after the words as they were spoken, before anyone misheard them. */
function wantedBoard(board, text) {
  let ids = 0;
  return classifyBrowserWakeTranscript(text).commands.reduce(
    (state, { command }) => {
      const reading = readLiveDraft(commandForHeardSpeech(command), state, testEnv(), () => `wanted-${ids++}`);
      return reading.status === "draft" ? reading.after : state;
    },
    { board, selectedIds: SELECTED },
  ).board.elements;
}

function replay(testCase) {
  const board = boardWith(SHAPES);
  const wantedElements = wantedBoard(board, testCase.text);
  const wanted = changes(board, wantedElements).join("; ");
  const wantedKinds = new Set(changes(board, wantedElements, true));
  const spoken = makeSpokenBoard({ board, selectedIds: SELECTED });
  const start = spoken.clock.now() + 60_000;
  const seen = testCase.events.map(({ event, text, afterSpeechMs }) => {
    spoken.clock.advanceTo(start + afterSpeechMs);
    if (event === "EndOfTurn") spoken.final(text);
    else spoken.interim(text);
    const elements = visible(spoken);
    return {
      at: afterSpeechMs,
      text,
      shows: changes(board, elements).join("; "),
      kinds: changes(board, elements, true),
    };
  });
  spoken.clock.tick(10_000);
  const end = changes(board, visible(spoken)).join("; ");

  const wrong = seen.find(({ kinds }) => kinds.some((kind) => !wantedKinds.has(kind)));
  const exact = wanted !== "" && end === wanted;
  // The first moment from which on the right drawing never went away.
  const lastWrong = seen.findLastIndex(({ shows }) => shows !== wanted);
  return {
    id: testCase.id,
    group: `${testCase.kind}/${testCase.endings}`,
    drawable: wanted !== "",
    exact,
    rightAt: exact ? seen[lastWrong + 1]?.at ?? null : null,
    flash: wrong ? `"${wrong.text}" drew ${wrong.kinds.join(", ")}` : null,
    difference: exact ? null : `wanted ${wanted}\n         got    ${end}`,
  };
}

function percentile(values, share) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] : null;
}

/** Meeting lines that draw something: said straight through, or stopping after each word in turn. */
function meetingTalk(lines, { afterCommand, pauses }) {
  return lines.flatMap(({ id, text }) => {
    const words = text.split(/\s+/u);
    const stops = pauses ? words.map((_, index) => index + 1) : [words.length];
    for (const stop of stops) {
      const spoken = makeSpokenBoard({ board: boardWith(SHAPES), selectedIds: SELECTED });
      if (afterCommand) {
        spoken.say("Airo, add a queue");
        spoken.clock.tick(3_000);
      }
      const before = spoken.board();
      for (let count = 1; count <= stop; count += 1) {
        const heard = words.slice(0, count).join(" ");
        spoken.interim(heard);
        spoken.clock.tick(240);
        if (count === stop && pauses) {
          spoken.interim(heard);
          spoken.clock.tick(240);
          spoken.interim(heard);
        }
        const drawn = changes(before, visible(spoken));
        if (drawn.length > 0) return [`${id}: "${heard}" drew ${drawn.join("; ")}`];
      }
      if (pauses) continue;
      spoken.final(text);
      spoken.clock.tick(10_000);
      const changed = changes(before, visible(spoken));
      if (changed.length > 0) return [`${id}: the whole line did ${changed.join("; ")}`];
    }
    return [];
  });
}

const { cases } = await load("evals/live-drafts/deepgram-flux.v1.json");
const { utterances } = await load("evals/voice-intent/meeting-negatives.v1.json");
const problems = [];
const results = cases.map(replay);

console.log("Airboard live-drawing replay");
for (const group of [...new Set(results.map((result) => result.group))]) {
  const all = results.filter((result) => result.group === group);
  const drawable = all.filter((result) => result.drawable);
  const exact = drawable.filter((result) => result.exact);
  const times = exact.flatMap(({ rightAt }) => (rightAt === null ? [] : [rightAt]));
  const typical = percentile(times, 0.5);
  const slow = percentile(times, 0.95);
  console.log(
    `  ${group}: ${exact.length}/${drawable.length} exactly as spoken; right drawing ${typical} ms after speech, ${slow} ms in the slow case`,
  );
  if (exact.length < LIMITS.exact[group]) {
    problems.push(`${group}: ${exact.length} exact, was ${LIMITS.exact[group]}`);
  }
  // Only these have the service's own endings and no pause or lookalike name to wait for.
  if (group === "simple/natural" && (typical > LIMITS.typicalMs || slow > LIMITS.slowMs)) {
    problems.push(`${group}: right after ${typical} ms (limit ${LIMITS.typicalMs}), slow ${slow} ms (limit ${LIMITS.slowMs})`);
  }
  if (verbose) {
    for (const { id, difference } of drawable) if (difference) console.log(`       ${id}\n         ${difference}`);
  }
}

const flashes = results.filter(({ flash }) => flash);
const flashesPer100 = (flashes.length / results.length) * 100;
console.log(`  wrong flashes: ${flashes.length} of ${results.length}`);
for (const { id, flash } of flashes) console.log(`       ${id}: ${flash}`);
if (flashesPer100 > LIMITS.wrongFlashesPer100) problems.push(`${flashesPer100.toFixed(1)} wrong flashes per 100`);

const steady = [
  ...meetingTalk(utterances, { afterCommand: false, pauses: false }),
  ...meetingTalk(utterances, { afterCommand: true, pauses: false }),
  ...meetingTalk(utterances, { afterCommand: false, pauses: true }),
];
console.log(`  meeting talk that drew something: ${steady.length} of ${utterances.length} lines`);
problems.push(...steady.map((line) => `meeting talk: ${line}`));
const paused = meetingTalk(utterances, { afterCommand: true, pauses: true });
console.log(`  meeting talk that would, with a pause at the worst place right after a command: ${paused.length}`);
for (const line of paused) console.log(`       ${line}`);
if (paused.length > LIMITS.meetingLinesWithAPause) problems.push(`${paused.length} meeting lines draw after a pause`);

if (problems.length > 0) {
  console.log("Failed:");
  for (const problem of problems) console.log(`  - ${problem}`);
  process.exitCode = 1;
}
