/**
 * Draws a spoken command while the person is still talking.
 *
 * Every word update re-reads the whole sentence against the board as it is
 * now and works out what it would look like. That draft is only ever laid
 * over the board as it is drawn: it is not on the board, so it is never
 * saved, sent to other people, or put in the undo history. The command itself
 * still runs once, when its sentence is over, and its draft goes away in the
 * same frame.
 *
 * One entry per command. Later entries are drawn on top of what earlier ones
 * show, so "add a database. Airo, make it red" works before either has run.
 */
import type { BoardSceneElement, BoardState, SemanticPlan } from "@airboard/core";
import { classifyBrowserWakeTranscript, isCommandShapedUtterance } from "../browserSpeech.ts";
import {
  isAside,
  isReplyToTheRoom,
  leavesCommandOpen,
  type ContinuationVerdict,
  type VoiceRouteChannel,
  type VoiceRouteDecision,
} from "../voiceCommandRouter.ts";
import {
  draftReadiness,
  finishes,
  plainlyContinues,
  reallyContinues,
  SETTLED_WORDS_MS,
  staysForTheAi,
} from "./liveDraftGate.ts";
import {
  commandForHeardSpeech,
  drawSemanticPlan,
  readLiveDraft,
  type DraftBoard,
  type LiveDraftEnv,
} from "./liveDraftReader.ts";
import { ShapeGlide } from "./shapeGlide.ts";

/** Speech that stops arriving for this long was cut off; its draft goes away. */
export const LOST_SPEECH_MS = 2_500;

/**
 * No new word for this long: the sentence is most likely over, so the AI may
 * start on it. In the recordings 1 of 100 gaps between words is longer.
 */
const PLAN_AHEAD_MS = 650;

/** An unfinished command takes at most this many words to finish it. */
const MAX_FINISHING_WORDS = 5;

const CREATED_OPACITY = 0.68;
const DELETED_OPACITY = 0.25;

export type LiveDrawingDeps = {
  /** The real board and its selection. */
  base: () => DraftBoard;
  env: () => LiveDraftEnv;
  /** What the sentence would be routed as if it ended here. */
  peek: (transcript: string) => VoiceRouteDecision[];
  /** The held command with this speech added, or null when it is a separate sentence. */
  previewContinuation: (
    transcript: string,
    decision: VoiceRouteDecision | null,
  ) => VoiceRouteDecision | null;
  /** Something about the drafts changed: draw the board again. */
  repaint: () => void;
  now: () => number;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
};

/** When a command's drawing appeared, on the clock of `deps.now`. */
export type DraftTimes = {
  firstDrawnAt: number | null;
  /** When the drawing last changed, if what ran is what was drawn. */
  rightAt: number | null;
};

/** What a command must reuse so that its result lands exactly on its draft. */
export type DraftCommit = {
  env: LiveDraftEnv;
  /** The draft's ids from the first one on, for one reading of the command. */
  ids: () => () => string;
};

/** What Undo took back. */
export type TakenBack = {
  /** The command that was being held for more words. */
  held: boolean;
  /** A command that was already running. */
  running: boolean;
};

/** A sentence that seems complete, for the AI to start on before it is over. */
export type SettledSentence = { key: string; command: string; wakePhrase: string };

export type LiveDraftView = {
  board: BoardState;
  opacity: ReadonlyMap<string, number>;
};

/**
 * How sure it is that the words will not change: they may (`spoken`), they
 * have not for a while (`settled`), or the sentence is over.
 */
type Certainty = "spoken" | "settled" | "over";

