/**
 * Mends what speech recognition commonly gets wrong in a short command: full
 * stops at thinking pauses, past-tense verbs ("renamed the box"), and "call"
 * or "cold" for "called". Only used for commands already known to be meant for
 * Airo that do not read as a command as they were heard.
 *
 * A wrong guess here changes the board, while words left as they are go to the
 * AI planner, which can make sense of them. So each repair is for one mistake
 * seen in recordings, and only where the words can mean nothing else.
 */
import { isCommandShapedUtterance } from "../browserSpeech.ts";
import { isAside, isCommandContinuationUtterance } from "../voiceCommandRouter.ts";

/**
 * "Rename" is often heard as "renamed". Someone telling the room what Airo did
 * says the same words, so only verbs that change nothing the second time are
 * here: "Airo added a queue" and "Airo moved the API" are left to the AI.
 */
const VERBS: Readonly<Record<string, string>> = {
  changed: "change",
  deleted: "delete",
  relabeled: "relabel",
  relabelled: "relabel",
  removed: "remove",
  renamed: "rename",
};

const CREATE_VERB = "(?:add|create|make|insert|place|draw|put)";
const COLOUR = "(?:red|blue|green|yellow|orange|purple|pink|teal|gr[ae]y|black|white|brown)";

/** Words that need another after them, so a full stop there is only a pause. */
const NEEDS_MORE = /\b(?:called|named|to|the|an?|and|with|from|between)$/iu;

/** The words before the full stop are unfinished, and these carry them on. */
const CARRIES_ON =
  /^(?:called|named|labell?ed|titled|and|with|to|from|in|on|at|of|for|next|beside|below|above|under|over|near|inside|between|behind|into|here|there|the|an?|red|blue|green|yellow|orange|purple|pink|gr[ae]y|black|white)\b/iu;

/** Nothing else follows, so it is where the new shape goes. */
const JUST_A_PLACE = /^(?:(?:over|right|down|up)\s+)?(?:here|there)[\s.!]*$/iu;

/** "Um" is often heard as "arm" or "a": "arm, add an API". */
const LEADING_FILLER =
  /^(?:(?:a|arm|erm|uh|um)\b[\s.,\u2026]*)+(?=(?:add|align|attach|change|connect|create|delete|insert|make|move|place|remove|rename)\b)/iu;

/** "Called" was heard as "call" or "cold", at the start of a sentence or just before one. */
const CALLED_SENTENCE = /^(?:call|cold|cooled)\s+/iu;
const ENDS_IN_CALLED = /(?<!\b(?:api|conference|phone|sales|support|video|zoom))\s+(?:calls?|cold|cooled)$/iu;
/** A new shape that has no name yet. */
const UNNAMED = new RegExp(`^${CREATE_VERB}\\s+(?!.*\\b(?:called|named|labell?ed|titled|saying)\\b)`, "iu");
/** "Call me later", "Cold start is an issue", "Call. Next to the API". */
const NOT_A_NAME =
  /^(?:it|this|that|these|those|them|him|her|me|you|us|to|the|an?|for|from|and|with|in|on|at|by|of|next|beside|below|above|under|over|near|inside|between|behind|into|here|there|left|right|called|named|labell?ed|titled|saying)\b|\b(?:is|are|was|were|about|if|when|before|after|now|again|back|later|today|tonight|tomorrow|yesterday)\b/iu;

/** "Cache" is often heard as "cash", which is nothing on a board. */
const CACHE = new RegExp(
  `^(${CREATE_VERB}|added)\\s+(an?\\s+|the\\s+)?cash(?=$|\\s+(?:called|named|next\\s+to|beside|below|above|under|here|there|to\\s+the|on\\s+the)\\b)`,
  "iu",
);

/** "Rename it two Payments", but not "rename it two factor auth". */
const TO_HEARD_AS_TWO =
  /^(rename\s+\w+)\s+two\s+(?!(?:by|factor|hop|level|pass|part|party|phase|pizza|point|sided|stage|step|tier|way)\b)(?!.*\b(?:to|as)\b)/iu;

