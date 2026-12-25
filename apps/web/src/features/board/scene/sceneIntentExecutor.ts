/**
 * Runs one command the fast scene rules understood ("add a database below the
 * API") against a board. Moved out of AirboardPrototype.tsx so that live
 * drawing can run the same code on a scratch copy while the person is still
 * speaking. Everything it reads or changes goes through its host.
 */
import {
  createBoardSceneElement,
  createRichTextDocument,
  type AnnotationPoint,
  type BoardElementPatchOperation,
  type BoardSceneElement,
  type BoardSceneIntent,
  type SceneIntentTarget,
} from "@airboard/core";
import { ALL_SHAPES, type CreationToolId } from "../creationToolCatalog.ts";
import type { SceneIntentExecutionResult, VoiceReference } from "../engine/boardTypes.ts";
import { resolveExistingBoardFanIn } from "../existingBoardFanIn.ts";
import { createSceneElementForTool } from "../sceneCreation.ts";
import {
  boundsBetween,
  connectorAnchorPoint,
  elementCenter,
  layoutSceneElements,
  openSceneTransform,
  sceneElementUnionBounds,
  sceneIntentPlacementPoint,
} from "./sceneGeometry.ts";
import {
  buildUniformSceneMoveChanges,
  sceneElementColorPatches,
  sceneElementMovePatches,
  sceneElementRenamePatches,
} from "./sceneIntentPatches.ts";
import type { SceneMutationHost, SceneMutations } from "./sceneMutations.ts";
import {
  buildSceneFanInContext,
  resolveContextualSceneTarget,
  resolveSceneIntentTargetIds,
  sceneElementLockedForMutation,
  uniqueGeneratedSceneLabel,
} from "./sceneTargets.ts";

export type SceneIntentHost = Pick<
  SceneMutationHost,
  "board" | "boardSessionId" | "creatorId" | "newId" | "selectedIds" | "select"
> & {
  mutations: SceneMutations;
  /** What the hand pointed at for this command. */
  reference(): VoiceReference | null;
  /** Board point in the middle of what the person can see. */
  viewCenter(): AnnotationPoint;
  /** Tells the person why nothing happened, or what they should do next. */
  feedback(text: string): void;
  /** False when there is no history to step through yet. */
  stepHistory(direction: "undo" | "redo", count: number): boolean;
  /** Undoes the last change when redo could put it back exactly, else null. */
  takeBackLast(): { putBack(): void } | null;
  frame(bounds: { x: number; y: number; width: number; height: number }): void;
  requestMedia(point: AnnotationPoint): void;
  insertLink(point: AnnotationPoint): void;
};