type Entry = {
  key: string;
  channel: VoiceRouteChannel;
  wakePhrase: string;
  /** Its place among the commands of the sentence being spoken, or null once that has ended. */
  speaking: number | null;
  /** The command as heard so far. */
  text: string;
  /** What the held command says without the words now being added to it. */
  heldText: string | null;
  /** The latest text that was good enough to draw. */
  shown: string | null;
  /** The AI's answer for `text`, drawn instead of `shown`. */
  plan: SemanticPlan | null;
  env: LiveDraftEnv;
  ids: string[];
  /** What it draws, as text, to tell a new drawing from the same one again. */
  picture: string;
  firstDrawnAt: number | null;
  changedAt: number | null;
  /** Its latest drawing and what that was made from, so it is worked out once. */
  drawn: { from: DraftBoard; shown: string | null; plan: SemanticPlan | null; env: LiveDraftEnv; after: DraftBoard } | null;
  /** The board, and what this command had drawn on it, when it began to run. */
  started: { elements: BoardState["elements"]; drawn: BoardSceneElement[] } | null;
};

type Composed = {
  key: string;
  base: DraftBoard;
  after: DraftBoard;
  opacity: ReadonlyMap<string, number>;
  touched: ReadonlySet<string>;
};

function sameBoard(a: DraftBoard, b: DraftBoard): boolean {
  return a.board.elements === b.board.elements && a.selectedIds.join() === b.selectedIds.join();
}

/** The difference between two boards as text, without the times of the changes. */
function pictureOf(before: BoardState["elements"], after: BoardState["elements"]): string {
  if (before === after) return "";
  const changed = Object.values(after).filter((element) => before[element.id] !== element);
  return changed.length === 0
    ? ""
    : JSON.stringify(changed, (key, value: unknown) =>
        key === "createdAt" || key === "updatedAt" ? undefined : value,
      );
}

function labelOf(element: BoardSceneElement): string {
  return "content" in element ? JSON.stringify(element.content) : "";
}

/** Hands out a command's ids in the same order every time it is read. */
function idsFor(entry: Pick<Entry, "ids">): () => string {
  let next = 0;
  return () => (entry.ids[next++] ??= crypto.randomUUID());
}

export class LiveDrawing {
  private readonly deps: LiveDrawingDeps;
  private readonly glide = new ShapeGlide();
  private entries: Entry[] = [];
  /** Names the stretch of speech between two pauses that is being heard. */
  private turn: string | null = null;
  private turnClosed = false;
  private words = "";
  private wordsSince = 0;
  private lastKey = 0;
  /** How many commands the sentence being spoken has after its "Airo"s. */
  private wakeCommands = 0;
  /**
   * Commands that are dealt with while their sentence is still being spoken:
   * the person took them back. The rest of the sentence is not a command, up
   * to its next "Airo".
   */
  private usedUp: { turn: string; wakeCommands: ReadonlySet<number> } | null = null;
  private dismissedKeys = new Set<string>();
  /** Bumped whenever an entry changes, so drawings can be reused in between. */
  private version = 0;
  private composed: Composed | null = null;
  private lostSpeechTimer: unknown = null;

  constructor(deps: LiveDrawingDeps) {
    this.deps = deps;
  }

  /** New or repeated words of the sentence being spoken. */
  noteInterim(turn: string, transcript: string): void {
    this.enterTurn(turn);
    // A late update of a sentence that has already been routed adds nothing.
    if (this.turnClosed) return;
    this.watchForLostSpeech();
    const now = this.deps.now();
    if (transcript !== this.words) {
      this.words = transcript;
      this.wordsSince = now;
    }
    const heard = this.deps.peek(transcript);
    this.wakeCommands = heard.filter(({ channel }) => channel === "wake").length;
    const certainty = now - this.wordsSince >= SETTLED_WORDS_MS ? "settled" : "spoken";
    const held = this.entries.find(({ heldText }) => heldText !== null);
    const joined =
      held && !this.usedUpNow() ? this.deps.previewContinuation(transcript, heard[0] ?? null) : null;
    if (held && joined) {
      this.dropSpeaking();
      // Talk can sound like more of the command for a few words, so without
      // the palm only plain continuations are drawn before the words settle.
      const channel = heard[0]?.channel;
      const addressed = channel === "gated-ptt" || channel === "gated-scoped";
      if (certainty === "settled" || addressed || plainlyContinues(transcript)) {
        this.readInto(held, joined.command, certainty);
      }
    } else {
      if (held && held.heldText !== null && held.text !== held.heldText) {
        this.readInto(held, held.heldText, "over");
      }
      heard.forEach((decision, index) => {
        if (this.isUsedUp(decision, index)) return;
        // Once the next "Airo" is heard, the command before it is complete.
        const complete = index < heard.length - 1;
        this.readInto(this.speakingEntry(index, decision), decision.command, complete ? "settled" : certainty);
      });
      this.dropSpeaking((index) => index < heard.length && !this.isUsedUp(heard[index]!, index));
    }
    this.repaintIfChanged();
  }