function couldBeAName(sentence: string): boolean {
  const name = sentence.replace(/[\s.!?;]+$/u, "");
  return (
    name.split(/\s+/u).length <= 4 &&
    !NOT_A_NAME.test(name) &&
    !isCommandShapedUtterance(name) &&
    !isAside(name)
  );
}

/** `next` with "called" put back, when it names the new shape in `before`. */
function namesIt(before: string, next: string): string | null {
  if (!UNNAMED.test(mendWords(before))) return null;
  if (!CALLED_SENTENCE.test(next) && !ENDS_IN_CALLED.test(before)) return null;
  const name = next.replace(CALLED_SENTENCE, "");
  return couldBeAName(name) ? `called ${name}` : null;
}

/**
 * Takes out the full stops that were only thinking pauses. After words that
 * are a command already, only more of that command joins it: "Add a database.
 * Called Orders", not "Add a database. There we go".
 */
function joinPauses(heard: string, isCommand: (words: string) => boolean): string {
  const [first = "", ...rest] = heard.split(/(?<=[.!?;])\s+/u);
  return rest.reduce((said, next) => {
    const before = said.replace(/[.!?;]+$/u, "");
    if (before === said) return `${said} ${next}`;
    const naming = namesIt(before, next);
    if (naming) return `${before.replace(ENDS_IN_CALLED, "")} ${naming}`;
    const carriesOn = isCommand(mendWords(before))
      ? isCommandContinuationUtterance(next) || JUST_A_PLACE.test(next)
      : CARRIES_ON.test(next) || (NEEDS_MORE.test(before) && !isCommandShapedUtterance(next));
    return `${carriesOn && !isAside(next) ? before : said} ${next}`;
  }, first);
}

function mendWords(heard: string): string {
  return heard
    .replace(/[\s.!?,;:]+$/u, "")
    .replace(LEADING_FILLER, "")
    // "Airo makes it red" was "make it red"; "makes it bigger" would grow it again.
    .replace(new RegExp(`^makes(?=\\s+(?!an?\\b).*\\b${COLOUR}$)`, "iu"), "make")
    .replace(CACHE, (_, verb: string, article = "a ") => `${/^added$/iu.test(verb) ? "add" : verb} ${article}cache`)
    .replace(/^\w+/u, (verb) => VERBS[verb.toLowerCase()] ?? verb)
    .replace(TO_HEARD_AS_TWO, "$1 to ");
}

export function mendSpokenCommand(heard: string, isCommand: (words: string) => boolean): string {
  return mendWords(joinPauses(heard.trim(), isCommand));
}

/** What people say once they see it: "Call it Payments. That's better." */
const REMARK =
  /^(?:(?:there|here)\s+(?:we|you)\s+go|that['\u2019]?s\s+(?:it|better|good|great|right|all|fine|perfect|nice|enough)|(?:okay\s+|ok\s+|great\s+|perfect\s+)?(?:thanks|thank\s+you)(?:\s+(?:so\s+much|very\s+much|a\s+lot|again|airo|all|everyone|guys))?|(?:perfect|great|nice|good|cool|awesome|excellent|lovely)(?:\s+(?:one|job|stuff|work))?|okay|ok|right|alright|yeah|yes|please)[.!]*$/iu;

/** The sentence without a remark after it, or null when there is none. */
export function withoutRemark(heard: string): string | null {
  const [, command, remark] = /^(.*\S)[.!?;]\s+([^.!?;]+[.!]*)$/u.exec(heard) ?? [];
  if (!command || !remark || !REMARK.test(remark) || /\b(?:dr|mr|mrs|ms|st|vs|no)$/iu.test(command)) return null;
  // The text of a note may end in one: "a sticky saying we shipped it. Nice work."
  return /\b(?:saying|says|reading|with\s+the\s+text)\b/iu.test(command) ? null : command;
}
