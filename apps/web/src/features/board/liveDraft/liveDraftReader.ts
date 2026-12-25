/**
 * Reads the words heard so far as a command and works out what the board would
 * look like, on a scratch copy. It asks the same rules in the same order as
 * the board component's prepareIntentCommandWithSemantic, through the same
 * code, so a draft and the change that replaces it agree. Nothing here
 * publishes, saves, or records undo.
 */
import {
  applyBoardEvent,
  applyDiagramCommand,
  isCompoundBoardCommand,
  parseBoardSceneIntent,
  type AnnotationPoint,
  type BoardSceneIntent,
  type BoardState,
  type SemanticPlan,
} from "@airboard/core";
import { parseDesiredGraphCorrection } from "../desiredGraphCorrection.ts";
import { MAX_PLAN_BOARD_CHANGES, type VoiceReference } from "../engine/boardTypes.ts";
import { resolveExistingBoardFanIn } from "../existingBoardFanIn.ts";
import { diagramCommandContext } from "../history/boardHistory.ts";
import {
  parseIntentCanvasCommand,
  type IntentCanvasOperation,
  type ParsedIntentCanvasCommand,
} from "../intentCanvasParser.ts";
import {
  buildSemanticIntentContext,
  groundSemanticPlan,
  type IntentResolutionContext,
} from "../intentPipeline.ts";
import { planParsedIntent } from "../parsedIntentPlan.ts";
import {
  executeSceneIntent,
  resolveSceneFanIn,
  type SceneIntentHost,
} from "../scene/sceneIntentExecutor.ts";
import { createSceneMutations, type SceneMutationHost } from "../scene/sceneMutations.ts";
import { expandSpokenCreateAndConnect, parseDiagramVisibilityIntent } from "../semanticPlannerIssue.ts";
import { mendSpokenCommand, withoutRemark } from "./spokenRepairs.ts";

/** A board and what is selected on it. */
export type DraftBoard = {
  readonly board: BoardState;
  readonly selectedIds: readonly string[];
};

/** Everything a command looks at besides the board, fixed while it is spoken. */
export type LiveDraftEnv = {
  boardSessionId: string;
  creatorId?: string | undefined;
  /** What the hand pointed at for this command. */
  reference: VoiceReference | null;
  /** The hand's (or mouse's) last board point, if any. */
  pointer: AnnotationPoint | null;
  viewCenter: AnnotationPoint;
  /** The visible part of the board, in board units. */
  canvasWidth: number;
  canvasHeight: number;
  viewOrigin: AnnotationPoint;
  strokeColor: string;
  stampEmoji: string;
  tableSize: { rows: number; columns: number };
  /** The AI planner is on, so sentences the older grammar misreads go to it. */
  plannerAvailable: boolean;
};

/** What a command was read as, for deciding whether to show it yet. */
export type DraftCommand =
  | { rule: "scene"; intent: BoardSceneIntent }
  | { rule: "older"; operation: IntentCanvasOperation }
  /** Several connections or a correction, always spoken in full. */
  | { rule: "graph" };

export type LiveDraftReading =
  | { status: "draft"; after: DraftBoard; command: DraftCommand }
  /** Understood, but there is nothing to show before it runs: "undo", "zoom to fit". */
  | { status: "not_drawn" }
  /** Not a command the rules can read, at least not yet. */
  | { status: "unread" };

const NOT_DRAWN: LiveDraftReading = { status: "not_drawn" };
const UNREAD: LiveDraftReading = { status: "unread" };

const NOT_DRAWN_INTENTS: ReadonlySet<BoardSceneIntent["type"]> = new Set([
  "undo", "redo", "correct", "zoom_to_fit", "focus", "invalid",
]);

/**
 * A change to more shapes than this is not drawn ahead: working it out on
 * every word would hold up the page. It still runs at the end of its sentence.
 */
const MAX_DRAFTED_EVENTS = 250;
class TooManyChanges extends Error {}

