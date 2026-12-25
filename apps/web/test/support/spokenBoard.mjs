/**
 * A board that listens: the voice router, the command hold and live drawing
 * wired together as in the board component, on a clock the test controls.
 * Commands run through the same reader the drafts use, so what is left to
 * the AI planner ends up in `planned` instead of on the board.
 */
import { createInitialBoardState, richTextToPlainText } from "@airboard/core";
import { ALL_SHAPES } from "../../src/features/board/creationToolCatalog.ts";
import { isCompleteLocalEditCommand } from "../../src/features/board/immediateVoiceCommands.ts";
import {
  commandForHeardSpeech,
  readLiveDraft,
} from "../../src/features/board/liveDraft/liveDraftReader.ts";
import { LiveDrawing } from "../../src/features/board/liveDraft/liveDrawing.ts";
import { createSceneElementForTool } from "../../src/features/board/sceneCreation.ts";
import { VoiceCommandCoalescer, VoiceCommandRouter } from "../../src/features/board/voiceCommandRouter.ts";

export function makeClock() {
  let time = 10_000;
  let nextId = 1;
  const timers = new Map();
  const advanceTo = (target) => {
    for (;;) {
      const due = [...timers].filter(([, { at }]) => at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      time = Math.max(time, due[1].at);
      due[1].callback();
    }
    time = Math.max(time, target);
  };
  return {
    now: () => time,
    setTimer: (callback, ms) => {
      timers.set(nextId, { at: time + ms, callback });
      return nextId++;
    },
    clearTimer: (id) => timers.delete(id),
    advanceTo,
    tick: (ms) => advanceTo(time + ms),
  };
}

export const testEnv = (overrides = {}) => ({
  boardSessionId: "board-under-test",
  reference: null,
  pointer: null,
  viewCenter: { x: 450, y: 300 },
  canvasWidth: 900,
  canvasHeight: 600,
  viewOrigin: { x: 0, y: 0 },
  strokeColor: "#111827",
  stampEmoji: "👍",
  tableSize: { rows: 3, columns: 3 },
  plannerAvailable: true,
  ...overrides,
});

/** A board with these named shapes on a grid: `{ API: "api" }` or `["API"]`. */
export function boardWith(shapes = {}) {
  const board = createInitialBoardState("board-under-test");
  const named = Array.isArray(shapes) ? shapes.map((label) => [label, "square"]) : Object.entries(shapes);
  named.forEach(([label, shape], index) => {
    const element = createSceneElementForTool(`shape:${ALL_SHAPES.find(({ kind }) => kind === shape).id}`, {
      id: `shape-${label}`,
      boardId: "board-under-test",
      point: { x: 150 + (index % 5) * 260, y: 120 + Math.floor(index / 5) * 220 },
      label,
    });
    board.elements[element.id] = { ...element, zIndex: index + 1, createdAt: at(index), updatedAt: at(index) };
  });
  return board;
}
const at = (index) => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();

export function makeSpokenBoard({ board = boardWith(), selectedIds = [], env = {} } = {}) {
  const clock = makeClock();
  let state = { board, selectedIds };
  let pointedAt = env.reference ?? null;
  let pointer = env.pointer ?? null;
  const ran = [];
  const planned = [];
  const settled = [];
  const paints = [];
  const heldKey = { current: null };
  const router = new VoiceCommandRouter({ now: clock.now, liveDrawing: () => true });

  const run = (key, heard) => {
    const command = commandForHeardSpeech(heard);
    const start = live.start(key);
    const reading = readLiveDraft(command, state, start?.env ?? currentEnv(), start?.ids() ?? (() => crypto.randomUUID()));
    ran.push(command);
    if (reading.status === "draft") state = reading.after;
    else if (reading.status === "unread") planned.push(command);
    settled.push({ command, closedAt: clock.now(), ...live.settle(key, command) });
    router.noteCommandSettled();
  };
  let incomingKey = null;
  const coalescer = new VoiceCommandCoalescer({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onFlush: (decision) => {
      const key = heldKey.current ?? incomingKey;
      heldKey.current = null;
      live.release(key);
      run(key, decision.command);
    },
    flushImmediately: (decision) => isCompleteLocalEditCommand(commandForHeardSpeech(decision.command)),
    continuesHeldCommand: (held, text, verdict) => live.continues(held, text, verdict),
    liveDrawing: () => true,
  });
  const currentEnv = () => testEnv({ ...env, reference: pointedAt, pointer });
  const live = new LiveDrawing({
    base: () => state,
    env: currentEnv,
    peek: (transcript) => router.peek(transcript),
    previewContinuation: (transcript, decision) => coalescer.previewContinuation(transcript, decision),
    repaint: () => paints.push({ at: clock.now(), ...screen() }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const screen = () => live.view(state.board, true) ?? { board: state.board, opacity: new Map() };

  let turnIndex = 0;
  let spoken = null;
  const turn = () => `1:${turnIndex}`;
  const interim = (transcript) => {
    router.noteSpeechActivity();
    coalescer.noteSpeechActivity(transcript);
    live.noteInterim(turn(), transcript);
    spoken = transcript;
  };
  const final = (transcript = spoken) => {
    const { decisions } = router.handleFinalTranscript(transcript);
    const keys = live.closeTurn(turn(), decisions);
    turnIndex += 1;
    if (!keys) return;
    decisions.forEach((decision, index) => {
      if (keys[index] === null) return;
      const before = heldKey.current;
      if (!coalescer.pending) heldKey.current = null;
      incomingKey = keys[index];
      coalescer.push(decision);
      incomingKey = null;
      if (coalescer.pending && heldKey.current && heldKey.current === before) {
        live.hold(heldKey.current, coalescer.pending.command, keys[index]);
      } else if (coalescer.pending) {
        heldKey.current = keys[index];
        live.hold(keys[index], coalescer.pending.command);
      }
    });
    if (decisions.length === 0) coalescer.offerContinuation(transcript);
    if (coalescer.pending) live.hold(heldKey.current, coalescer.pending.command);
  };

  return {
    clock, router, coalescer, live, interim, final, screen, ran, planned, settled, paints,
    board: () => state.board,
    selectedIds: () => state.selectedIds,
    setBoard: (next) => { state = { ...state, board: next }; },
    pointAt: (reference) => { pointedAt = reference; },
    movePointer: (point) => { pointer = point; },
    /** Undo pressed while a draft is up, as the board component handles it. */
    undo: () => {
      const taken = live.dismiss();
      if (taken?.held) {
        coalescer.cancel();
        heldKey.current = null;
      }
      return taken;
    },
    /** A press on a draft of the held command. */
    press: () => {
      const joined = live.takeJoinedWords();
      if (joined && coalescer.offerContinuation(joined)) live.hold(heldKey.current, coalescer.pending.command);
      coalescer.flush();
    },
    /** Says the words one by one, a word every `ms`. */
    say(words, { ms = 240, end = true } = {}) {
      const list = words.split(" ");
      list.forEach((_, index) => {
        interim(list.slice(0, index + 1).join(" "));
        clock.tick(ms);
      });
      if (end) final(words);
    },
  };
}

export const labelOf = (element) => {
  const text = element.content ?? element.title ?? element.label;
  return text ? richTextToPlainText(text).trim() : "";
};
export const activeLabels = (board) =>
  Object.values(board.elements)
    .filter((element) => element.status === "active" && element.kind !== "connector")
    .map(labelOf);
