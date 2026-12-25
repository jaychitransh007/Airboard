import assert from "node:assert/strict";
import test from "node:test";

import {
  BOARD_SHAPE_CATALOG,
  createBoardSceneElement,
  createDefaultTableData,
  createRichTextDocument,
} from "@airboard/core";
import { findSceneElementAtPoint } from "../src/hitTest.ts";
import {
  drawSceneElement,
  drawSceneElementOverlay,
  orderSceneElementsForRender,
  renderBoard,
  sceneElementsForRender,
} from "../src/renderer.ts";
import {
  sampleSceneConnector,
  sceneConnectorPointAt,
} from "../src/sceneConnectorGeometry.ts";

const now = "2026-08-07T00:00:00.000Z";

test("all non-shape scene kinds paint deterministically on the canvas", () => {
  const image = {};
  const elements = nonShapeElements();
  const first = recordingContext();
  const second = recordingContext();

  for (const element of elements) {
    drawSceneElement(first, element, 1, { resolvedImages: { asset: image, preview: image } });
    drawSceneElement(second, element, 1, { resolvedImages: { asset: image, preview: image } });
  }

  assert.deepEqual(first.calls, second.calls);
  assert.ok(first.calls.some(([method]) => method === "quadraticCurveTo"), "drawing is smoothed");
  assert.ok(first.calls.some(([method]) => method === "bezierCurveTo"), "curved connector is cubic");
  assert.ok(first.calls.some(([method]) => method === "drawImage"), "resolved media is painted");
  assert.ok(first.calls.some(([method, text]) => method === "fillText" && text === "👍"));
  assert.ok(first.calls.some(([method, text]) => method === "fillText" && text === "const"));
  assert.ok(first.calls.some(([method, text]) => method === "fillText" && text === "Mind"));
  assert.ok(first.calls.filter(([method]) => method === "rect").length >= 10, "table and code clip are canvas-native");
});

test("every scene kind has a generalized hover and selection overlay", () => {
  const elements = [
    ...nonShapeElements(),
    scene("shape", "shape", {
      shapeKind: "triangle",
      content: createRichTextDocument("Shape"),
    }),
  ];
  for (const mode of ["hover", "selected", "multi-selected", "ghost"]) {
    for (const element of elements) {
      const context = recordingContext();
      drawSceneElementOverlay(context, element, mode);
      assert.ok(context.calls.some(([method]) => method === "stroke"), `${element.kind}/${mode}`);
      if (mode === "selected" && element.kind !== "drawing") {
        assert.ok(context.calls.some(([method]) => method === "rect"), `${element.kind} exposes handles`);
      }
    }
  }
});

test("scene ordering respects z-index, status, and visibility", () => {
  const top = scene("text", "top", { zIndex: 4 });
  const visible = scene("stamp", "visible", { zIndex: 2 });
  const hidden = scene("code_block", "hidden", { zIndex: 1, visible: false });
  const deleted = scene("mind_map_node", "deleted", { zIndex: 3, status: "deleted" });
  const state = boardState({ [top.id]: top, [visible.id]: visible, [hidden.id]: hidden, [deleted.id]: deleted });

  assert.deepEqual(orderSceneElementsForRender([top, visible]).map(({ id }) => id), ["visible", "top"]);
  assert.deepEqual(sceneElementsForRender(state).map(({ id }) => id), ["visible", "top"]);
  assert.deepEqual(sceneElementsForRender(state, true).map(({ id }) => id), ["visible", "deleted", "top"]);
  assert.equal(findSceneElementAtPoint(state, { x: 20, y: 20 })?.id, "top");
});

