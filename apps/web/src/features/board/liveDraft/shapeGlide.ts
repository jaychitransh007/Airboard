/**
 * Lets a shape slide to its new place instead of jumping when later words
 * move it ("add a cache" ... "below the API"). Display only: the board never
 * holds an in-between position.
 */
import type { AnnotationPoint, BoardSceneElement } from "@airboard/core";

export const GLIDE_MS = 180;

const mix = (from: number, to: number, amount: number) => from + (to - from) * amount;
const mixPoint = (from: AnnotationPoint, to: AnnotationPoint, amount: number): AnnotationPoint => ({
  ...to,
  x: mix(from.x, to.x, amount),
  y: mix(from.y, to.y, amount),
});
const easeOut = (progress: number) => 1 - (1 - progress) ** 3;

/** Where an element is drawn, as one comparable string. */
function placeOf(element: BoardSceneElement): string {
  const { x, y, width, height, rotation } = element.transform;
  return JSON.stringify([
    x, y, width, height, rotation,
    ...(element.kind === "connector"
      ? [element.start.point, element.end.point, element.controlPoints]
      : []),
  ]);
}

function between(from: BoardSceneElement, to: BoardSceneElement, amount: number): BoardSceneElement {
  const transform = {
    ...to.transform,
    x: mix(from.transform.x, to.transform.x, amount),
    y: mix(from.transform.y, to.transform.y, amount),
    width: mix(from.transform.width, to.transform.width, amount),
    height: mix(from.transform.height, to.transform.height, amount),
  };
  if (from.kind !== "connector" || to.kind !== "connector") return { ...to, transform };
  return {
    ...to,
    transform,
    start: { ...to.start, point: mixPoint(from.start.point, to.start.point, amount) },
    end: { ...to.end, point: mixPoint(from.end.point, to.end.point, amount) },
    controlPoints:
      from.controlPoints.length === to.controlPoints.length
        ? to.controlPoints.map((point, index) => mixPoint(from.controlPoints[index]!, point, amount))
        : to.controlPoints,
  };
}

type Followed = {
  target: BoardSceneElement;
  drawn: BoardSceneElement;
  from: BoardSceneElement;
  startedAt: number;
  /** Standing in for a draft; its own first place is a move. */
  tookOver?: true;
};

export class ShapeGlide {
  private followed = new Map<string, Followed>();

  /**
   * The elements as they should look at `now`. `followIds` are the ones whose
   * moves should glide; an element keeps being followed until it has arrived.
   */
  place(
    elements: Readonly<Record<string, BoardSceneElement>>,
    followIds: ReadonlySet<string>,
    now: number,
  ): Record<string, BoardSceneElement> {
    const placed = { ...elements };
    for (const id of new Set([...followIds, ...this.followed.keys()])) {
      const target = elements[id];
      if (!target || target.status !== "active") {
        this.followed.delete(id);
        continue;
      }
      const seen = this.followed.get(id);
      const last = seen?.target.kind === target.kind ? seen : undefined;
      const moved = last !== undefined && placeOf(last.target) !== placeOf(target);
      if (moved && !last.tookOver && !followIds.has(id)) {
        // Moved by hand after its draft was gone: keep up with the hand.
        this.followed.delete(id);
        continue;
      }
      const from = moved ? last.drawn : last?.from ?? target;
      const startedAt = moved ? now : last?.startedAt ?? -Infinity;
      const progress = Math.min(1, (now - startedAt) / GLIDE_MS);
      const drawn = progress >= 1 ? target : between(from, target, easeOut(progress));
      if (progress >= 1 && !followIds.has(id)) this.followed.delete(id);
      else this.followed.set(id, { target, drawn, from, startedAt });
      placed[id] = drawn;
    }
    return placed;
  }

  /** `id` takes over from `previousId`, starting where that one was drawn. */
  takeOver(previousId: string, id: string, now: number): void {
    const previous = this.followed.get(previousId);
    if (!previous) return;
    const { drawn } = previous;
    this.followed.set(id, { target: drawn, drawn, from: drawn, startedAt: now, tookOver: true });
  }

  moving(now: number): boolean {
    return [...this.followed.values()].some(({ startedAt }) => now - startedAt < GLIDE_MS);
  }

  reset(): void {
    this.followed.clear();
  }
}
