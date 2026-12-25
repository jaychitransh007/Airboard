import assert from "node:assert/strict";
import { test } from "node:test";
import { commandForHeardSpeech, drawSemanticPlan, readLiveDraft } from "../src/features/board/liveDraft/liveDraftReader.ts";
import { LOST_SPEECH_MS } from "../src/features/board/liveDraft/liveDrawing.ts";
import { LIVE_DRAWING_OVERRIDE_KEY, liveDrawingEnabled } from "../src/features/board/liveDraft/liveDrawingSwitch.ts";
import { GLIDE_MS, ShapeGlide } from "../src/features/board/liveDraft/shapeGlide.ts";
import { VOICE_COALESCE_HOLD_MS } from "../src/features/board/voiceCommandRouter.ts";
import { activeLabels, boardWith, labelOf, makeSpokenBoard, testEnv } from "./support/spokenBoard.mjs";

const drawn = (spoken) => activeLabels(spoken.screen().board);
const saved = (spoken) => activeLabels(spoken.board());
const shape = (board, label) => Object.values(board.elements).find(
  (element) => element.status === "active" && labelOf(element) === label,
);
const createPlan = (...labels) => ({
  status: "resolved",
  actions: labels.map((label, index) => ({
    type: "create", handle: `n${index}`, nodeType: "database", label, placement: { kind: "auto" },
  })),
});

test("a shape appears while the sentence is still being spoken, and only on screen", () => {
  const spoken = makeSpokenBoard();
  spoken.interim("Airo add a");
  assert.deepEqual(drawn(spoken), []);
  spoken.interim("Airo add a database");
  assert.deepEqual(drawn(spoken), ["Database"]);
  assert.deepEqual(saved(spoken), []);
  assert.ok(spoken.screen().opacity.get(shape(spoken.screen().board, "Database").id) < 1);
});

test("the shape waits for its name, then takes it without being replaced", () => {
  const spoken = makeSpokenBoard();
  spoken.interim("Airo add a database");
  const { id } = shape(spoken.screen().board, "Database");
  spoken.interim("Airo add a database called");
  spoken.clock.tick(2_000);
  spoken.interim("Airo add a database called");
  assert.deepEqual(drawn(spoken), ["Database"], "never labelled “called”, however long the pause");
  spoken.interim("Airo add a database called Orders");
  assert.deepEqual(drawn(spoken), ["Orders"]);
  assert.equal(shape(spoken.screen().board, "Orders").id, id);
});

test("the command that runs lands exactly on its draft", () => {
  for (const words of [
    "Airo add a database called Orders",
    "Airo add two circles here",
    "Airo connect User to API",
    "Airo add a cache below the API",
    "Airo add a queue connected to the API",
    "Airo make the API wider",
    "Airo move the API left",
    "Airo rename the API to Gateway",
    "Airo make the API a database",
    "Airo delete the API",
  ]) {
    const spoken = makeSpokenBoard({ board: boardWith({ User: "user", API: "api" }) });
    spoken.say(words);
    const place = ({ id, status, transform, shapeKind }) => [id, status, transform, shapeKind];
    const { board, opacity } = spoken.screen();
    const draft = Object.values(board.elements).filter(({ id }) => !(opacity.get(id) < 0.5)).map(place);
    assert.deepEqual(spoken.ran, [], words);
    spoken.clock.tick(VOICE_COALESCE_HOLD_MS);
    assert.equal(spoken.ran.length, 1, words);
    const result = Object.values(spoken.board().elements).filter(({ status }) => status === "active").map(place);
    assert.deepEqual(draft, result, words);
    assert.equal(spoken.live.showsDraft(), false, words);
  }
});

test("each new word re-reads the whole sentence instead of adding to it", () => {
  const spoken = makeSpokenBoard({ board: boardWith(["Orders"]) });
  spoken.say("Airo move Orders left", { end: false });
  const left = shape(spoken.screen().board, "Orders").transform.x;
  assert.ok(left < shape(spoken.board(), "Orders").transform.x);
  for (let update = 0; update < 5; update += 1) spoken.interim("Airo move Orders left");
  assert.equal(shape(spoken.screen().board, "Orders").transform.x, left);
});