  /**
   * The sentence ended and was routed as `decisions`. Returns a key for each,
   * to pass along with the command, or null for one that must not run because
   * the person took it back while speaking. Null when nothing is left to run.
   */
  closeTurn(turn: string, decisions: readonly VoiceRouteDecision[]): (string | null)[] | null {
    this.enterTurn(turn);
    this.stopWatching();
    this.turnClosed = true;
    const closing = decisions.map((decision, index) => {
      if (this.isUsedUp(decision, index)) return null;
      const entry = this.speakingEntry(index, decision);
      this.readInto(entry, decision.command, "over");
      return entry;
    });
    for (const entry of closing) if (entry) entry.speaking = null;
    this.dropSpeaking();
    this.repaintIfChanged();
    const keys = closing.map((entry) => entry?.key ?? null);
    return this.usedUpNow() && keys.every((key) => key === null) ? null : keys;
  }

  /** What is still a command in the words being spoken, after what was taken back. */
  stillMeant(decisions: readonly VoiceRouteDecision[]): { decisions: VoiceRouteDecision[]; mayJoin: boolean } {
    return {
      decisions: decisions.filter((decision, index) => !this.isUsedUp(decision, index)),
      mayJoin: !this.usedUpNow(),
    };
  }

  /**
   * The command `key` is being held in case more words follow. `mergedKey` is
   * the entry of the words that were just added to it.
   */
  hold(key: string, command: string, mergedKey?: string): void {
    // One command is held at a time. Another that still says it is was dropped
    // without a word, and would otherwise stay on screen for good.
    const kept = this.entries.filter(
      (entry) => entry.key === key || (entry.key !== mergedKey && entry.heldText === null),
    );
    if (kept.length !== this.entries.length) {
      this.entries = kept;
      this.version += 1;
    }
    const entry = this.find(key);
    if (entry) {
      entry.heldText = command;
      this.readInto(entry, command, "over");
    }
    this.repaintIfChanged();
  }

  /** The hold is over and the command is about to run as it stands. */
  release(key: string): void {
    const entry = this.find(key);
    if (!entry) return;
    if (entry.heldText !== null && entry.text !== entry.heldText) this.readInto(entry, entry.heldText, "over");
    entry.heldText = null;
    this.repaintIfChanged();
  }

  /** The sentence being spoken, when it is one command that seems complete. */
  settledSentence(): SettledSentence | null {
    const spoken = this.entries.filter(({ speaking }) => speaking !== null);
    const [entry] = spoken;
    // Without the name or the palm, only a finished sentence counts.
    if (!entry || spoken.length > 1 || entry.channel === "follow-up" || entry.channel === "answer") return null;
    if (this.deps.now() - this.wordsSince < PLAN_AHEAD_MS) return null;
    return { key: entry.key, command: entry.text, wakePhrase: entry.wakePhrase };
  }

  /** The AI's answer to a command that has not run yet. False when it no longer fits. */
  showPlan(key: string, command: string, plan: SemanticPlan): boolean {
    const entry = this.find(key);
    const onlyAdds = plan.actions.every(({ type }) => type === "create" || type === "connect");
    if (!entry || entry.text !== command || !onlyAdds) return false;
    entry.plan = plan;
    this.redraw(entry);
    this.repaintIfChanged();
    return true;
  }