/** Runs commands on a private copy of the board. */
function scratchHost(base: DraftBoard, env: LiveDraftEnv, newId: () => string) {
  let board = base.board;
  let selectedIds: string[] = [...base.selectedIds];
  let events = 0;
  const mutationHost: SceneMutationHost = {
    board: () => board,
    apply: (event) => {
      events += 1;
      if (events > MAX_DRAFTED_EVENTS) throw new TooManyChanges();
      board = applyBoardEvent(board, event);
    },
    boardSessionId: () => env.boardSessionId,
    creatorId: () => env.creatorId,
    newId,
    selectedIds: () => selectedIds,
    select: (ids) => {
      selectedIds = ids.filter((id) => board.elements[id]?.status === "active");
    },
    recordUndo: () => undefined,
    undoDepth: () => 0,
    foldUndo: () => undefined,
    stampEmoji: () => env.stampEmoji,
    pendingTableSize: () => env.tableSize,
    onCreated: () => undefined,
    onDeleted: () => undefined,
  };
  const host: SceneIntentHost = {
    ...mutationHost,
    mutations: createSceneMutations(mutationHost),
    reference: () => env.reference,
    viewCenter: () => env.viewCenter,
    feedback: () => undefined,
    stepHistory: () => false,
    takeBackLast: () => null,
    frame: () => undefined,
    requestMedia: () => undefined,
    insertLink: () => undefined,
  };
  return { host, after: (): DraftBoard => ({ board, selectedIds }) };
}

function resolutionContext(
  base: DraftBoard,
  env: LiveDraftEnv,
  newId: () => string,
): IntentResolutionContext {
  return {
    boardState: base.board,
    pointer: env.pointer ?? {
      x: env.viewOrigin.x + env.canvasWidth / 2,
      y: env.viewOrigin.y + env.canvasHeight / 2,
    },
    canvasWidth: env.canvasWidth,
    canvasHeight: env.canvasHeight,
    viewOrigin: env.viewOrigin,
    selectionIds: [...base.selectedIds],
    primarySelectionId: base.selectedIds.at(-1) ?? null,
    strokeColor: env.strokeColor,
    newId,
  };
}

/** A plan in the AI planner's form, drawn on the scratch copy. */
export function drawSemanticPlan(
  plan: SemanticPlan,
  base: DraftBoard,
  env: LiveDraftEnv,
  newId: () => string,
): DraftBoard | null {
  if (plan.status !== "resolved" || plan.actions.length === 0) return null;
  const grounding = groundSemanticPlan({
    actions: plan.actions,
    context: {
      ...resolutionContext(base, env, newId),
      pointerAvailable: env.pointer !== null,
    },
    applyCommand: (state, command) =>
      applyDiagramCommand(state, command, diagramCommandContext(env.boardSessionId)),
    maxCommands: MAX_PLAN_BOARD_CHANGES,
  });
  return grounding.status === "grounded" && grounding.commands.length > 0
    ? { board: grounding.previewState, selectedIds: grounding.selectionIds }
    : null;
}