test("a delete fades the shape and removes it only when it runs", () => {
  const spoken = makeSpokenBoard({ board: boardWith(["Orders"]) });
  spoken.say("Airo delete Orders");
  assert.deepEqual(drawn(spoken), ["Orders"]);
  assert.ok(spoken.screen().opacity.get("shape-Orders") < 0.5);
  assert.deepEqual(saved(spoken), ["Orders"]);
  spoken.clock.tick(VOICE_COALESCE_HOLD_MS);
  assert.deepEqual(drawn(spoken), []);
});

test("“delete the API” waits when the board also has an API Gateway", () => {
  const board = boardWith({ API: "square", "API Gateway": "square" });
  const straight = makeSpokenBoard({ board });
  straight.interim("Airo delete the API");
  assert.equal(straight.live.showsDraft(), false);
  straight.interim("Airo delete the API gateway");
  assert.deepEqual([...straight.screen().opacity.keys()], ["shape-API Gateway"]);

  const stopped = makeSpokenBoard({ board });
  stopped.interim("Airo delete the API");
  stopped.clock.tick(480);
  stopped.interim("Airo delete the API");
  assert.deepEqual([...stopped.screen().opacity.keys()], ["shape-API"]);
});

test("“make the API …” is not drawn as a second API", () => {
  const spoken = makeSpokenBoard({ board: boardWith({ API: "api" }) });
  spoken.interim("Airo make the API");
  assert.deepEqual(drawn(spoken), ["API"]);
  spoken.interim("Airo make the API wider");
  assert.deepEqual(drawn(spoken), ["API"]);
  assert.ok(shape(spoken.screen().board, "API").transform.width > shape(spoken.board(), "API").transform.width);
});

test("a command said in two pieces becomes one drawing", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a database.");
  const { id } = shape(spoken.screen().board, "Database");
  spoken.clock.tick(600);
  spoken.interim("called");
  assert.deepEqual(drawn(spoken), ["Database"]);
  spoken.interim("called Orders");
  assert.deepEqual(drawn(spoken), ["Orders"]);
  spoken.final("Called Orders.");
  spoken.clock.tick(5_000);
  assert.deepEqual(saved(spoken), ["Orders"]);
  assert.equal(shape(spoken.board(), "Orders").id, id);
  assert.equal(spoken.ran.length, 1);
});

test("words that finish an unfinished command join it", () => {
  const spoken = makeSpokenBoard({ board: boardWith(["Billing Service", "Orders"]) });
  spoken.say("Airo delete.");
  spoken.say("The billing service.");
  spoken.clock.tick(5_000);
  assert.deepEqual(saved(spoken), ["Orders"]);
});

test("talk that only sounds like more of the command is kept out", () => {
  for (const talk of ["called him yesterday", "next to the window", "the billing meeting was long"]) {
    const spoken = makeSpokenBoard();
    spoken.say("Airo add a database");
    spoken.clock.tick(300);
    spoken.say(talk, { ms: 100 });
    spoken.clock.tick(5_000);
    assert.deepEqual(saved(spoken), ["Database"], talk);
    assert.equal(spoken.ran[0], "add a database", talk);
  }
});

test("a reply in the room never becomes the end of a command", () => {
  for (const [held, reply] of [
    ["Airo rename the API to", "No, never mind."],
    ["Airo rename the API to", "Thanks Bob."],
    ["Airo rename the API to", "You're on mute."],
    ["Airo rename the API to", "Hmm, let me think."],
    ["Airo rename the API", "To what?"],
    ["Airo rename the API", "To be honest"],
    ["Airo rename the API", "as usual"],
    ["Airo rename the API", "As discussed."],
    ["Airo rename the API", "To clarify."],
    ["Airo rename the API to", "I don't know."],
    ["Airo call it", "Payments went down"],
    ["Airo add text saying", "Thanks Bob."],
  ]) {
    const spoken = makeSpokenBoard({ board: boardWith({ API: "api" }), selectedIds: ["shape-API"] });
    spoken.say(held);
    spoken.clock.tick(200);
    spoken.say(reply);
    spoken.clock.tick(6_000);
    assert.deepEqual(saved(spoken), ["API"], `${held} … ${reply}`);
  }
});

