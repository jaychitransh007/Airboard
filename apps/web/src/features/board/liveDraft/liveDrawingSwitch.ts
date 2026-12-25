/** Set to "on" or "off" to override the API's switch in this browser. */
export const LIVE_DRAWING_OVERRIDE_KEY = "airboard.live-drawing.v1";

/**
 * Live drawing is on when the API says so (AIRBOARD_LIVE_DRAWING). Off means
 * voice works exactly as it did before: nothing is drawn, mended or joined
 * until the command runs.
 */
export function liveDrawingEnabled(
  config: { features: { liveDrawing: boolean } } | null | undefined,
): boolean {
  let override: string | null = null;
  try {
    override = globalThis.localStorage?.getItem(LIVE_DRAWING_OVERRIDE_KEY) ?? null;
  } catch {
    // Storage can be blocked; the API's switch still counts.
  }
  if (override === "on" || override === "off") return override === "on";
  return config?.features.liveDrawing === true;
}