test("a ghost element paints translucently with a dashed outline and never joins the board", () => {
  const ghost = scene("shape", "ghost", {
    shapeKind: "square",
    content: createRichTextDocument("Preview"),
  });
  const state = boardState({});
  const context = recordingContext();
  const alphas = [];
  const dashes = [];
  const tracked = new Proxy(context, {
    get(target, property) {
      if (property === "setLineDash") {
        return (dash) => {
          dashes.push([...dash]);
          return target.setLineDash(dash);
        };
      }
      if (property === "fill" || property === "stroke") {
        return (...args) => {
          alphas.push(target.globalAlpha);
          return target[property](...args);
        };
      }
      return target[property];
    },
    set(target, property, value) {
      target[property] = value;
      return true;
    },
  });
  const canvas = {
    width: 0,
    height: 0,
    getBoundingClientRect: () => ({ width: 400, height: 300 }),
    getContext: () => tracked,
  };
  const previousWindow = globalThis.window;
  globalThis.window = { devicePixelRatio: 1 };
  try {
    renderBoard(canvas, state, { background: "transparent" });
    assert.equal(context.calls.some(([method]) => method === "fill" || method === "stroke"), false, "empty board paints nothing");

    context.calls.length = 0;
    alphas.length = 0;
    dashes.length = 0;
    renderBoard(canvas, state, { background: "transparent", ghostElement: ghost });
  } finally {
    globalThis.window = previousWindow;
  }

  assert.ok(alphas.includes(0.42), "the ghost body is drawn at 0.42 alpha");
  assert.ok(context.calls.some(([method, text]) => method === "fillText" && text === "Preview"));
  assert.ok(dashes.some((dash) => dash.length > 0), "the ghost outline is dashed");
  assert.deepEqual(state.elements, {}, "the ghost is not added to the board");
});

test("element opacity fades only the elements it names, in both themes", () => {
  const faint = scene("shape", "faint", { zIndex: 1, shapeKind: "square", content: createRichTextDocument("Faint") });
  const solid = scene("shape", "solid", { zIndex: 2, shapeKind: "square", content: createRichTextDocument("Solid") });
  const gone = scene("shape", "gone", {
    zIndex: 3,
    status: "deleted",
    shapeKind: "square",
    content: createRichTextDocument("Gone"),
  });
  const state = boardState({ faint, solid, gone });
  const labelAlphas = (paints) =>
    Object.fromEntries(paints.filter(({ method }) => method === "fillText").map(({ args, alpha }) => [args[0], alpha]));

  for (const theme of ["classic", "lightboard"]) {
    const options = { theme, showDeleted: true };
    assert.deepEqual(labelAlphas(paintBoard(state, options)), { Faint: 1, Solid: 1, Gone: 0.12 }, theme);
    assert.deepEqual(
      labelAlphas(paintBoard(state, { ...options, elementOpacity: new Map([["faint", 0.4], ["gone", 0.9]]) })),
      { Faint: 0.4, Solid: 1, Gone: 0.12 },
      `${theme}: a deleted element stays at 0.12`,
    );
    // A canvas ignores an alpha outside 0 to 1, which would draw it solid.
    assert.deepEqual(
      labelAlphas(paintBoard(state, { ...options, elementOpacity: new Map([["faint", -0.01], ["solid", 1.01]]) })),
      { Faint: 0, Solid: 1, Gone: 0.12 },
      `${theme}: out-of-range opacity is clamped`,
    );
  }
});

test("every part of every element kind is drawn at the element's opacity, in both themes", () => {
  const opacity = 0.35;
  for (const theme of ["classic", "lightboard"]) {
    for (const element of opacityElements()) {
      const state = boardState({ [element.id]: element });
      const options = { theme, resolvedImages: { asset: {}, preview: {}, face: {}, pattern: {} } };
      const full = paintBoard(state, options);
      const faint = paintBoard(state, { ...options, elementOpacity: new Map([[element.id, opacity]]) });
      const name = `${theme}/${element.id}`;

      assert.ok(full.length > 0, `${name} paints something`);
      assert.deepEqual(
        faint.map(({ method, args }) => [method, ...args]),
        full.map(({ method, args }) => [method, ...args]),
        `${name} paints the same parts`,
      );
      faint.forEach((paint, index) => {
        assert.ok(
          Math.abs(paint.alpha - full[index].alpha * opacity) < 1e-9,
          `${name} ${paint.method} #${index}: ${paint.alpha} instead of ${full[index].alpha * opacity}`,
        );
      });
    }
  }
});

test("collapsed and hidden sections suppress nested members in rendering and hit testing", () => {
  const outer = scene("section", "outer", {
    zIndex: 0,
    transform: { x: 0, y: 0, width: 400, height: 300, rotation: 0 },
    collapsed: true,
    memberIds: ["nested"],
  });
  const nested = scene("section", "nested", {
    zIndex: 1,
    sectionId: outer.id,
    transform: { x: 20, y: 20, width: 240, height: 180, rotation: 0 },
    memberIds: ["child"],
  });
  const child = scene("sticky", "child", {
    zIndex: 2,
    sectionId: nested.id,
    transform: { x: 50, y: 50, width: 100, height: 100, rotation: 0 },
  });
  const state = boardState({ outer, nested, child });

  assert.deepEqual(sceneElementsForRender(state).map(({ id }) => id), ["outer"]);
  assert.equal(findSceneElementAtPoint(state, { x: 75, y: 75 })?.id, outer.id);

  outer.visible = false;
  assert.deepEqual(sceneElementsForRender(state), []);
  assert.equal(findSceneElementAtPoint(state, { x: 75, y: 75 }), null);
});