  /** The command starts to run. Returns what it must reuse. */
  start(key: string): DraftCommit | null {
    const entry = this.find(key);
    if (!entry) return null;
    const { elements } = this.deps.base().board;
    const before = this.composeBefore(entry);
    entry.started = {
      elements,
      drawn: Object.values(this.draw(entry, before).board.elements).filter(
        ({ id, status }) => status === "active" && !before.board.elements[id],
      ),
    };
    return {
      env: entry.env,
      ids: () => {
        const next = idsFor(entry);
        return () => {
          const id = next();
          return elements[id] ? crypto.randomUUID() : id;
        };
      },
    };
  }

  /** The command has run (or could not): its draft goes away. */
  settle(key: string, command: string): DraftTimes {
    const entry = this.find(key);
    if (!entry) return { firstDrawnAt: null, rightAt: null };
    this.handOver(entry);
    this.entries = this.entries.filter((candidate) => candidate !== entry);
    this.version += 1;
    this.repaintIfChanged();
    return {
      firstDrawnAt: entry.firstDrawnAt,
      rightAt: entry.plan || entry.shown === command ? entry.changedAt : null,
    };
  }

  /**
   * Undo pressed while a draft is on screen: the latest drawn command is what
   * the person takes back. If it is still being spoken or held, the rest of
   * that sentence is ignored too. Commands before it stay, and so do those
   * the AI is still working on with nothing on screen. Null when there was
   * nothing to take back.
   */
  dismiss(): TakenBack | null {
    const latest = this.entries.filter((entry) => this.pictureNow(entry) !== "").at(-1);
    if (!latest) return null;
    const held = latest.heldText !== null;
    // Words being spoken after the held command may be the rest of it.
    if (held) {
      this.dropSpeaking();
      this.useUpSentence();
    } else if (latest.speaking !== null) {
      this.useUpSentence(latest.speaking);
    }
    this.dismissedKeys.add(latest.key);
    this.entries = this.entries.filter((entry) => entry !== latest);
    this.version += 1;
    this.repaintIfChanged();
    return { held, running: latest.started !== null };
  }

  /**
   * The held command is about to run before the sentence is over, because the
   * person took hold of its drawing. Returns the words being spoken that are
   * part of that drawing, or null; the rest of that sentence is ignored.
   */
  takeJoinedWords(): string | null {
    const held = this.entries.find(({ heldText }) => heldText !== null);
    if (!held?.heldText || held.text === commandForHeardSpeech(held.heldText) || this.turnClosed) return null;
    // "And connect it to the ..." is not drawn yet, and can still be a command of its own.
    if (held.shown !== held.text) return null;
    const { words } = this;
    this.useUpSentence();
    return words;
  }

  isDismissed(key: string): boolean {
    return this.dismissedKeys.has(key);
  }

  /**
   * Voice went off: only commands that are already running still count. The
   * end of the last sentence can still arrive, so what was taken back in it
   * is remembered.
   */
  stop(): void {
    this.stopWatching();
    const running = this.entries.filter(({ speaking, heldText }) => speaking === null && heldText === null);
    if (running.length === this.entries.length) return;
    this.entries = running;
    this.version += 1;
    this.repaintIfChanged();
  }

  /** The board was replaced: no draft is meant for it. */
  reset(): void {
    this.stopWatching();
    this.turn = null;
    this.usedUp = null;
    this.glide.reset();
    this.clear();
  }

  /** The sentence being spoken was lost; commands already heard in full still run. */
  dropUnfinished(): void {
    this.stopWatching();
    const held = this.entries.find(({ heldText }) => heldText !== null);
    if (held?.heldText) this.readInto(held, held.heldText, "over");
    this.dropSpeaking();
    this.repaintIfChanged();
  }

  showsDraft(): boolean {
    return this.compose() !== null;
  }

