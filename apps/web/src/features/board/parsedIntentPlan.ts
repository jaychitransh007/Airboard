/**
 * Works out the board changes for a command the older phrase grammar read
 * ("add a database here"), without touching the live board. The board
 * component commits the result; live drawing shows it as a draft.
 */
import {
  applyDiagramCommand,
  type BoardState,
  type DiagramCommand,
  type DiagramCommandContext,
} from "@airboard/core";
import type { ParsedIntentCanvasCommand } from "./intentCanvasParser.ts";
import { resolveIntentOperation, type IntentResolutionContext } from "./intentPipeline.ts";

/** One spoken phrase may change this much; more is a plan for the AI. */
export const MAX_PARSED_PLAN_COMMANDS = 30;

export type ParsedIntentPlan =
  | {
      status: "planned";
      commands: DiagramCommand[];
      state: BoardState;
      selectionIds: string[];
      /** What was asked is already so on the board. */
      alreadySatisfied: boolean;
    }
  | { status: "unresolved"; reason: string; stepKind: ParsedIntentCanvasCommand["command"]["kind"] }
  | { status: "too_large" };

/** Throws when a resolved command does not apply to the board. */
export function planParsedIntent(
  steps: readonly ParsedIntentCanvasCommand[],
  context: IntentResolutionContext,
  commandContext: () => DiagramCommandContext,
): ParsedIntentPlan {
  const activeIn = (state: BoardState) => (id: string) => state.elements[id]?.status === "active";
  let state = context.boardState;
  let selectionIds = context.selectionIds.filter(activeIn(state));
  const commands: DiagramCommand[] = [];
  let alreadySatisfied = false;

  for (const step of steps) {
    const resolved = resolveIntentOperation(step.command, {
      ...context,
      boardState: state,
      selectionIds,
      primarySelectionId: selectionIds.at(-1) ?? null,
    });
    if ("error" in resolved) {
      return { status: "unresolved", reason: resolved.error, stepKind: step.command.kind };
    }
    if (commands.length + resolved.commands.length > MAX_PARSED_PLAN_COMMANDS) {
      return { status: "too_large" };
    }
    for (const command of resolved.commands) {
      state = applyDiagramCommand(state, command, commandContext()).state;
    }
    commands.push(...resolved.commands);
    alreadySatisfied ||= resolved.alreadySatisfied === true;
    if (resolved.selectionAfter) {
      selectionIds = resolved.selectionAfter.filter(activeIn(state));
    }
  }
  return { status: "planned", commands, state, selectionIds, alreadySatisfied };
}