test("a shape whose name never came has none", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a box called");
  const [before] = Object.values(spoken.screen().board.elements);
  spoken.clock.tick(300);
  spoken.say("Hold on.");
  spoken.clock.tick(6_000);
  const [box, ...others] = Object.values(spoken.board().elements);
  assert.equal(others.length, 0);
  assert.equal(labelOf(box) ?? "", "");
  assert.equal(box.id, before.id);
});

test("a name or a place after a pause still joins", () => {
  for (const [held, more, ran] of [
    ["Airo add a box", "called In Progress", "add a box called In Progress"],
    ["Airo add a box", "called for review", "add a box called for review"],
    ["Airo add a box", "called Today", "add a box called Today"],
    ["Airo add a service called Orders and a database", "called Payments", "add a service called Orders and a database called Payments"],
    ["Airo add a cache", "next to the billing box", "add a cache next to the billing box"],
    ["Airo add a cache", "next to the payments service", "add a cache next to the payments service"],
    ["Airo rename the billing service", "to payments?", "rename the billing service to payments"],
    ["Airo add a decision called", "Approved?", "add a decision called Approved"],
    ["Airo add a decision called", "Is it paid?", "add a decision called Is it paid"],
    ["Airo add a section called", "What went well.", "add a section called What went well"],
    ["Airo add a box", "called today.", "add a box called today"],
    ["Airo add a box", "called it support.", "add a box called it support"],
    ["Airo add a box. Okay.", "called Orders.", "add a box. Okay called Orders"],
  ]) {
    const spoken = makeSpokenBoard({ board: boardWith({ "Billing Service": "process", Payment: "process" }) });
    spoken.say(held);
    spoken.clock.tick(300);
    spoken.say(more);
    spoken.clock.tick(6_000);
    assert.deepEqual(spoken.ran, [ran]);
  }
});

test("words that turn out not to belong to a held command take their drawing with them", () => {
  const spoken = makeSpokenBoard({ board: boardWith(["Billing Service"]) });
  spoken.say("Airo delete");
  spoken.clock.tick(300);
  spoken.say("the billing service", { end: false });
  spoken.clock.tick(480);
  spoken.interim("the billing service");
  assert.equal(spoken.screen().opacity.size, 1, "it could be what to delete");
  spoken.interim("the billing service is really slow today");
  assert.equal(spoken.screen().opacity.size, 0);
  spoken.final();
  spoken.clock.tick(6_000);
  assert.deepEqual(saved(spoken), ["Billing Service"]);
});

test("talk right after a command does not make its shape jump", () => {
  for (const talk of ["next to the user you can see the gateway", "near the end we rushed", "Red flags everywhere I look"]) {
    const spoken = makeSpokenBoard({ board: boardWith({ User: "user" }) });
    spoken.say("Airo add a queue");
    const before = JSON.stringify(shape(spoken.screen().board, "Queue").transform);
    spoken.paints.length = 0;
    spoken.say(talk);
    for (const { board } of spoken.paints) {
      const queue = Object.values(board.elements).find((element) => labelOf(element) === "Queue");
      assert.equal(JSON.stringify(queue?.transform), before, talk);
    }
  }
});

test("a long name after a pause is not cut off", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a database");
  spoken.clock.tick(900);
  spoken.say("called customer orders archive for weekly reporting", { ms: 700 });
  spoken.clock.tick(6_000);
  assert.deepEqual(saved(spoken), ["customer orders archive for weekly reporting"]);
});

test("a follow-up that began in time runs, however long it takes to say", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a queue");
  spoken.clock.tick(1_200 + 7_600);
  spoken.say("make it red");
  spoken.clock.tick(6_000);
  assert.deepEqual(spoken.ran, ["add a queue", "make it red"]);
});

test("a later command is drawn on top of one that has not run yet", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a database");
  spoken.say("Airo add a cache next to the database", { end: false, ms: 50 });
  assert.deepEqual(drawn(spoken).sort(), ["Cache", "Database"]);
  spoken.final();
  spoken.clock.tick(5_000);
  assert.deepEqual(saved(spoken).sort(), ["Cache", "Database"]);
  const [cache, database] = ["Cache", "Database"].map((label) => shape(spoken.board(), label).transform);
  assert.ok(cache.x > database.x);
});