export function executeSceneIntent(
  intent: BoardSceneIntent,
  host: SceneIntentHost,
): SceneIntentExecutionResult {
  if (intent.type === "invalid") {
    host.feedback(
      intent.reason === "TABLE_CELL_LIMIT_EXCEEDED"
        ? "Tables can contain at most 500 cells."
        : "Use positive row and column counts.",
    );
    return "rejected";
  }
  const { mutations } = host;
  const creatorId = host.creatorId();
  const center = host.viewCenter();
  const reference = host.reference();
  const targetIds = (target: SceneIntentTarget) =>
    resolveSceneIntentTargetIds(host.board(), target, host.selectedIds(), reference);
  // "here": where the hand pointed while speaking; typed commands and
  // speech with no recent pointing land in the middle of the view.
  const pointerPoint = reference?.point ?? center;

  if (intent.type === "undo" || intent.type === "redo") {
    return host.stepHistory(intent.type, intent.count) ? "applied" : "unrecognized";
  }
  if (intent.type === "correct") {
    // "No, I meant …": take back the last change, then do what was meant.
    // Only a change redo can put back is taken back here, so a correction
    // that turns out not to apply leaves the board exactly as it was and
    // the later stages (the legacy correction grammar, the planner) read
    // the sentence against that board. Anything else goes to them as is.
    const definition = intent.shapeKind
      ? ALL_SHAPES.find(({ kind }) => kind === intent.shapeKind)
      : undefined;
    if (!intent.intent && !definition) return "rejected";
    const replaced = resolveContextualSceneTarget(host.board(), "it", [], null)[0];
    const replacedElement = replaced ? host.board().elements[replaced] : undefined;
    const takenBack = host.takeBackLast();
    if (!takenBack) return "rejected";
    let corrected: SceneIntentExecutionResult;
    if (intent.intent) {
      corrected = executeSceneIntent(intent.intent, host);
    } else {
      const created = mutations.createAtPoint(
        `shape:${definition!.id}`,
        replacedElement ? elementCenter(replacedElement) : center,
        { avoidOverlap: "right", edit: false, label: uniqueGeneratedSceneLabel(host.board(), definition!.label) },
      );
      corrected = created ? "applied" : "rejected";
    }
    if (corrected === "rejected" || corrected === "unrecognized") {
      // Put the undone change back before anything else reads the sentence.
      takenBack.putBack();
      return "rejected";
    }
    return corrected;
  }
  if (intent.type === "zoom_to_fit") {
    const placed = Object.values(host.board().elements).filter(
      (element) => element.status === "active" && element.visible && element.kind !== "connector",
    );
    if (placed.length === 0) {
      host.feedback("The board is empty, so there's nothing to fit.");
      return "applied";
    }
    host.frame(sceneElementUnionBounds(placed, 0));
    return "applied";
  }
  if (intent.type === "focus") {
    const ids = targetIds(intent.target);
    const elements = ids.flatMap((id) => host.board().elements[id] ? [host.board().elements[id]!] : []);
    if (elements.length === 0) return "rejected";
    host.frame(sceneElementUnionBounds(elements, 120));
    return "applied";
  }

  if (intent.type === "create_connected") {
    const targetMatches = targetIds(intent.to);
    if (targetMatches.length !== 1) {
      host.feedback(
        targetMatches.length === 0
          ? "I couldn't find the element to connect to."
          : "More than one element matches that name; select one and try again.",
      );
      return "rejected";
    }
    const targetId = targetMatches[0];
    const target = targetId ? host.board().elements[targetId] : null;
    const definition = ALL_SHAPES.find(({ kind }) => kind === intent.shapeKind);
    if (!target || !definition) return "unrecognized";
    const targetCenter = elementCenter(target);
    const createPoint = {
      x: targetCenter.x + target.transform.width / 2 + 180,
      y: targetCenter.y,
    };
    const label = intent.label && intent.generatedLabel
      ? uniqueGeneratedSceneLabel(host.board(), intent.label)
      : intent.label;
    const drafted = createSceneElementForTool(`shape:${definition.id}`, {
      id: host.newId(),
      boardId: host.boardSessionId(),
      ...(creatorId ? { creatorId } : {}),
      point: createPoint,
      ...(label ? { label } : {}),
    });
    if (!drafted) return "unrecognized";
    const created = {
      ...drafted,
      transform: openSceneTransform(host.board(), drafted.transform, "right"),
    };
    const createdCenter = elementCenter(created);
    const start = connectorAnchorPoint(created, "auto", targetCenter);
    const end = connectorAnchorPoint(target, "auto", createdCenter);
    const connector = createBoardSceneElement({
      id: host.newId(),
      boardId: host.boardSessionId(),
      kind: "connector",
      pathKind: intent.pathKind,
      transform: boundsBetween(start, end),
      start: {
        point: start,
        binding: { elementId: created.id, anchor: "auto" },
        decoration: "none",
      },
      end: {
        point: end,
        binding: { elementId: target.id, anchor: "auto" },
        decoration: "solid_arrow",
      },
      ...(creatorId ? { creatorId } : {}),
    });
    mutations.commitElements([created, connector]);
    return "applied";
  }

  if (intent.type === "create") {
    const placement = intent.placement;
    const relative = placement && "direction" in placement ? placement : null;
    const placementAnchorIds = !relative
      ? []
      : relative.target === "selection"
        ? [...host.selectedIds()].reverse()
        : targetIds(
          relative.target === "contextual"
            ? { kind: "contextual", pronoun: relative.pronoun }
            : { kind: "visible_label", label: relative.label },
        );
    const placementAnchor = placementAnchorIds
      .map((id) => host.board().elements[id])
      .find((element): element is BoardSceneElement => Boolean(element?.status === "active"));
    if (relative && !placementAnchor) {
      // Possibly a shape Airo drew: the planner sees those.
      host.feedback(
        relative.target === "visible_label"
          ? `I couldn't find “${relative.label}” on the board, so nothing was added.`
          : "Point at, or select, the shape to place it next to.",
      );
      return "rejected";
    }
    const placementCenter = placementAnchor && relative
      ? sceneIntentPlacementPoint(placementAnchor, relative.direction)
      : placement?.target === "pointer"
        ? pointerPoint
        : center;
    if (intent.kind === "media") {
      host.feedback("Choose an image, GIF, or video to add.");
      host.requestMedia(placementCenter);
      return "deferred";
    }
    if (intent.kind === "link_preview") {
      host.insertLink(placementCenter);
      return "deferred";
    }
    if (intent.kind === "section" && host.selectedIds().length > 0) {
      const members = host.selectedIds().flatMap((id) => {
        const member = host.board().elements[id];
        // An undone shape can still be in the selection.
        return member?.status === "active" ? [member] : [];
      });
      if (members.some((member) => sceneElementLockedForMutation(host.board(), member))) {
        host.feedback("Unlock the selected elements before placing them in a section.");
        return "rejected";
      }
      if (members.length > 0) {
        const sectionBounds = sceneElementUnionBounds(members, 48);
        const section = mutations.commitElement(createBoardSceneElement({
          id: host.newId(),
          boardId: host.boardSessionId(),
          kind: "section",
          transform: { ...sectionBounds, rotation: 0 },
          memberIds: members.map(({ id }) => id),
          title: createRichTextDocument(intent.label ?? "Section"),
          ...(creatorId ? { creatorId } : {}),
        }));
        mutations.patchElements(members.map((member) => ({
          elementId: member.id,
          patches: [{ op: "field.set" as const, path: ["sectionId"], value: section.id }],
        })), { recordHistory: false });
        return "applied";
      }
    }
    let tool: CreationToolId | null = null;
    if (intent.kind === "shape" && intent.shapeKind) {
      const definition = ALL_SHAPES.find(({ kind }) => kind === intent.shapeKind);
      tool = definition ? `shape:${definition.id}` : null;
    } else {
      tool = ({
        sticky: "sticky",
        text: "text",
        section: "section",
        table: "table",
        stamp: "stamp",
        code_block: "insert:code-block",
        mind_map_node: "insert:mind-map",
      } as Partial<Record<BoardSceneElement["kind"], CreationToolId>>)[intent.kind] ?? null;
      if (intent.kind === "stamp" && intent.stampKind === "face") {
        tool = "insert:face-stamp";
      }
    }
    if (!tool) return "unrecognized";
    const label = intent.label && intent.generatedLabel
      ? uniqueGeneratedSceneLabel(host.board(), intent.label)
      : intent.label;
    const created = mutations.createAtPoint(tool, placementCenter, {
      avoidOverlap: relative?.direction ?? "right",
      edit: false,
      ...(label ? { label } : {}),
      ...(intent.table ? { table: intent.table } : {}),
      ...(intent.language ? { language: intent.language } : {}),
    });
    return created ? "applied" : "unrecognized";
  }

  if (intent.type === "connect") {
    const fromIds = targetIds(intent.from);
    let toIds = targetIds(intent.to);
    if (intent.from.kind === "contextual" && intent.to.kind === "contextual") {
      // "connect this to that": two things pointed at, else two selected.
      const pointed = (reference?.pointedIds ?? []).filter((id) => host.board().elements[id]?.status === "active");
      const pair = pointed.length >= 2 ? pointed : host.selectedIds();
      toIds = pair.filter((id) => id !== fromIds[0]).slice(-1);
    }
    if (
      (intent.from.kind === "visible_label" && fromIds.length !== 1) ||
      (intent.to.kind === "visible_label" && toIds.length !== 1)
    ) {
      host.feedback("Use unique visible names, or select the two elements to connect.");
      return "rejected";
    }
    const fromId = fromIds[0];
    const sameSelection =
      intent.from.kind !== "visible_label" && intent.to.kind !== "visible_label";
    const toId = sameSelection
      ? toIds.find((id) => id !== fromId)
      : toIds.find((id) => id !== fromId) ?? toIds.at(-1);
    const from = fromId ? host.board().elements[fromId] : null;
    const to = toId ? host.board().elements[toId] : null;
    if (!from || !to || from.id === to.id) {
      host.feedback("Point at, name, or select two different shapes to connect.");
      return "rejected";
    }
    const fromCenter = elementCenter(from);
    const toCenter = elementCenter(to);
    const start = connectorAnchorPoint(from, "auto", toCenter);
    const end = connectorAnchorPoint(to, "auto", fromCenter);
    mutations.commitElements([createBoardSceneElement({
      id: host.newId(),
      boardId: host.boardSessionId(),
      kind: "connector",
      pathKind: intent.pathKind,
      transform: boundsBetween(start, end),
      start: { point: start, binding: { elementId: from.id, anchor: "auto" }, decoration: "none" },
      end: { point: end, binding: { elementId: to.id, anchor: "auto" }, decoration: "solid_arrow" },
      label: createRichTextDocument(intent.label ?? ""),
      ...(creatorId ? { creatorId } : {}),
    })]);
    return "applied";
  }

  if (intent.type === "select_all") {
    const ids = Object.values(host.board().elements)
      .filter((element) => element.status === "active" && element.visible)
      .sort((left, right) => left.zIndex - right.zIndex)
      .map(({ id }) => id);
    host.select(ids);
    return "applied";
  }

  const ids = targetIds(intent.target);
  if (ids.length === 0) {
    host.feedback("I couldn't find a visible element matching that request.");
    return "rejected";
  }
  if (intent.target.kind === "visible_label" && ids.length > 1) {
    // A name shared by several shapes: let the planner pick its best guess.
    host.feedback("More than one visible element matches that name.");
    return "rejected";
  }
  if (intent.type === "move_to") {
    const elements = ids.flatMap((id) => {
      const element = host.board().elements[id];
      return element && !sceneElementLockedForMutation(host.board(), element) ? [element] : [];
    });
    const destination = intent.destination;
    let to: { x: number; y: number } | null = null;
    if (destination.target === "pointer") {
      to = reference?.point ?? null;
    } else {
      const anchorId = targetIds(
        destination.target === "selection"
          ? { kind: "selection" }
          : destination.target === "contextual"
            ? { kind: "contextual", pronoun: destination.pronoun }
            : { kind: "visible_label", label: destination.label },
      ).find((id) => !ids.includes(id));
      const anchor = anchorId ? host.board().elements[anchorId] : undefined;
      to = anchor ? sceneIntentPlacementPoint(anchor, destination.direction) : null;
    }
    const moving = elements[0];
    if (!moving || !to) {
      host.feedback("I couldn't tell where to move it. Point at the spot, or name a shape.");
      return "rejected";
    }
    const from = elementCenter(moving);
    mutations.patchElements(buildUniformSceneMoveChanges(host.board(), elements, to.x - from.x, to.y - from.y));
    return "applied";
  }
  if (intent.type === "change_shape") {
    const changes = ids.flatMap((id) => {
      const element = host.board().elements[id];
      return element?.kind === "shape" && !sceneElementLockedForMutation(host.board(), element)
        ? [{ elementId: id, patches: [{ op: "field.set" as const, path: ["shapeKind"] as ["shapeKind"], value: intent.shapeKind }] }]
        : [];
    });
    if (changes.length === 0) {
      host.feedback("Only shapes can change type.");
      return "rejected";
    }
    mutations.patchElements(changes);
    return "applied";
  }
  if (intent.type === "reorder") {
    const all = Object.values(host.board().elements).filter((element) => element.status === "active");
    const edge = intent.position === "front"
      ? Math.max(...all.map(({ zIndex }) => zIndex)) + 1
      : Math.min(...all.map(({ zIndex }) => zIndex)) - ids.length;
    mutations.patchElements(ids.map((id, index) => ({
      elementId: id,
      patches: [{ op: "field.set" as const, path: ["zIndex"], value: edge + index }],
    })));
    return "applied";
  }
  if (intent.type === "delete") {
    const deleted = mutations.deleteElements(ids);
    if (deleted.length === 0) {
      host.feedback("Unlock the requested element before deleting it.");
      return "rejected";
    }
    return "applied";
  }
  if (intent.type === "rename") {
    const changes = ids.flatMap((id) => {
      const element = host.board().elements[id];
      return element && !sceneElementLockedForMutation(host.board(), element)
        ? [{ elementId: id, patches: sceneElementRenamePatches(element, intent.label) }]
        : [];
    });
    if (changes.length === 0) {
      host.feedback("Unlock the requested element before renaming it.");
      return "rejected";
    }
    mutations.patchElements(changes);
    return "applied";
  }
  if (intent.type === "move") {
    const elements = ids.flatMap((id) => {
      const element = host.board().elements[id];
      return element && !sceneElementLockedForMutation(host.board(), element) ? [element] : [];
    });
    if (elements.length === 0) {
      host.feedback("Unlock the requested element before moving it.");
      return "rejected";
    }
    mutations.patchElements(buildUniformSceneMoveChanges(
      host.board(),
      elements,
      intent.dx,
      intent.dy,
    ));
    return "applied";
  }
  if (intent.type === "resize") {
    const changes: { elementId: string; patches: BoardElementPatchOperation[] }[] = ids.flatMap((id) => {
      const element = host.board().elements[id];
      if (!element || sceneElementLockedForMutation(host.board(), element)) return [];
      const width = Math.max(1, element.transform.width * intent.scaleX);
      const height = Math.max(1, element.transform.height * intent.scaleY);
      return [{
        elementId: id,
        patches: [
          { op: "field.set" as const, path: ["transform", "x"], value: element.transform.x - (width - element.transform.width) / 2 },
          { op: "field.set" as const, path: ["transform", "y"], value: element.transform.y - (height - element.transform.height) / 2 },
          { op: "field.set" as const, path: ["transform", "width"], value: width },
          { op: "field.set" as const, path: ["transform", "height"], value: height },
        ],
      }];
    });
    if (changes.length === 0) {
      host.feedback("Unlock the requested element before resizing it.");
      return "rejected";
    }
    mutations.patchElements(changes);
    return "applied";
  }
  if (intent.type === "style") {
    const changes = ids.flatMap((id) => {
      const element = host.board().elements[id];
      return element && !sceneElementLockedForMutation(host.board(), element)
        ? [{ elementId: id, patches: sceneElementColorPatches(element, intent.color) }]
        : [];
    });
    if (changes.length === 0) {
      host.feedback("Unlock the requested element before styling it.");
      return "rejected";
    }
    mutations.patchElements(changes);
    return "applied";
  }
  if (intent.type === "group") {
    const members = ids.flatMap((id) => host.board().elements[id] ? [host.board().elements[id]!] : []);
    if (
      members.length === 0 ||
      members.some((member) => sceneElementLockedForMutation(host.board(), member))
    ) {
      host.feedback("Unlock the selected elements before grouping them.");
      return "rejected";
    }
    const bounds = sceneElementUnionBounds(members, 48);
    const section = mutations.commitElement(createBoardSceneElement({
      id: host.newId(),
      boardId: host.boardSessionId(),
      kind: "section",
      transform: { ...bounds, rotation: 0 },
      memberIds: ids,
      title: createRichTextDocument(intent.label ?? "Section"),
      ...(creatorId ? { creatorId } : {}),
    }));
    mutations.patchElements(ids.map((memberId) => ({
      elementId: memberId,
      patches: [{ op: "field.set" as const, path: ["sectionId"], value: section.id }],
    })), { recordHistory: false });
    return "applied";
  }
  if (intent.type === "layout") {
    const elements = ids.flatMap((id) => {
      const element = host.board().elements[id];
      return element && !sceneElementLockedForMutation(host.board(), element)
        ? [element]
        : [];
    });
    if (elements.length === 0) {
      host.feedback("Unlock the selected elements before laying them out.");
      return "rejected";
    }
    const placements = layoutSceneElements(elements, intent.direction);
    mutations.patchElements([...placements].flatMap(([id, point]) => {
      const element = host.board().elements[id];
      return element ? [{
        elementId: id,
        patches: sceneElementMovePatches(
          element,
          point.x - element.transform.x,
          point.y - element.transform.y,
        ),
      }] : [];
    }));
    return "applied";
  }
  return "unrecognized";
}