function read(
  instruction: string,
  base: DraftBoard,
  env: LiveDraftEnv,
  newId: () => string,
): LiveDraftReading {
  if (parseDiagramVisibilityIntent(instruction)) return NOT_DRAWN;
  const scratch = scratchHost(base, env, newId);

  const fanIn = resolveSceneFanIn(instruction, scratch.host);
  if (fanIn.status === "already_satisfied") return NOT_DRAWN;
  if (fanIn.status === "resolved") {
    scratch.host.mutations.commitElements(fanIn.connectors, { select: false });
    return { status: "draft", after: scratch.after(), command: { rule: "graph" } };
  }

  const intent = parseBoardSceneIntent(instruction);
  if (intent && NOT_DRAWN_INTENTS.has(intent.type)) return NOT_DRAWN;
  const execution = intent ? executeSceneIntent(intent, scratch.host) : "unrecognized";
  if (execution === "deferred") return NOT_DRAWN;
  if (intent && execution === "applied") {
    return { status: "draft", after: scratch.after(), command: { rule: "scene", intent } };
  }

  const drawPlan = (plan: SemanticPlan): LiveDraftReading => {
    const after = drawSemanticPlan(plan, base, env, newId);
    return after ? { status: "draft", after, command: { rule: "graph" } } : UNREAD;
  };
  const correction = parseDesiredGraphCorrection(instruction);
  if (correction) return drawPlan(correction);
  const olderFanIn = resolveExistingBoardFanIn(
    instruction,
    buildSemanticIntentContext(base.board, [], false),
  );
  if (olderFanIn.status === "already_satisfied") return NOT_DRAWN;
  if (olderFanIn.status === "resolved") return drawPlan(olderFanIn.plan);

  const parse = (text: string) =>
    parseIntentCanvasCommand(text, { activationPolicy: "externally_activated" });
  const parsed = parse(instruction);
  if (env.plannerAvailable) {
    // The older grammar misreads these, so they go to the AI planner.
    const pointsAtSomething =
      intent !== null &&
      execution === "rejected" &&
      /\b(?:it|this|that|them|these|those|here|there)\b/iu.test(instruction);
    const compoundCreate =
      isCompoundBoardCommand(instruction) &&
      parsed.status === "parsed" &&
      parsed.command.kind === "create_node";
    if (pointsAtSomething || compoundCreate) return UNREAD;
  }
  const linked = (expandSpokenCreateAndConnect(instruction) ?? []).map(parse);
  const steps =
    linked.length > 0 &&
    linked.every((step): step is ParsedIntentCanvasCommand => step.status === "parsed")
      ? linked
      : parsed.status === "parsed"
        ? [parsed]
        : [];
  const first = steps[0];
  if (!first) return UNREAD;
  if (first.command.kind === "undo" || first.command.kind === "cancel") return NOT_DRAWN;
  const plan = planParsedIntent(steps, resolutionContext(base, env, newId), () =>
    diagramCommandContext(env.boardSessionId),
  );
  if (plan.status !== "planned") return UNREAD;
  return plan.commands.length === 0
    ? NOT_DRAWN
    : {
        status: "draft",
        after: { board: plan.state, selectedIds: plan.selectionIds },
        command: { rule: "older", operation: first.command },
      };
}

/** Reads `instruction` as it stands. Never throws: a half-spoken command may be nonsense. */
export function readLiveDraft(
  instruction: string,
  base: DraftBoard,
  env: LiveDraftEnv,
  newId: () => string,
): LiveDraftReading {
  const text = instruction.trim();
  if (!text) return UNREAD;
  try {
    return read(text, base, env, newId);
  } catch (error) {
    return error instanceof TooManyChanges ? NOT_DRAWN : UNREAD;
  }
}

/** True when the main rules know what this command asks for, whatever is on the board. */
function mainRulesUnderstand(instruction: string): boolean {
  return (
    parseDiagramVisibilityIntent(instruction) !== null ||
    parseBoardSceneIntent(instruction) !== null ||
    parseDesiredGraphCorrection(instruction) !== null ||
    expandSpokenCreateAndConnect(instruction) !== null
  );
}

/** As above, or the older grammar does, which takes almost any words as a name. */
function rulesUnderstand(instruction: string): boolean {
  return (
    mainRulesUnderstand(instruction) ||
    (!isCompoundBoardCommand(instruction) &&
      parseIntentCanvasCommand(instruction, { activationPolicy: "externally_activated" }).status === "parsed")
  );
}

/**
 * The command to run for what was heard: as it was heard when that reads as a
 * command, mended when the fast rules can read it that way, else word for
 * word, for the AI planner to make sense of.
 */
export function commandForHeardSpeech(heard: string): string {
  const words = heard.trim();
  const alone = withoutRemark(words);
  if (alone !== null) {
    const command = commandForHeardSpeech(alone);
    if (rulesUnderstand(command)) return command;
  }
  const plain = words
    .replace(/[\s.!?,;:]+$/u, "")
    // The name never came: "add a box called" is a box without one.
    .replace(/^((?:add|create|draw|insert|make|place|put)\s+(?:an?|the)\s.*\S)\s+(?:called|named|labell?ed|titled)$/iu, "$1");
  if (mainRulesUnderstand(plain)) return plain;
  const mended = mendSpokenCommand(words, rulesUnderstand);
  if (mended !== plain && mainRulesUnderstand(mended)) return mended;
  return rulesUnderstand(plain) ? plain : words;
}