test("two commands in one sentence are both drawn, the second knowing the first", () => {
  const spoken = makeSpokenBoard({ board: boardWith(["Orders"]), selectedIds: ["shape-Orders"] });
  spoken.say("Airo add a database. Airo make it red", { end: false });
  const red = shape(spoken.screen().board, "Database");
  assert.notDeepEqual(red.style.fill, shape(spoken.board(), "Orders").style.fill);
  assert.deepEqual(shape(spoken.screen().board, "Orders").style, shape(spoken.board(), "Orders").style);
  spoken.final();
  spoken.clock.tick(5_000);
  assert.deepEqual(shape(spoken.board(), "Database").style, red.style);
});

test("room talk draws nothing, with or without a recent command", () => {
  const spoken = makeSpokenBoard();
  spoken.say("we should add a database next week");
  assert.equal(spoken.live.showsDraft(), false);
  spoken.say("Airo add a queue");
  spoken.clock.tick(3_000);
  spoken.say("add a ticket for that", { end: false });
  spoken.clock.tick(600);
  spoken.interim("add a ticket for that");
  assert.equal(spoken.live.showsDraft(), false);
});

test("without the name, a command is drawn only once the words have stopped", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a queue");
  spoken.clock.tick(3_000);
  spoken.interim("make it red");
  assert.equal(spoken.live.showsDraft(), false);
  spoken.clock.tick(480);
  spoken.interim("make it red");
  assert.equal(spoken.live.showsDraft(), true);
});

test("undo takes back the drawing and the command behind it", () => {
  const spoken = makeSpokenBoard();
  assert.equal(spoken.undo(), null, "nothing drawn: undo works as usual");
  spoken.say("Airo add a database", { end: false });
  assert.deepEqual(spoken.undo(), { held: false, running: false });
  assert.deepEqual(drawn(spoken), []);
  spoken.interim("Airo add a database called Orders");
  spoken.final();
  spoken.clock.tick(5_000);
  assert.deepEqual(saved(spoken), []);
  assert.deepEqual(spoken.ran, []);

  spoken.say("Airo add a cache");
  spoken.clock.tick(5_000);
  assert.deepEqual(saved(spoken), ["Cache"], "the next sentence counts again");
});

test("undo in the second half of a command takes back both halves", () => {
  for (const more of ["and make it red", "and delete the API", "and connect it to the API", "then add a cache"]) {
    const spoken = makeSpokenBoard({ board: boardWith({ API: "api" }), selectedIds: ["shape-API"] });
    spoken.say("Airo add a database");
    spoken.clock.tick(300);
    spoken.say(more, { end: false });
    assert.equal(spoken.undo().held, true);
    spoken.interim(`${more} please`);
    assert.equal(spoken.live.showsDraft(), false, more);
    spoken.final();
    spoken.clock.tick(5_000);
    assert.deepEqual(spoken.ran, [], more);
    assert.deepEqual(saved(spoken), ["API"], more);
  }
});

test("undo takes back only the latest of several commands, before their sentence ends or after", () => {
  for (const end of [false, true]) {
    const spoken = makeSpokenBoard();
    spoken.say("Airo add a database called Billing. Airo add a queue. Airo add a cache", { end });
    spoken.undo();
    assert.deepEqual(drawn(spoken), ["Billing", "Queue"]);
    if (!end) {
      spoken.undo();
      assert.deepEqual(drawn(spoken), ["Billing"], "and once more");
      spoken.interim("Airo add a database called Billing. Airo add a queue. Airo add a cache here. Airo add a user");
      assert.deepEqual(drawn(spoken), ["Billing", "User"]);
      spoken.final();
    }
    spoken.clock.tick(6_000);
    assert.deepEqual(saved(spoken), end ? ["Billing", "Queue"] : ["Billing", "User"]);
  }
});

test("undo leaves a held command alone when a separate one is being said", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a database called Billing");
  spoken.clock.tick(300);
  spoken.router.openGate({ mode: "ptt" });
  spoken.say("add a queue", { end: false });
  assert.deepEqual(drawn(spoken), ["Billing", "Queue"]);
  assert.equal(spoken.undo().held, false);
  spoken.interim("add a queue called Jobs");
  assert.deepEqual(drawn(spoken), ["Billing"]);
  spoken.final();
  spoken.clock.tick(6_000);
  assert.deepEqual(saved(spoken), ["Billing"]);
});