test("straight, bent, and curved connectors share route samples, labels, and hit testing", () => {
  const straight = connector("straight", "straight", []);
  const bent = connector("bent", "bent", []);
  const curved = connector("curved", "curved", [{ x: 20, y: 80 }, { x: 80, y: 80 }]);

  assert.equal(sampleSceneConnector(straight).length, 2);
  assert.equal(sampleSceneConnector(bent).length, 4);
  assert.equal(sampleSceneConnector(curved).length, 29);
  assert.deepEqual(sceneConnectorPointAt(straight, 0.5), { x: 50, y: 0 });
  const curvedMiddle = sceneConnectorPointAt(curved, 0.5);
  assert.ok(Math.abs(curvedMiddle.x - 50) < 0.001);
  assert.ok(curvedMiddle.y > 50);

  const state = boardState({ curved });
  assert.equal(findSceneElementAtPoint(state, curvedMiddle)?.id, curved.id);
  assert.equal(findSceneElementAtPoint(state, { x: 50, y: -30 }), null);
});

test("all five connector endpoint decorations have deterministic canvas geometry", () => {
  const commandStreams = new Map();
  for (const decoration of ["none", "solid_arrow", "line_arrow", "triangle", "diamond"]) {
    const element = connector(`endpoint-${decoration}`, "straight", []);
    element.start.decoration = "none";
    element.end.decoration = decoration;
    element.label = createRichTextDocument("");
    const context = recordingContext();
    drawSceneElement(context, element);
    commandStreams.set(decoration, context.calls.map(([method]) => method).join(","));
  }

  assert.notEqual(commandStreams.get("none"), commandStreams.get("line_arrow"));
  assert.notEqual(commandStreams.get("line_arrow"), commandStreams.get("solid_arrow"));
  assert.notEqual(commandStreams.get("triangle"), commandStreams.get("diamond"));
  assert.ok(commandStreams.get("solid_arrow").includes("fill"));
  assert.ok(commandStreams.get("diamond").includes("fill"));
});

test("drawing and stamp hit testing follows painted paths instead of transparent bounds", () => {
  const drawing = scene("drawing", "drawing", {
    zIndex: 2,
    transform: { x: 0, y: 0, width: 100, height: 100, rotation: 0 },
    points: [{ x: 0, y: 0, t: 0 }, { x: 100, y: 100, t: 1 }],
    style: { color: "#111827", thickness: 4, opacity: 1, straight: true },
  });
  const stamp = scene("stamp", "stamp", {
    zIndex: 1,
    transform: { x: 120, y: 0, width: 80, height: 80, rotation: 0 },
  });
  const state = boardState({ drawing, stamp });

  assert.equal(findSceneElementAtPoint(state, { x: 50, y: 50 })?.id, drawing.id);
  assert.equal(findSceneElementAtPoint(state, { x: 5, y: 90 }), null);
  assert.equal(findSceneElementAtPoint(state, { x: 160, y: 40 })?.id, stamp.id);
  assert.equal(findSceneElementAtPoint(state, { x: 122, y: 2 }), null);
});

function nonShapeElements() {
  const drawing = scene("drawing", "drawing", {
    points: [{ x: 10, y: 10, t: 0 }, { x: 30, y: 40, t: 1 }, { x: 70, y: 30, t: 2 }],
    style: { color: "#ef4444", thickness: 5, opacity: 0.8, straight: false },
  });
  const sticky = scene("sticky", "sticky", {
    content: rich("Sticky"),
    creatorId: "mj",
  });
  const connectorElement = connector("connector", "curved", [{ x: 30, y: 80 }, { x: 80, y: 80 }]);
  const text = scene("text", "text", { content: rich("Standalone text") });
  const section = scene("section", "section", { title: rich("Section") });
  const table = scene("table", "table", {});
  const stamp = scene("stamp", "stamp", { emoji: "👍" });
  const media = scene("media", "media", {
    asset: { id: "asset", boardId: "board", url: "/asset", mimeType: "image/png", sizeBytes: 10 },
    altText: "Diagram",
  });
  const link = scene("link_preview", "link", {
    url: "https://example.com",
    title: "Example",
    description: "A preview",
    imageUrl: "preview",
  });
  const code = scene("code_block", "code", { code: "const answer = 42;\nreturn answer;" });
  const mind = scene("mind_map_node", "mind", { content: rich("Mind map") });
  return [drawing, sticky, connectorElement, text, section, table, stamp, media, link, code, mind];
}

