/**
 * Changes to scene elements as board events: create, patch, delete and
 * restore, with section membership kept in step and one undo entry each.
 *
 * The board component runs these on the live board. Live drawing runs the same
 * code on a scratch copy, so a draft and the change that replaces it can't
 * drift apart.
 */
import {
  createEventEnvelope,
  invertBoardElementPatches,
  type AnnotationPoint,
  type BoardElementPatchOperation,
  type BoardEvent,
  type BoardSceneElement,
  type BoardState,
  type CodeLanguage,
  type SceneIntentPlacementDirection,
} from "@airboard/core";
import { findSceneElementAtPoint } from "@airboard/drawing-engine";
import type { CreationToolId } from "../creationToolCatalog.ts";
import { PARTICIPANT_ID } from "../engine/boardTypes.ts";
import type { UndoAction } from "../history/boardHistory.ts";
import { createSceneElementForTool, type SceneCreationOptions } from "../sceneCreation.ts";
import {
  OPEN_SPOT_KINDS,
  openSceneTransform,
  sceneElementFitsInside,
  tableCellIdAtPoint,
} from "./sceneGeometry.ts";
import { sceneElementLockedForMutation } from "./sceneTargets.ts";

export type SceneElementChange = { elementId: string; patches: BoardElementPatchOperation[] };

export type SceneMutationHost = {
  board(): BoardState;
  /** Applies one event to the board this host stands for. */
  apply(event: BoardEvent): void;
  boardSessionId(): string;
  creatorId(): string | undefined;
  newId(): string;
  selectedIds(): readonly string[];
  select(ids: string[], primary?: string | null): void;
  /** Adds an undo entry and forgets what redo held. */
  recordUndo(entry: UndoAction): void;
  undoDepth(): number;
  /** Folds the undo entries added since `depth` into one. */
  foldUndo(depth: number, entry: UndoAction): void;
  stampEmoji(): string;
  pendingTableSize(): { rows: number; columns: number };
  /** A new element is on the board: open its editor if asked, put the tool down. */
  onCreated(element: BoardSceneElement, options: { edit?: boolean }): void;
  /** Elements left the board: close an editor open on one of them. */
  onDeleted(elementIds: readonly string[]): void;
};

export type SceneCreateAtPointOptions = {
  table?: { rows: number; columns: number };
  label?: string;
  language?: CodeLanguage;
  /** Shift away from existing elements, trying this direction first. */
  avoidOverlap?: SceneIntentPlacementDirection;
  /** Open the on-canvas text editor; commands leave focus in the Airo field. */
  edit?: boolean;
  /** Attached ends for a connector placed between shapes. */
  connector?: NonNullable<SceneCreationOptions["connector"]>;
};

export type SceneMutations = {
  patchElements(
    changes: readonly SceneElementChange[],
    options?: { recordHistory?: boolean },
  ): void;
  applyLifecycle(elementId: string, type: "element.deleted" | "element.restored"): void;
  /** Deletes what is active and unlocked, as one undo step; returns those ids. */
  deleteElements(elementIds: readonly string[]): string[];
  commitElement(
    draft: BoardSceneElement,
    options?: { edit?: boolean; select?: boolean },
  ): BoardSceneElement;
  commitElements(
    drafts: readonly BoardSceneElement[],
    options?: { select?: boolean },
  ): BoardSceneElement[];
  createAtPoint(
    tool: CreationToolId,
    point: AnnotationPoint,
    options?: SceneCreateAtPointOptions,
  ): BoardSceneElement | null;
};