test("nothing stays on screen when the palm opens after an undo", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a database");
  spoken.clock.tick(300);
  spoken.interim("Hey");
  spoken.undo();
  spoken.interim("Hey Airo add a cache");
  assert.deepEqual(drawn(spoken), ["Cache"]);
  spoken.router.openGate({ mode: "ptt" });
  spoken.final("Hey Airo add a cache here");
  spoken.clock.tick(6_000);
  assert.deepEqual(drawn(spoken), saved(spoken));
});

test("undo takes back “delete it” even when it leaves nothing drawn", () => {
  const spoken = makeSpokenBoard({ board: boardWith({ API: "api" }) });
  spoken.say("Airo add a database");
  spoken.clock.tick(300);
  spoken.router.openGate({ mode: "ptt" });
  spoken.say("delete it", { end: false });
  spoken.clock.tick(480);
  spoken.interim("delete it");
  assert.deepEqual(drawn(spoken), ["API"]);
  assert.notEqual(spoken.undo(), null);
  assert.deepEqual(drawn(spoken), ["API", "Database"]);
});

test("a command that was taken back stays gone when voice goes off before its sentence ends", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a database called Orders", { end: false });
  spoken.undo();
  spoken.router.reset();
  spoken.coalescer.cancel();
  spoken.live.stop();
  spoken.final("Airo add a database called Orders");
  spoken.clock.tick(5_000);
  assert.deepEqual(saved(spoken), []);
});

test("words that lead into the next “Airo” are not part of the name before it", () => {
  for (const lead of ["Hey", "And", "And then", "So,", "Okay"]) {
    const spoken = makeSpokenBoard();
    spoken.say(`Airo add a database called Orders. ${lead} Airo add a cache`);
    spoken.clock.tick(6_000);
    assert.deepEqual(saved(spoken), ["Orders", "Cache"], lead);
  }
  for (const lead of ["hey", "and"]) {
    const spoken = makeSpokenBoard();
    spoken.say(`Airo add a database called Orders ${lead} Airo add a cache`);
    spoken.clock.tick(6_000);
    assert.deepEqual(saved(spoken), ["Orders", "Cache"], lead);
  }
});

test("words that were taken back are no longer shown as a command", () => {
  const spoken = makeSpokenBoard();
  const meant = (words) => {
    const { decisions, mayJoin } = spoken.live.stillMeant(spoken.router.peek(words));
    return [decisions.map(({ command }) => command), mayJoin];
  };
  spoken.say("Airo add a database", { end: false });
  assert.deepEqual(meant("Airo add a database"), [["add a database"], true]);
  spoken.undo();
  spoken.interim("Airo add a database and honestly");
  assert.deepEqual(meant("Airo add a database and honestly"), [[], false]);
  spoken.interim("Airo add a database and honestly. Airo add a cache");
  assert.deepEqual(meant("Airo add a database and honestly. Airo add a cache"), [["add a cache"], false]);
});

test("after undo, a new “Airo” in the same breath counts", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a database", { end: false });
  spoken.undo();
  spoken.interim("Airo add a database. Airo add a cache");
  assert.deepEqual(drawn(spoken), ["Cache"]);
  spoken.final();
  spoken.clock.tick(5_000);
  assert.deepEqual(spoken.ran, ["add a cache"]);
});

test("undo leaves an earlier command alone that the AI is still working on", () => {
  const spoken = makeSpokenBoard({ board: boardWith({ API: "api" }) });
  // Closed and started, with nothing on screen, as while the AI is planning it.
  spoken.interim("Airo sketch how people sign in");
  const [planning] = spoken.live.closeTurn("1:0", spoken.router.peek("Airo sketch how people sign in"));
  spoken.live.start(planning);
  spoken.live.noteInterim("1:1", "Airo add a cache");
  assert.deepEqual(drawn(spoken), ["API", "Cache"]);
  assert.deepEqual(spoken.live.dismiss(), { held: false, running: false });
  assert.equal(spoken.live.isDismissed(planning), false);
  assert.deepEqual(drawn(spoken), ["API"]);
});

