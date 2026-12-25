import { shouldRetryCameraStart } from "./cameraRecovery.ts";

export type MediaPermissionKind = "camera" | "microphone";
export type MediaPermissionState = PermissionState | "unsupported";

type PermissionsLike = Pick<Permissions, "query">;
type MediaKinds = { audio: boolean; video: boolean };

export async function queryMediaPermission(
  kind: MediaPermissionKind,
  permissions: PermissionsLike | undefined =
    typeof navigator === "undefined" ? undefined : navigator.permissions,
): Promise<MediaPermissionState> {
  if (!permissions?.query) return "unsupported";
  try {
    const status = await permissions.query(
      { name: kind } as unknown as PermissionDescriptor,
    );
    return status.state;
  } catch {
    // Safari and older Chromium versions may expose Permissions but not these
    // media descriptors. In that case we require an explicit user action.
    return "unsupported";
  }
}

/** Calls `onChange` when the person changes a permission in the browser. Returns the way to stop. */
export function watchMediaPermissions(
  onChange: () => void,
  permissions: PermissionsLike | undefined =
    typeof navigator === "undefined" ? undefined : navigator.permissions,
): () => void {
  const statuses: PermissionStatus[] = [];
  let stopped = false;
  for (const name of ["microphone", "camera"]) {
    // Unsupported in some browsers; the board also looks when it gets focus.
    Promise.resolve(permissions?.query({ name } as unknown as PermissionDescriptor))
      .then((status) => {
        if (!status || stopped) return;
        status.addEventListener("change", onChange);
        statuses.push(status);
      })
      .catch(() => undefined);
  }
  return () => {
    stopped = true;
    for (const status of statuses) status.removeEventListener("change", onChange);
  };
}

/**
 * Which of Airo's inputs to start when a board opens, and which of them still
 * need the browser's permission prompt. Airboard asks as soon as a board opens;
 * only an input the person has blocked, or turned off in their preferences,
 * stays off.
 */
export function airoStartPlan(input: {
  voice: boolean;
  camera: boolean;
  microphonePermission: MediaPermissionState;
  cameraPermission: MediaPermissionState;
}): { voice: boolean; camera: boolean; ask: MediaKinds } {
  const voice = input.voice && input.microphonePermission !== "denied";
  const camera = input.camera && input.cameraPermission !== "denied";
  return {
    voice,
    camera,
    ask: {
      audio: voice && input.microphonePermission !== "granted",
      video: camera && input.cameraPermission !== "granted",
    },
  };
}

/**
 * Asks for the camera and microphone in one browser prompt, then releases the
 * test stream so each input opens its own. Returns, per kind, whether nothing
 * now stands in its way (kinds not asked for are true). A refusal covers both;
 * a missing device only the kind that is missing, so a laptop without a camera
 * still gets voice. A camera another app is using is not in the way: the board
 * keeps trying it.
 */
export async function requestMediaAccess(
  ask: MediaKinds,
  getUserMedia: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | undefined,
): Promise<MediaKinds> {
  const unblocked = { audio: !ask.audio, video: !ask.video };
  if (!ask.audio && !ask.video) return unblocked;
  if (!getUserMedia) return unblocked;
  const attempt = async (constraints: MediaKinds): Promise<true | unknown> => {
    try {
      const stream = await getUserMedia(constraints);
      for (const track of stream.getTracks()) track.stop();
      return true;
    } catch (error) {
      return error;
    }
  };
  const both = await attempt(ask);
  if (both === true) return { audio: true, video: true };
  const name = (both as { name?: unknown } | null)?.name;
  const refused = name === "NotAllowedError" || name === "SecurityError";
  if (refused) return unblocked;
  const askedForBoth = ask.audio && ask.video;
  const microphone = askedForBoth ? await attempt({ audio: true, video: false }) : both;
  const camera = askedForBoth ? await attempt({ audio: false, video: true }) : both;
  return {
    audio: !ask.audio || microphone === true,
    video: !ask.video || camera === true || shouldRetryCameraStart(camera, true),
  };
}

export function mediaPermissionLabel(state: MediaPermissionState): string {
  if (state === "granted") return "Allowed";
  if (state === "denied") return "Blocked";
  if (state === "prompt") return "Ask once";
  return "Browser managed";
}