  /** The board with the drafts on it, or null when there is nothing extra to draw. */
  view(board: BoardState, reducedMotion = false): LiveDraftView | null {
    const now = this.deps.now();
    const composed = this.compose();
    if (!composed && !this.glide.moving(now)) {
      this.glide.reset();
      return null;
    }
    const elements = composed ? composed.after.board.elements : board.elements;
    if (reducedMotion) this.glide.reset();
    return {
      board: {
        ...board,
        elements: reducedMotion
          ? elements
          : this.glide.place(elements, composed?.touched ?? new Set(), now),
      },
      opacity: composed?.opacity ?? new Map(),
    };
  }

  /**
   * Whether speech after a pause belongs to the held command. `verdict` is
   * what the words alone suggest. Talk that only sounds like more is kept
   * out, and words that finish an unfinished command ("delete" ... "the
   * billing service") are let in.
   */
  continues(held: string, text: string, verdict: ContinuationVerdict): boolean {
    if (verdict === "refused") return false;
    if (verdict === "joins") {
      if (leavesCommandOpen(held) && !plainlyContinues(text) && isAside(text)) return false;
      return reallyContinues(held, text, this.compose()?.after.board ?? this.deps.base().board);
    }
    if (
      text.split(/\s+/u).length > MAX_FINISHING_WORDS ||
      isCommandShapedUtterance(text) ||
      isReplyToTheRoom(text)
    ) return false;
    const entry = this.entries.find(({ heldText }) => heldText !== null);
    if (!entry) return false;
    const before = this.composeBefore(entry);
    const read = (command: string) =>
      readLiveDraft(commandForHeardSpeech(command), before, entry.env, idsFor(entry));
    if (read(held).status === "draft") return false;
    const joined = read(`${held.replace(/[\s,.;:!?]+$/u, "")} ${text}`);
    return joined.status === "draft" && finishes(joined.command, text);
  }

  /** A shape is still sliding, so the board must be drawn again next frame. */
  moving(): boolean {
    return this.glide.moving(this.deps.now());
  }

  /** The elements a draft, not the board, put on screen as they are. */
  draftedIds(): string[] {
    return [...(this.compose()?.touched ?? [])];
  }

  /** The drafted element that `find` picks from the board with the drafts on it. */
  draftedElement(find: (board: BoardState) => BoardSceneElement | null): BoardSceneElement | null {
    const composed = this.compose();
    const found = composed && find(composed.after.board);
    return found && composed.touched.has(found.id) ? found : null;
  }

  private find(key: string): Entry | undefined {
    return this.entries.find((entry) => entry.key === key);
  }

  private enterTurn(turn: string): void {
    if (turn === this.turn) return;
    // The turn before never ended (a reconnect); nothing will run for it.
    this.dropSpeaking();
    this.turn = turn;
    this.turnClosed = false;
    this.words = "";
    this.wakeCommands = 0;
    this.wordsSince = this.deps.now();
  }

  /** One command of this sentence, or all of them so far, are dealt with. */
  private useUpSentence(command?: number): void {
    if (this.turn === null || this.turnClosed || this.words === "") return;
    const wakeCommands = new Set(this.usedUpNow() ? this.usedUp!.wakeCommands : []);
    if (this.wakeCommands > 0 && command !== undefined) {
      wakeCommands.add(command);
    } else {
      // Also those said through the palm, which may be read again without it.
      const said = Math.max(this.wakeCommands, classifyBrowserWakeTranscript(this.words).commands.length);
      for (let index = 0; index < said; index += 1) wakeCommands.add(index);
    }
    this.usedUp = { turn: this.turn, wakeCommands };
  }

  private usedUpNow(): boolean {
    return this.usedUp !== null && this.usedUp.turn === this.turn;
  }

  /** The command belongs to the part of this sentence that is dealt with. */
  private isUsedUp({ channel }: VoiceRouteDecision, index: number): boolean {
    return this.usedUpNow() && (channel !== "wake" || this.usedUp!.wakeCommands.has(index));
  }

