import assert from "node:assert/strict";
import { test } from "node:test";
import { applyBoardEvent } from "@airboard/core";
import { creationToolForPlacementTool } from "../src/features/board/creationToolCatalog.ts";
import { executeSceneIntent } from "../src/features/board/scene/sceneIntentExecutor.ts";
import { createSceneMutations } from "../src/features/board/scene/sceneMutations.ts";
import { activeLabels, boardWith } from "./support/spokenBoard.mjs";

/** The host the board component is: a board, a selection and an undo stack. */
function makeHost(board, { selectedIds = [], newId = () => "new-1" } = {}) {
  const host = { board, selectedIds, undo: [], events: [], created: [], deleted: [] };
  const mutations = createSceneMutations({
    board: () => host.board,
    apply: (event) => {
      host.events.push(event);
      host.board = applyBoardEvent(host.board, event);
    },
    boardSessionId: () => "board-under-test",
    creatorId: () => "someone",
    newId,
    selectedIds: () => host.selectedIds,
    select: (ids) => { host.selectedIds = ids; },
    recordUndo: (entry) => host.undo.push(entry),
    undoDepth: () => host.undo.length,
    foldUndo: (depth, entry) => { host.undo.splice(depth, Infinity, entry); },
    stampEmoji: () => "👍",
    pendingTableSize: () => ({ rows: 2, columns: 4 }),
    onCreated: (element, options) => host.created.push([element.id, options.edit]),
    onDeleted: (ids) => host.deleted.push(...ids),
  });
  return { host, mutations };
}

test("a created element takes the id it is given, goes on top and is one undo", () => {
  const { host, mutations } = makeHost(boardWith(["API", "Orders"]), { newId: () => "drafted-id" });
  const created = mutations.createAtPoint(creationToolForPlacementTool("database"), { x: 700, y: 500 }, { label: "Cache", edit: false });
  assert.equal(created.id, "drafted-id");
  assert.equal(host.board.elements["drafted-id"].zIndex, 3);
  assert.deepEqual(host.selectedIds, ["drafted-id"]);
  assert.deepEqual(host.undo, [{ type: "scene_created", elementId: "drafted-id" }]);
  assert.deepEqual(host.created, [["drafted-id", false]]);
  assert.deepEqual(host.events.map(({ type }) => type), ["element.created"]);
});

test("a table takes the size chosen in the toolbar", () => {
  const { host, mutations } = makeHost(boardWith());
  const table = mutations.createAtPoint("table", { x: 400, y: 300 });
  assert.deepEqual([host.board.elements[table.id].rows.length, host.board.elements[table.id].columns.length], [2, 4]);
});

test("an element made inside a section joins it, and leaves it when deleted", () => {
  let next = 0;
  const { host, mutations } = makeHost(boardWith(), { newId: () => `id-${(next += 1)}` });
  const section = mutations.createAtPoint("section", { x: 400, y: 300 }, { edit: false });
  const inside = mutations.createAtPoint("sticky", { x: 400, y: 300 }, { edit: false });
  assert.equal(host.board.elements[inside.id].sectionId, section.id);
  assert.deepEqual(host.board.elements[section.id].memberIds, [inside.id]);
  assert.equal(host.undo.length, 2, "joining the section is not an undo of its own");

  assert.deepEqual(mutations.deleteElements([inside.id]), [inside.id]);
  assert.deepEqual(host.board.elements[section.id].memberIds, []);
  assert.deepEqual(host.deleted, [inside.id]);
});

test("a section is made around the selected shapes, not around one that was undone", () => {
  const board = boardWith(["API", "Orders"]);
  board.elements["shape-Orders"].status = "deleted";
  for (const [selectedIds, members] of [[["shape-API", "shape-Orders"], ["shape-API"]], [["shape-Orders"], []]]) {
    const { host, mutations } = makeHost(board, { selectedIds });
    const result = executeSceneIntent({ type: "create", kind: "section" }, {
      board: () => host.board,
      boardSessionId: () => "board-under-test",
      creatorId: () => undefined,
      newId: () => "new-section",
      selectedIds: () => host.selectedIds,
      mutations,
      reference: () => null,
      viewCenter: () => ({ x: 450, y: 300 }),
      feedback: () => undefined,
    });
    assert.equal(result, "applied");
    const section = Object.values(host.board.elements).find(({ kind }) => kind === "section");
    assert.deepEqual(section.memberIds, members);
  }
});

test("deleting several elements skips the locked ones and is one undo", () => {
  const board = boardWith(["API", "Orders", "Cache"]);
  board.elements["shape-Orders"].locked = true;
  const { host, mutations } = makeHost(board, { selectedIds: ["shape-API", "shape-Cache"] });
  assert.deepEqual(
    mutations.deleteElements(["shape-API", "shape-Orders", "shape-API", "gone"]),
    ["shape-API"],
  );
  assert.deepEqual(activeLabels(host.board), ["Orders", "Cache"]);
  assert.deepEqual(host.undo, [{
    type: "scene_deleted_batch",
    elementIds: ["shape-API"],
    selectionBefore: ["shape-API", "shape-Cache"],
    selectionAfter: ["shape-Cache"],
  }]);
  assert.deepEqual(mutations.deleteElements(["shape-Orders"]), []);
  assert.equal(host.undo.length, 1);
});

test("patches of one element are joined, sent against its revision and undone together", () => {
  const { host, mutations } = makeHost(boardWith(["API", "Orders"]));
  const before = host.board.elements["shape-API"];
  mutations.patchElements([
    { elementId: "shape-API", patches: [{ op: "field.set", path: ["visible"], value: false }] },
    { elementId: "shape-Orders", patches: [] },
    { elementId: "shape-API", patches: [{ op: "field.set", path: ["locked"], value: true }] },
    { elementId: "gone", patches: [{ op: "field.set", path: ["locked"], value: true }] },
  ]);
  assert.equal(host.events.length, 1);
  assert.equal(host.events[0].baseRevision, before.revision);
  assert.equal(host.board.elements["shape-API"].locked, true);
  assert.equal(host.undo.length, 1);
  assert.deepEqual(host.undo[0].entries.map(({ elementId }) => elementId), ["shape-API"]);

  mutations.patchElements(
    [{ elementId: "shape-API", patches: [{ op: "field.set", path: ["locked"], value: false }] }],
    { recordHistory: false },
  );
  assert.equal(host.undo.length, 1);
});