export function createSceneMutations(host: SceneMutationHost): SceneMutations {
  const envelope = () =>
    createEventEnvelope({
      boardSessionId: host.boardSessionId(),
      actorParticipantId: PARTICIPANT_ID,
    });

  const patchElements: SceneMutations["patchElements"] = (changes, options = {}) => {
    const combined = new Map<string, BoardElementPatchOperation[]>();
    for (const change of changes) {
      if (change.patches.length === 0) continue;
      combined.set(change.elementId, [
        ...(combined.get(change.elementId) ?? []),
        ...change.patches,
      ]);
    }
    const entries = [...combined].flatMap(([elementId, patches]) => {
      const element = host.board().elements[elementId];
      if (!element) return [];
      return [{ elementId, patches, inversePatches: invertBoardElementPatches(element, patches) }];
    });
    if (entries.length === 0) return;
    if (options.recordHistory !== false) {
      const inverseEntries = entries.flatMap(({ elementId, inversePatches }) =>
        inversePatches.length > 0 ? [{ elementId, inversePatches }] : [],
      );
      if (inverseEntries.length > 0) {
        host.recordUndo({ type: "scene_batch", entries: inverseEntries });
      }
    }
    for (const { elementId, patches } of entries) {
      const element = host.board().elements[elementId];
      if (!element) continue;
      host.apply({
        ...envelope(),
        type: "element.patched",
        elementId,
        patches,
        baseRevision: element.revision,
      });
    }
  };

  const applyLifecycle: SceneMutations["applyLifecycle"] = (elementId, type) => {
    const element = host.board().elements[elementId];
    if (!element) return;
    if (type === "element.deleted") {
      if (element.kind === "section") {
        patchElements(
          element.memberIds.flatMap((memberId) => {
            const member = host.board().elements[memberId];
            return member?.status === "active" && member.sectionId === element.id
              ? [{
                  elementId: member.id,
                  patches: [{ op: "field.unset" as const, path: ["sectionId"] }],
                }]
              : [];
          }),
          { recordHistory: false },
        );
      } else if (element.sectionId) {
        const section = host.board().elements[element.sectionId];
        if (section?.kind === "section" && section.status === "active") {
          patchElements([{
            elementId: section.id,
            patches: [{
              op: "field.set",
              path: ["memberIds"],
              value: section.memberIds.filter((id) => id !== element.id),
            }],
          }], { recordHistory: false });
        }
      }
    }
    host.apply({ ...envelope(), type, elementId });
    if (type === "element.restored") {
      if (element.kind === "section") {
        patchElements(
          element.memberIds.flatMap((memberId) => {
            const member = host.board().elements[memberId];
            return member?.status === "active" && !member.sectionId
              ? [{
                  elementId: member.id,
                  patches: [{
                    op: "field.set" as const,
                    path: ["sectionId"],
                    value: element.id,
                  }],
                }]
              : [];
          }),
          { recordHistory: false },
        );
      } else if (element.sectionId) {
        const section = host.board().elements[element.sectionId];
        if (section?.kind === "section" && section.status === "active") {
          patchElements([{
            elementId: section.id,
            patches: [{
              op: "field.set",
              path: ["memberIds"],
              value: [...new Set([...section.memberIds, element.id])],
            }],
          }], { recordHistory: false });
        }
      }
    }
  };

  const deleteElements: SceneMutations["deleteElements"] = (elementIds) => {
    const activeIds = [...new Set(elementIds)].filter((id) => {
      const element = host.board().elements[id];
      return Boolean(
        element?.status === "active" &&
        !sceneElementLockedForMutation(host.board(), element),
      );
    });
    if (activeIds.length === 0) return [];
    const selectionBefore = [...host.selectedIds()];
    const selectionAfter = selectionBefore.filter((id) => !activeIds.includes(id));
    host.recordUndo({
      type: "scene_deleted_batch",
      elementIds: activeIds,
      selectionBefore,
      selectionAfter,
    });
    for (const elementId of activeIds) {
      applyLifecycle(elementId, "element.deleted");
    }
    host.select(selectionAfter);
    host.onDeleted(activeIds);
    return activeIds;
  };

  const commitElement: SceneMutations["commitElement"] = (draft, options = {}) => {
    const zIndex = Object.values(host.board().elements).reduce(
      (maximum, element) => Math.max(maximum, element.zIndex),
      0,
    ) + 1;
    let element = {
      ...draft,
      boardId: host.boardSessionId(),
      zIndex,
    } as BoardSceneElement;
    const containingSection = element.kind === "section"
      ? undefined
      : Object.values(host.board().elements)
        .filter(
          (candidate): candidate is Extract<BoardSceneElement, { kind: "section" }> =>
            candidate.kind === "section" &&
            candidate.status === "active" &&
            candidate.visible &&
            sceneElementFitsInside(element, candidate),
        )
        .sort((a, b) => b.zIndex - a.zIndex)[0];
    if (containingSection) {
      element = { ...element, sectionId: containingSection.id } as BoardSceneElement;
    }
    host.recordUndo({ type: "scene_created", elementId: element.id });
    host.apply({ ...envelope(), type: "element.created", element });
    if (containingSection) {
      patchElements([{
        elementId: containingSection.id,
        patches: [{
          op: "field.set",
          path: ["memberIds"],
          value: [...new Set([...containingSection.memberIds, element.id])],
        }],
      }], { recordHistory: false });
    }
    if (options.select !== false) host.select([element.id], element.id);
    host.onCreated(element, options.edit === undefined ? {} : { edit: options.edit });
    return element;
  };

  const commitElements: SceneMutations["commitElements"] = (drafts, options = {}) => {
    if (drafts.length === 0) return [];
    const selectionBefore = [...host.selectedIds()];
    const historyStart = host.undoDepth();
    const created = drafts.map((draft) => commitElement(draft, { select: false }));
    const elementIds = created.map(({ id }) => id);
    const selectionAfter = options.select === false ? selectionBefore : elementIds;
    host.foldUndo(historyStart, {
      type: "scene_created_batch",
      elementIds,
      selectionBefore,
      selectionAfter,
    });
    const last = created.at(-1);
    if (last && options.select !== false) host.select(elementIds, last.id);
    return created;
  };

  const createAtPoint: SceneMutations["createAtPoint"] = (tool, point, options = {}) => {
    const { avoidOverlap, edit = true, ...creationOptions } = options;
    const attachmentTarget = tool === "stamp" || tool === "insert:face-stamp"
      ? findSceneElementAtPoint(host.board(), point)
      : null;
    const creatorId = host.creatorId();
    const drafted = createSceneElementForTool(tool, {
      id: host.newId(),
      boardId: host.boardSessionId(),
      ...(creatorId ? { creatorId } : {}),
      point,
      stampEmoji: host.stampEmoji(),
      ...(tool === "table" && !creationOptions.table ? { table: host.pendingTableSize() } : {}),
      ...creationOptions,
    });
    if (!drafted) return null;
    const element = avoidOverlap && OPEN_SPOT_KINDS.has(drafted.kind)
      ? { ...drafted, transform: openSceneTransform(host.board(), drafted.transform, avoidOverlap) }
      : drafted;
    const created = commitElement(element, {
      edit: edit && ["sticky", "shape", "text", "code_block", "mind_map_node"].includes(element.kind),
    });
    if (created.kind === "stamp" && attachmentTarget && attachmentTarget.id !== created.id) {
      const cellId = attachmentTarget.kind === "table"
        ? tableCellIdAtPoint(attachmentTarget, point)
        : null;
      patchElements([{
        elementId: created.id,
        patches: [{
          op: "attachment.changed",
          attachment: cellId
            ? { kind: "table_cell", tableId: attachmentTarget.id, cellId }
            : { kind: "element", elementId: attachmentTarget.id, anchor: "auto" },
        }],
      }], { recordHistory: false });
    }
    return created;
  };

  return {
    patchElements,
    applyLifecycle,
    deleteElements,
    commitElement,
    commitElements,
    createAtPoint,
  };
}
