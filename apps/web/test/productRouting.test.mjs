import assert from "node:assert/strict";
import test from "node:test";

import { boardIdFromPath, isImmersiveBoardPath } from "../src/features/product/productRouting.ts";

test("live board routes exclude product navigation from the canvas viewport", () => {
  assert.equal(isImmersiveBoardPath("/app/boards/board-123"), true);
  assert.equal(isImmersiveBoardPath("/app/boards/new"), true);
  assert.equal(isImmersiveBoardPath("/app/boards"), false, "the board library keeps navigation");
  assert.equal(isImmersiveBoardPath("/app/settings/profile"), false);
});

test("an address names the board it opens, except the one that makes a new board", () => {
  assert.equal(boardIdFromPath("/app/boards/board-123"), "board-123");
  assert.equal(boardIdFromPath("/app/boards/board-123/"), "board-123");
  assert.equal(boardIdFromPath("/app/boards/new"), null);
  assert.equal(boardIdFromPath("/app/boards"), null);
  assert.equal(boardIdFromPath("/app/settings/profile"), null);
});
