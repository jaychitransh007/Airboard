/**
 * When a half-spoken command may be drawn. The rules read "make the API" as a
 * new API until "wider" arrives, and "delete the API" as complete until
 * "gateway" does. These checks wait one more moment where the next word is
 * likely to change what the command means. Waiting keeps the last good draft.
 */
import { parseBoardSceneIntent, type BoardState } from "@airboard/core";
import {
  normalizeSceneReference,
  resolveSceneIntentTargetIds,
  sceneElementReferenceLabels,
} from "../scene/sceneTargets.ts";
import { leavesCommandOpen } from "../voiceCommandRouter.ts";
import type { DraftCommand } from "./liveDraftReader.ts";

/** Words unchanged for this long are taken as the end of the command, or a real pause. */
export const SETTLED_WORDS_MS = 450;

/**
 * - `ready`: draw it now.
 * - `when_settled`: draw it once the words have stopped changing.
 * - `open`: the sentence is waiting for its next word ("called …"), so don't
 *   draw it however long the pause.
 */
export type DraftReadiness = "ready" | "when_settled" | "open";

/** Never the end of a command, not even once the sentence is over. */
const UNFINISHED_ENDING =
  /\b(?:called|named|labell?ed|titled|saying|to|between|and|or|with|from|as)$/iu;
/** Open while someone is speaking, but "Team A" and "Always connected" are names. */
const OPEN_WHILE_SPEAKING = /\b(?:connected|of|the|an?)$/iu;
/** "Option A": the last word follows one that needs no article after it. */
const LETTER_A_ENDING =
  /\b(?!(?:to|with|and|or|from|as|is|of|in|on|at|by|for|near|under|over|into|inside|behind|beside|below|above|between|called|named|labell?ed|titled|saying|add|make|put|place|draw|insert|create|connect|link)\s)[\p{L}\p{N}]+\s+a$/iu;
/** Could go on, but also ends real names ("Sign in") or means the whole board. */
const MAYBE_OPEN_ENDING =
  /\b(?:in|on|at|by|for|near|under|over|into|inside|behind|next|beside|side|all|every|everything|each|both)$/iu;

const CREATE_THE = /^(?:make|put|place|draw|add|insert|create)\s+the\s+(.+)$/iu;

function activeNames(board: BoardState): string[] {
  return Object.values(board.elements)
    .filter((element) => element.status === "active" && element.kind !== "connector")
    .flatMap((element) => sceneElementReferenceLabels(element).map(normalizeSceneReference))
    .filter(Boolean);
}

/** The text ends in a shape's name that is also the start of a longer one. */
function endsInShorterName(text: string, names: readonly string[]): boolean {
  const words = normalizeSceneReference(text).split(" ");
  return words.some((_, start) => {
    const ending = words.slice(start).join(" ");
    return (
      names.includes(ending) && names.some((name) => name.length > ending.length && name.startsWith(ending))
    );
  });
}

/** The command may end in the name of a shape on the board, not in a new name. */
function mayEndInAShape(command: DraftCommand): boolean {
  if (command.rule === "graph") return true;
  if (command.rule === "older") {
    return !["create_node", "rename_object", "rename_selection"].includes(command.operation.kind);
  }
  const { intent } = command;
  return intent.type !== "rename" && (intent.type !== "create" || intent.placement !== undefined);
}

function createsAShape(command: DraftCommand): boolean {
  return command.rule === "scene"
    ? command.intent.type === "create"
    : command.rule === "older" && command.operation.kind === "create_node";
}

/** `sentenceOver`: these are all the words there are, so what they say is what will run. */
export function draftReadiness(
  text: string,
  command: DraftCommand,
  before: BoardState,
  sentenceOver = false,
): DraftReadiness {
  const spoken = text.replace(/[\s.!?,;:]+$/u, "");
  if (UNFINISHED_ENDING.test(spoken)) return "open";
  if (sentenceOver) return "ready";
  if (LETTER_A_ENDING.test(spoken)) return "when_settled";
  if (OPEN_WHILE_SPEAKING.test(spoken)) return "open";
  if (MAYBE_OPEN_ENDING.test(spoken)) return "when_settled";
  const names = activeNames(before);
  const createThe = createsAShape(command) ? CREATE_THE.exec(spoken)?.[1] : undefined;
  if (createThe && names.includes(normalizeSceneReference(createThe))) return "when_settled";
  return mayEndInAShape(command) && endsInShorterName(spoken, names) ? "when_settled" : "ready";
}