test("a command that was dropped while held leaves no ghost", () => {
  const spoken = makeSpokenBoard({ board: boardWith({ API: "api" }) });
  spoken.say("Airo add a database");
  // The board is hidden: the hold is cancelled and drafts stop.
  spoken.coalescer.cancel();
  spoken.live.stop();
  assert.equal(spoken.live.showsDraft(), false);
  // Even if someone forgets to say so, the next held command clears it.
  spoken.say("Airo add a queue");
  spoken.coalescer.cancel();
  spoken.say("Airo add a cache");
  spoken.clock.tick(5_000);
  assert.deepEqual(drawn(spoken).sort(), ["API", "Cache"]);
});

test("pressing a draft makes it real as it is drawn, name included", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a database");
  spoken.clock.tick(300);
  spoken.say("called Orders", { end: false });
  assert.deepEqual(drawn(spoken), ["Orders"]);
  spoken.press();
  assert.deepEqual(saved(spoken), ["Orders"]);
  spoken.final("called Orders");
  spoken.clock.tick(5_000);
  assert.deepEqual(spoken.ran, ["add a database called Orders"], "the words are not used twice");
});

test("pressing a draft leaves out words that are not drawn yet", () => {
  const spoken = makeSpokenBoard({ board: boardWith({ API: "api" }) });
  spoken.say("Airo add a database");
  spoken.clock.tick(300);
  spoken.say("and connect it to the", { end: false });
  spoken.press();
  assert.deepEqual(spoken.ran, ["add a database"]);
  assert.deepEqual(saved(spoken), ["API", "Database"]);
  spoken.interim("and connect it to the API");
  spoken.final();
  spoken.clock.tick(6_000);
  assert.deepEqual(spoken.ran, ["add a database", "and connect it to the API"]);
});

test("a sentence that is cut off leaves nothing behind", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a database", { end: false });
  spoken.clock.tick(LOST_SPEECH_MS);
  assert.equal(spoken.live.showsDraft(), false);
  spoken.say("Airo add a database", { end: false });
  spoken.live.stop();
  assert.equal(spoken.live.showsDraft(), false);
});

test("other people's edits stay visible under a draft", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a database", { end: false });
  spoken.setBoard(boardWith(["Orders"]));
  assert.deepEqual(drawn(spoken).sort(), ["Database", "Orders"]);
});

test("once the sentence is over, a misread start does not stay on screen", () => {
  const board = boardWith({ API: "api", Database: "database" });
  for (const words of [
    "Airo delete the API connection to the database",
    "Airo make the API red like the database was before",
    "Airo make a database, a queue and a cache",
    "Airo remove the database from the diagram legend",
  ]) {
    const spoken = makeSpokenBoard({ board });
    spoken.say(words);
    assert.deepEqual(drawn(spoken).sort(), ["API", "Database"], words);
    assert.equal(spoken.screen().opacity.size, 0, words);
  }
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a database called Orders that keeps everything people bought");
  assert.deepEqual(drawn(spoken).length, 1, "a new shape under its own name stays while the AI works");
});

test("a name that ends in “A” is drawn in full before it runs", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a circle called Option A");
  assert.deepEqual(drawn(spoken), ["Option A"]);
});

test("“here” follows the hand until the sentence ends, in every grammar", () => {
  for (const words of ["Airo add a note here", "Airo add a decision block here"]) {
    const spoken = makeSpokenBoard();
    spoken.movePointer({ x: 150, y: 120 });
    spoken.say(words, { end: false });
    spoken.movePointer({ x: 700, y: 500 });
    spoken.interim(words);
    const [followed] = Object.values(spoken.screen().board.elements);
    spoken.final();
    spoken.movePointer({ x: 0, y: 0 });
    spoken.clock.tick(5_000);
    const [placed] = Object.values(spoken.board().elements);
    const { x, y, width, height } = placed.transform;
    assert.ok(Math.abs(x + width / 2 - 700) < 80 && Math.abs(y + height / 2 - 500) < 80, words);
    assert.deepEqual(followed.transform, placed.transform, "it lands on its draft");
  }
});

test("“select all” counts for the next command's draft", () => {
  const spoken = makeSpokenBoard({ board: boardWith(["Orders", "Billing"]) });
  spoken.interim("Airo select all. Airo delete them");
  assert.equal(spoken.screen().opacity.size, 2);
});