/** One element per way of drawing: every shape, and each branch of the other kinds. */
function opacityElements() {
  const kinds = [...new Set(BOARD_SHAPE_CATALOG.map(({ kind }) => kind))];
  const shapes = kinds.flatMap((shapeKind) => [
    scene("shape", `shape-${shapeKind}`, { shapeKind, content: createRichTextDocument("Label") }),
    scene("shape", `bare-${shapeKind}`, { shapeKind }),
  ]);
  const connectors = ["none", "solid_arrow", "line_arrow", "triangle", "diamond"].flatMap((decoration) =>
    ["matching", "none"].map((labelBackground) => {
      const element = connector(`connector-${decoration}-${labelBackground}`, "bent", []);
      element.start.decoration = decoration;
      element.end.decoration = decoration;
      element.style = { ...element.style, labelBackground, opacity: 0.8 };
      return element;
    }));
  const asset = (id) => ({ id, boardId: "board", url: `/${id}`, mimeType: "image/png", sizeBytes: 10 });
  const drawing = (id, drawingKind, style = {}) => scene("drawing", id, {
    drawingKind,
    points: [{ x: 10, y: 10, t: 0 }, { x: 30, y: 40, t: 1 }, { x: 70, y: 30, t: 2 }],
    style: { color: "#ef4444", thickness: 5, opacity: 0.8, straight: false, ...style },
  });
  const media = (id, overrides) => scene("media", id, { altText: "Diagram", asset: asset("missing"), ...overrides });
  const link = (id, overrides) => scene("link_preview", id, {
    url: "https://example.com",
    title: "Example",
    description: "A preview",
    ...overrides,
  });
  const marked = {
    type: "doc",
    blocks: [{
      type: "unordered_list_item",
      runs: [
        { text: "code", marks: { inlineCode: true } },
        { text: " struck", marks: { strikethrough: true } },
        { text: " link", marks: { link: "https://example.com" } },
      ],
    }],
  };
  return [
    ...nonShapeElements(),
    ...shapes,
    ...connectors,
    scene("shape", "turned-database", {
      shapeKind: "database",
      content: createRichTextDocument("Turned"),
      transform: { x: 10, y: 10, width: 180, height: 100, rotation: 20 },
    }),
    drawing("washi", "washi"),
    drawing("washi-pattern", "washi", { patternAsset: asset("pattern") }),
    drawing("highlighter", "highlighter"),
    scene("sticky", "signed-sticky", { content: marked, creatorId: "mj", authorVisible: true }),
    scene("text", "marked-text", { content: marked }),
    scene("section", "collapsed-section", { title: rich("Section"), collapsed: true, lockMode: "background" }),
    scene("table", "filled-table", { ...filledTable("filled-table") }),
    scene("stamp", "face-stamp", { faceAsset: asset("face") }),
    media("media-image-missing", { mediaKind: "image" }),
    media("media-video-missing", { mediaKind: "video" }),
    media("media-video-playing", { mediaKind: "video", asset: asset("asset"), playing: true }),
    media("media-gif", { mediaKind: "gif", asset: asset("asset") }),
    link("link-url", { display: "url" }),
    link("link-no-image", { layout: "vertical" }),
    link("link-embed", { display: "embed", imageUrl: "preview" }),
    scene("code_block", "code-dark", { theme: "dark", code: "const answer = 42; // why\nreturn `text`;" }),
    scene("code_block", "code-light", { theme: "light", code: "const answer = 42; // why\nreturn `text`;" }),
  ];
}

function filledTable(id) {
  const data = createDefaultTableData(id, 2, 2);
  for (const cell of Object.values(data.cells)) cell.content = rich("Cell text");
  return data;
}

/**
 * Renders the board and returns each paint with the alpha it was drawn at.
 * Unlike the plain recording context, save and restore really keep state, so
 * an alpha set halfway through an element shows up where a canvas would show it.
 */
