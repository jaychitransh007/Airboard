/** Routes that own the entire viewport and must not inherit product chrome. */
export function isImmersiveBoardPath(pathname: string): boolean {
  return pathname.startsWith("/app/boards/");
}

/**
 * The saved board an address opens. The page behind "Create Airboard" changes
 * its address to the board it made, without telling the router; coming back to
 * it (the browser's Back button, or signing in again) must open that board
 * rather than make another.
 */
export function boardIdFromPath(pathname: string): string | null {
  const [, id] = /^\/app\/boards\/([^/]+)\/?$/u.exec(pathname) ?? [];
  return id && id !== "new" ? id : null;
}