const NAMING =
  /^(?:and\s+)?(?:called|named|labell?ed|titled|with\s+(?:the\s+)?(?:label|name|title|text))\s+(.+)$/iu;
const ALREADY_NAMED = /\b(?:called|named|labell?ed|titled)\s+\S/iu;
const WHEN = "(?:back|again|yesterday|today|tomorrow|earlier|later|this\\s+morning|last\\s+night)";
/**
 * "Called him", "called back yesterday": speech recognition writes names with
 * a capital, so these are lower case. "Called today" and "called it support"
 * could be names, and nobody phones like that.
 */
const CALLED_SOMEONE = new RegExp(
  `^(?:him|her|them|me|you)\\b|^(?:it|us)(?!\\s+(?!${WHEN}|(?:an?|the|in|off|on|out|up)\\b)\\S+$)\\b|^(?:yesterday|again|earlier)$|^${WHEN}(?:\\s+${WHEN})+$`,
  "u",
);

/** Places in a room or a calendar, not on a board: "next to the window", "near the end". */
const PLACE_IN_THE_ROOM =
  /\b(?:beginning|building|ceiling|chair|coffee|desk|door|end|floor|hall|house|kitchen|month|office|people|room|screen|start|station|time|wall|week|weekend|window|year)s?$/iu;

/** Words that say more about the command by themselves, so they can be drawn as they are heard. */
export function plainlyContinues(text: string): boolean {
  return NAMING.test(text) || /^(?:and|then)\s+(?:then\s+)?(?:make|connect|link|call|name|rename|add|move|delete|remove|colou?r|put)\b/iu.test(text);
}

/** Some word of `place` also names, or is part of the name of, something on the board. */
function soundsLikeAShape(place: string, board: BoardState): boolean {
  const onBoard = activeNames(board).flatMap((name) => name.split(" "));
  return normalizeSceneReference(place)
    .split(" ")
    .some((word) =>
      onBoard.some(
        (name) =>
          name === word ||
          (Math.min(name.length, word.length) >= 4 && (name.startsWith(word) || word.startsWith(name))),
      ),
    );
}

/**
 * Talk after a command can sound like more of it: "called him yesterday",
 * "next to the window". A name is taken only by a shape that has none, and a
 * place only when something on the board could be meant; the AI works out
 * which when it is not named exactly.
 */
export function reallyContinues(held: string, text: string, board: BoardState): boolean {
  const name = NAMING.exec(text)?.[1]?.replace(/[\s.!?,;:]+$/u, "");
  if (name) {
    // "Connect the box called Orders to the box" ... "called Payments".
    const shapes = /^(?:attach|connect|join|link)\b/iu.test(held) ? /,|\b(?:and|then|plus|to|with)\b/iu : /,|\b(?:and|then|plus)\b/iu;
    return !ALREADY_NAMED.test(held.split(shapes).at(-1)!) && !CALLED_SOMEONE.test(name);
  }
  if (leavesCommandOpen(held)) return true;
  const joined = parseBoardSceneIntent(`${held.replace(/[\s,.;:!?]+$/u, "")} ${text}`);
  const placement = joined?.type === "create" ? joined.placement : undefined;
  if (placement?.target !== "visible_label") return true;
  return (
    resolveSceneIntentTargetIds(board, { kind: "visible_label", label: placement.label }, []).length > 0 ||
    soundsLikeAShape(placement.label, board) ||
    // "The blue one", "the login": the AI knows what is meant.
    (placement.label.split(/\s+/u).length <= 3 && !PLACE_IN_THE_ROOM.test(placement.label))
  );
}

/**
 * Whether `text` can end a command that was left unfinished. A shape on the
 * board can ("delete" ... "the billing service"). Free words cannot, or any
 * reply in the room would become a name, except after "to": "rename the API"
 * ... "to Orders".
 */
export function finishes(command: DraftCommand, text: string): boolean {
  return mayEndInAShape(command) || /^to\s/iu.test(text);
}

/**
 * Whether the drawing of an unfinished reading can stay up while the AI works
 * on the whole sentence. A new shape can, under its own name. A change or a
 * deletion, or a name put together from the words that followed, was a
 * misreading: "delete the API connection to the database".
 */
export function staysForTheAi(text: string, command: DraftCommand): boolean {
  if (command.rule !== "scene" || command.intent.type !== "create") return false;
  return command.intent.generatedLabel === true || command.intent.label === undefined || ALREADY_NAMED.test(text);
}