function paintBoard(state, options) {
  const main = paintTrackingContext();
  const layer = paintTrackingContext();
  const canvas = {
    width: 0,
    height: 0,
    getBoundingClientRect: () => ({ width: 400, height: 300 }),
    getContext: () => main.context,
  };
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = { devicePixelRatio: 1 };
  globalThis.document = {
    createElement: () => ({ width: 0, height: 0, getContext: () => layer.context }),
  };
  try {
    renderBoard(canvas, state, { background: "transparent", ...options });
  } finally {
    globalThis.window = previousWindow;
    globalThis.document = previousDocument;
  }
  // The lightboard draws its content on the layer, then lays that on the canvas.
  return options.theme === "lightboard" ? layer.paints : main.paints;
}

function paintTrackingContext() {
  const context = recordingContext();
  const paints = [];
  const saved = [];
  const stateKeys = ["globalAlpha", "lineWidth", "fillStyle", "strokeStyle", "font", "textAlign", "textBaseline", "lineJoin", "lineCap"];
  const painting = new Set(["fill", "stroke", "fillText", "fillRect", "drawImage"]);
  return {
    paints,
    context: new Proxy(context, {
      get(target, property) {
        if (property === "save") return () => saved.push(stateKeys.map((key) => target[key]));
        if (property === "restore") {
          return () => (saved.pop() ?? []).forEach((value, index) => { target[stateKeys[index]] = value; });
        }
        if (property === "createPattern") return () => "pattern";
        if (painting.has(property)) {
          return (...args) => paints.push({ method: property, args: args.map(normalizeCallArgument), alpha: target.globalAlpha });
        }
        return target[property];
      },
      set(target, property, value) {
        // A canvas ignores an alpha outside 0 to 1.
        if (property === "globalAlpha" && !(value >= 0 && value <= 1)) return true;
        target[property] = value;
        return true;
      },
    }),
  };
}

function connector(id, pathKind, controlPoints) {
  return scene("connector", id, {
    pathKind,
    transform: { x: 0, y: 0, width: 100, height: 80, rotation: 0 },
    start: { point: { x: 0, y: 0 }, decoration: "diamond" },
    end: { point: { x: 100, y: 0 }, decoration: "triangle" },
    controlPoints,
    label: rich("Connector"),
    labelPosition: 0.5,
    style: { color: "#4f46e5", opacity: 1, thickness: "thick", strokeStyle: "dashed", labelBackground: "matching" },
  });
}

function scene(kind, id, overrides) {
  return createBoardSceneElement({
    id,
    boardId: "board",
    kind,
    createdAt: now,
    updatedAt: now,
    transform: { x: 10, y: 10, width: 180, height: 100, rotation: 0 },
    ...overrides,
  });
}

function rich(text) {
  return {
    type: "doc",
    blocks: [
      {
        type: "paragraph",
        runs: [
          { text: text.split(" ")[0] ?? "", marks: { bold: true } },
          { text: text.includes(" ") ? ` ${text.split(" ").slice(1).join(" ")}` : "" },
        ],
      },
    ],
  };
}

function boardState(elements) {
  return {
    boardId: "board",
    sceneVersion: 3,
    elements,
    activeStrokes: {},
    eraseActions: {},
    participants: {},
    cursors: {},
    lastSequence: 0,
  };
}

function recordingContext() {
  const state = {
    calls: [],
    globalAlpha: 1,
    lineWidth: 1,
    fillStyle: "#000",
    strokeStyle: "#000",
    font: "13px sans-serif",
    textAlign: "left",
    textBaseline: "alphabetic",
    lineJoin: "miter",
    lineCap: "butt",
  };
  const methods = new Set([
    "save", "restore", "translate", "rotate", "setLineDash", "beginPath", "moveTo", "lineTo",
    "quadraticCurveTo", "bezierCurveTo", "closePath", "rect", "ellipse", "arc", "fill", "stroke",
    "fillText", "fillRect", "clip", "drawImage", "clearRect", "setTransform", "transform",
  ]);
  return new Proxy(state, {
    get(target, property) {
      if (property === "measureText") return (text) => ({ width: String(text).length * 7 });
      if (property === "createPattern") return () => null;
      if (methods.has(property)) return (...args) => target.calls.push([property, ...args.map(normalizeCallArgument)]);
      return target[property];
    },
    set(target, property, value) {
      target[property] = value;
      return true;
    },
  });
}

function normalizeCallArgument(value) {
  return typeof value === "object" && value !== null ? "[object]" : value;
}