  private speakingEntry(index: number, decision: VoiceRouteDecision): Entry {
    const found = this.entries.find((entry) => entry.speaking === index);
    const env = this.deps.env();
    if (found) {
      found.channel = decision.channel;
      found.wakePhrase = decision.wakePhrase;
      // The view is fixed when the command starts. The hand goes on pointing
      // until the sentence ends: "here", and "this" ... "that".
      const { reference, pointer } = env;
      if (JSON.stringify([found.env.reference, found.env.pointer]) !== JSON.stringify([reference, pointer])) {
        found.env = { ...found.env, reference, pointer };
        this.redraw(found);
      }
      return found;
    }
    const entry: Entry = {
      key: `draft-${(this.lastKey += 1)}`,
      channel: decision.channel,
      wakePhrase: decision.wakePhrase,
      speaking: index,
      text: "",
      heldText: null,
      shown: null,
      plan: null,
      env,
      ids: [],
      picture: "",
      firstDrawnAt: null,
      changedAt: null,
      drawn: null,
      started: null,
    };
    this.entries.push(entry);
    return entry;
  }

  /** The commands being spoken go, except those `stays` says yes to. */
  private dropSpeaking(stays: (index: number) => boolean = () => false): void {
    const kept = this.entries.filter(({ speaking }) => speaking === null || stays(speaking));
    if (kept.length === this.entries.length) return;
    this.entries = kept;
    this.version += 1;
  }

  private readInto(entry: Entry, heard: string, certainty: Certainty): void {
    const text = commandForHeardSpeech(heard);
    if (text !== entry.text) entry.plan = null;
    entry.text = text;
    if (text === entry.shown) return;
    // An answer to Airo's question means little on its own; and without the
    // name or the palm, only a finished sentence counts.
    if (entry.channel === "answer") return;
    if (entry.channel === "follow-up" && certainty === "spoken") return;
    const before = this.composeBefore(entry);
    const reading = readLiveDraft(text, before, entry.env, idsFor(entry));
    if (reading.status === "unread") {
      // The words may still turn into a command, so what is drawn stays. Once
      // they have stopped, only a drawing the AI is likely to agree with does.
      if (entry.shown === null || certainty === "spoken" || this.staysUp(entry, text, before)) return;
      entry.shown = null;
    } else if (reading.status === "not_drawn") {
      if (entry.shown === null) return;
      entry.shown = null;
    } else {
      const readiness = draftReadiness(text, reading.command, before.board, certainty === "over");
      if (readiness === "open" || (readiness === "when_settled" && certainty === "spoken")) return;
      entry.shown = text;
      entry.drawn = { from: before, shown: text, plan: null, env: entry.env, after: reading.after };
    }
    this.redraw(entry);
  }

  /** What the entry shows can stay while the AI works on `text`, which the rules cannot read. */
  private staysUp(entry: Entry, text: string, before: DraftBoard): boolean {
    const { shown } = entry;
    if (shown === null || !text.toLowerCase().startsWith(shown.toLowerCase())) return false;
    const reading = readLiveDraft(shown, before, entry.env, idsFor(entry));
    return reading.status === "draft" && staysForTheAi(shown, reading.command);
  }

  /** What the entry shows may have changed; `changedAt` moves only if it did. */
  private redraw(entry: Entry): void {
    this.version += 1;
    const picture = this.pictureNow(entry);
    if (picture === entry.picture) return;
    entry.picture = picture;
    entry.changedAt = this.deps.now();
    if (picture !== "") entry.firstDrawnAt ??= entry.changedAt;
  }

  private pictureNow(entry: Entry): string {
    const before = this.composeBefore(entry);
    return pictureOf(before.board.elements, this.draw(entry, before).board.elements);
  }