export type SceneFanInResolution =
  | { status: "unrecognized" }
  | { status: "already_satisfied" }
  | { status: "resolved"; connectors: BoardSceneElement[] };

/** "Connect everything to the API": the connectors it asks for, if any. */
export function resolveSceneFanIn(instruction: string, host: SceneIntentHost): SceneFanInResolution {
  const resolution = resolveExistingBoardFanIn(
    instruction,
    buildSceneFanInContext(host.board(), host.selectedIds()),
  );
  if (resolution.status !== "resolved") return { status: resolution.status };
  const creatorId = host.creatorId();
  const connectors = resolution.plan.actions.flatMap((action) => {
    if (action.type !== "connect") return [];
    const endId = (end: typeof action.from) => end.kind === "visible_label"
      ? resolveSceneIntentTargetIds(
          host.board(),
          { kind: "visible_label", label: end.label },
          host.selectedIds(),
        )[0]
      : undefined;
    const fromId = endId(action.from);
    const toId = endId(action.to);
    const from = fromId ? host.board().elements[fromId] : null;
    const to = toId ? host.board().elements[toId] : null;
    if (!from || !to || from.id === to.id) return [];
    const start = connectorAnchorPoint(from, "auto", elementCenter(to));
    const end = connectorAnchorPoint(to, "auto", elementCenter(from));
    return [createBoardSceneElement({
      id: host.newId(),
      boardId: host.boardSessionId(),
      kind: "connector",
      pathKind: "bent",
      transform: boundsBetween(start, end),
      start: { point: start, binding: { elementId: from.id, anchor: "auto" }, decoration: "none" },
      end: { point: end, binding: { elementId: to.id, anchor: "auto" }, decoration: "solid_arrow" },
      label: createRichTextDocument(action.label ?? ""),
      ...(creatorId ? { creatorId } : {}),
    })];
  });
  if (connectors.length !== resolution.plan.actions.length || connectors.length === 0) {
    return { status: "unrecognized" };
  }
  return { status: "resolved", connectors };
}