test("a change to hundreds of shapes is not worked out on every word", () => {
  const names = Array.from({ length: 300 }, (_, index) => `Shape ${index}`);
  const board = boardWith(names);
  const spoken = makeSpokenBoard({ board, selectedIds: Object.keys(board.elements) });
  spoken.interim("Airo delete them");
  assert.equal(spoken.live.showsDraft(), false);
});

test("the answer to a free-form request replaces what was drawn so far", () => {
  const spoken = makeSpokenBoard();
  spoken.say("Airo add a database and then feed it to three workers", { end: false });
  assert.deepEqual(drawn(spoken), ["Database"]);
  const [key] = spoken.live.closeTurn("1:0", spoken.router.peek("Airo add a database and then feed it to three workers"));
  const command = "add a database and then feed it to three workers";
  assert.equal(spoken.live.showPlan(key, "something else", createPlan("Store")), false);
  assert.equal(spoken.live.showPlan(key, command, createPlan("Store", "Workers")), true);
  assert.deepEqual(drawn(spoken).sort(), ["Store", "Workers"]);
});

test("an answer that would change or delete something is not shown early", () => {
  const spoken = makeSpokenBoard({ board: boardWith(["Orders"]) });
  const heard = "Airo tidy up the orders area for me";
  const [key] = spoken.live.closeTurn("1:0", spoken.router.peek(heard));
  assert.equal(
    spoken.live.showPlan(key, "tidy up the orders area for me", {
      status: "resolved",
      actions: [{ type: "delete", targets: [{ kind: "visible_label", label: "Orders" }] }],
    }),
    false,
  );
});

test("reports when the drawing appeared and when it became right", () => {
  const spoken = makeSpokenBoard();
  const start = spoken.clock.now();
  spoken.say("Airo add a database called Orders", { ms: 100 });
  spoken.clock.tick(5_000);
  const [{ firstDrawnAt, rightAt, closedAt }] = spoken.settled;
  assert.equal(firstDrawnAt - start, 300);
  assert.equal(rightAt - start, 500);
  assert.equal(closedAt - start, 600 + VOICE_COALESCE_HOLD_MS);
});

test("a drawing counts as right only from when the hand points at the right thing", () => {
  const spoken = makeSpokenBoard({ board: boardWith(["API", "Cache", "Orders"]) });
  const point = (...ids) => ({ point: null, startTargetId: ids[0], pointedIds: ids });
  spoken.pointAt(point("shape-API", "shape-Cache"));
  spoken.say("Airo connect this to that", { end: false });
  spoken.pointAt(point("shape-API", "shape-Orders"));
  const moved = spoken.clock.now();
  spoken.interim("Airo connect this to that");
  spoken.final();
  spoken.clock.tick(5_000);
  assert.equal(spoken.settled[0].rightAt, moved);
  assert.ok(spoken.settled[0].firstDrawnAt < moved);
});

test("reading never changes the board it is given", () => {
  const board = boardWith({ User: "user", API: "api" });
  const before = structuredClone(board);
  for (const command of ["delete the API", "connect User to API", "make the API red", "add a user", "undo", ""]) {
    readLiveDraft(command, { board, selectedIds: [] }, testEnv(), () => crypto.randomUUID());
  }
  drawSemanticPlan(createPlan("Store"), { board, selectedIds: [] }, testEnv(), () => crypto.randomUUID());
  assert.deepEqual(board, before);
});

test("mends common mishearings of a command", () => {
  for (const [heard, command] of [
    ["Add a database. Called Orders.", "Add a database Called Orders"],
    ["add a database call. Customer orders.", "add a database called Customer orders"],
    ["Add a service. Call billing.", "Add a service called billing"],
    ["Add a box. Next to the API.", "Add a box. Next to the API"],
    ["Add a circle. Here.", "Add a circle. Here"],
    ["renamed it to Payments", "rename it to Payments"],
    ["rename it two Payments", "rename it to Payments"],
    ["arm, add a circle here", "add a circle here"],
    ["rename the API to. Payments", "rename the API to Payments"],
    ["arm, add an API", "add an API"],
    ["add a cash", "add a cache"],
    ["added cash next to the API", "add a cache next to the API"],
    ["makes selected red", "make selected red"],
  ]) {
    assert.equal(commandForHeardSpeech(heard), command);
  }
});