  private draw(entry: Entry, before: DraftBoard): DraftBoard {
    const { started, env, shown, plan, drawn } = entry;
    if (shown === null && plan === null) return before;
    const { elements } = before.board;
    // It is on the board already; settle() is about to follow.
    if (started && entry.ids.some((id) => elements[id] && !started.elements[id])) return before;
    if (drawn && drawn.shown === shown && drawn.plan === plan && drawn.env === env && sameBoard(drawn.from, before)) {
      return drawn.after;
    }
    const after = this.drawAfresh(entry, before);
    entry.drawn = { from: before, shown, plan, env, after };
    return after;
  }

  private drawAfresh({ plan, shown, env, ...entry }: Entry, before: DraftBoard): DraftBoard {
    const newId = idsFor(entry);
    if (plan) {
      // The AI's "here" is where the person pointed, never where the hand is now.
      const pointed = { ...env, pointer: env.reference?.point ?? null };
      return drawSemanticPlan(plan, before, pointed, newId) ?? before;
    }
    const reading = readLiveDraft(shown ?? "", before, env, newId);
    return reading.status === "draft" ? reading.after : before;
  }

  private composeBefore(entry: Entry): DraftBoard {
    const earlier = this.entries.slice(0, this.entries.indexOf(entry));
    return earlier.reduce((board, each) => this.draw(each, board), this.deps.base());
  }

  /** The drafts on top of the board as it is now; null when they change nothing. */
  private compose(): Composed | null {
    if (this.entries.every(({ shown, plan }) => shown === null && plan === null)) return null;
    const base = this.deps.base();
    const last = this.composed;
    const key = `${this.version}|${base.selectedIds.join()}`;
    if (last && last.key === key && last.base.board.elements === base.board.elements) {
      return last.touched.size > 0 ? last : null;
    }

    const after = this.entries.reduce((board, entry) => this.draw(entry, board), base);
    const elements = { ...after.board.elements };
    const opacity = new Map<string, number>();
    const touched = new Set<string>();
    for (const [id, element] of Object.entries(after.board.elements)) {
      const now = base.board.elements[id];
      if (element === now) continue;
      const wasActive = now?.status === "active";
      if (element.status === "active") {
        touched.add(id);
        if (!wasActive) opacity.set(id, CREATED_OPACITY);
      } else if (now && wasActive) {
        // It stays until the command runs, only fainter.
        touched.add(id);
        elements[id] = now;
        opacity.set(id, DELETED_OPACITY);
      } else {
        delete elements[id];
      }
    }
    this.composed = {
      key,
      base,
      after: { board: { ...after.board, elements }, selectedIds: after.selectedIds },
      opacity,
      touched,
    };
    return touched.size > 0 ? this.composed : null;
  }

  /**
   * The AI may have drawn a drafted shape again under another id. Let its
   * shape start where the draft was, so it slides instead of jumping.
   */
  private handOver({ started }: Entry): void {
    if (!started) return;
    const onBoard = this.deps.base().board.elements;
    const arrived = Object.values(onBoard).filter(
      ({ id, status }) => status === "active" && !started.elements[id],
    );
    for (const shape of started.drawn) {
      if (onBoard[shape.id]) continue;
      const twin = arrived.find((element) => element.kind === shape.kind && labelOf(element) === labelOf(shape));
      if (twin) this.glide.takeOver(shape.id, twin.id, this.deps.now());
    }
  }

  private repaintedVersion = 0;
  private repaintIfChanged(): void {
    if (this.repaintedVersion === this.version) return;
    this.repaintedVersion = this.version;
    this.deps.repaint();
  }

  private clear(): void {
    if (this.entries.length === 0) return;
    this.entries = [];
    this.version += 1;
    this.repaintIfChanged();
  }

  private watchForLostSpeech(): void {
    this.stopWatching();
    this.lostSpeechTimer = this.deps.setTimer(() => {
      this.lostSpeechTimer = null;
      this.dropUnfinished();
    }, LOST_SPEECH_MS);
  }

  private stopWatching(): void {
    if (this.lostSpeechTimer !== null) this.deps.clearTimer(this.lostSpeechTimer);
    this.lostSpeechTimer = null;
  }
}