test("words that were heard right are left alone", () => {
  for (const heard of [
    "rename step two to Deploy",
    "add a phone call step",
    "add a video call service",
    "add an API call to the database",
    "add a cash on delivery step",
    // The rest is for the AI, word for word.
    "Add a database. Call it Orders.",
    "Add a sticky: call Bob tomorrow.",
    "Add a circle. Here is why.",
    "Add a database. The API is slow.",
    "Add a database. Call me later.",
    "Add a database. Call Bob about it.",
    "Add an API call. Make it red.",
    "Add an API call next to the user.",
    "Add a database. Right below Orders.",
    "Add a user. Please add database.",
    "Delete the API. Please wait.",
    "Delete the API. Okay no.",
    "Rename the API to. Let me think.",
    "rename it two factor auth",
    "rename this two way sync",
    // Said about what Airo did, these would change the board a second time.
    "Added a queue.",
    "placed a queue next to the API",
    "reduced the size of the API",
    "makes it bigger",
    "plays a role in the API",
    "moved the API left",
    "connected the user to the API",
    "adds a database while you talk",
    "makes a list",
  ]) {
    assert.equal(commandForHeardSpeech(heard).replace(/\.$/u, ""), heard.replace(/\.$/u, ""));
  }
});

test("a remark after a command is not part of its name", () => {
  for (const [heard, command] of [
    ["Add a database. There we go.", "Add a database"],
    ["Call it Payments. That's better.", "Call it Payments"],
    ["Add a database called Orders. Thank you.", "Add a database called Orders"],
    ["Renamed it to Payments. Perfect.", "rename it to Payments"],
    // These say more about the command, or are part of the text.
    ["Add a database. Right here.", "Add a database. Right here"],
    ["Add a box. Right of Orders.", "Add a box. Right of Orders"],
    ["Add a sticky saying we shipped it. Nice work.", "Add a sticky saying we shipped it. Nice work"],
  ]) {
    assert.equal(commandForHeardSpeech(heard), command);
  }
});

test("a shape slides to a new place, and keeps up with the hand afterwards", () => {
  const from = shape(boardWith(["Orders"]), "Orders");
  const moved = { ...from, transform: { ...from.transform, x: from.transform.x + 100 } };
  const x = (elements) => elements[from.id].transform.x - from.transform.x;
  const glide = new ShapeGlide();
  const drafted = new Set([from.id]);
  assert.equal(x(glide.place({ [from.id]: from }, drafted, 0)), 0);
  assert.equal(x(glide.place({ [from.id]: moved }, drafted, 1_000)), 0);
  const halfway = x(glide.place({ [from.id]: moved }, drafted, 1_000 + GLIDE_MS / 2));
  assert.ok(halfway > 0 && halfway < 100);
  assert.equal(glide.moving(1_000 + GLIDE_MS / 2), true);
  assert.ok(x(glide.place({ [from.id]: moved }, new Set(), 1_000 + GLIDE_MS * 0.75)) > halfway, "goes on after the command ran");
  assert.equal(x(glide.place({ [from.id]: moved }, new Set(), 1_000 + GLIDE_MS)), 100);
  assert.equal(x(glide.place({ [from.id]: from }, new Set(), 3_000)), 0, "no longer a draft: no delay");
});

test("live drawing is on only when the API says so, unless this browser overrides it", (t) => {
  const storage = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  });
  const setStorage = (value) =>
    Object.defineProperty(globalThis, "localStorage", { configurable: true, ...value });
  setStorage({ value: { getItem: (key) => storage.get(key) ?? null } });
  const on = { features: { liveDrawing: true } };
  const off = { features: { liveDrawing: false } };
  assert.deepEqual([on, off, null].map(liveDrawingEnabled), [true, false, false]);
  storage.set(LIVE_DRAWING_OVERRIDE_KEY, "off");
  assert.equal(liveDrawingEnabled(on), false);
  storage.set(LIVE_DRAWING_OVERRIDE_KEY, "on");
  assert.equal(liveDrawingEnabled(null), true);
  storage.set(LIVE_DRAWING_OVERRIDE_KEY, "maybe");
  assert.equal(liveDrawingEnabled(off), false);
  setStorage({ get() { throw new Error("storage is blocked"); } });
  assert.equal(liveDrawingEnabled(on), true);
});
