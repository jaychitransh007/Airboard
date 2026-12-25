"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AirboardApiError, airboardApi } from "../../platform/api";
import { useAirboardAuth } from "../../platform/auth";
import { AIRBOARD_API_URL } from "../../platform/config";
import { BoardViewer, decodeImage } from "../share/BoardViewer";
import { boardImageSources, sharedBoardState } from "../share/sharedBoard";
import { useDocumentTitle } from "./useDocumentTitle";

type SavedBoard = { id: string; title: string; latest_state: unknown };

const READ_ONLY_NOTICE = "Your role in this workspace lets you view boards, not change them. Ask an admin if you need to edit.";

/**
 * A saved board for a Viewer or Billing member: the board as last saved, to
 * pan and zoom. The API refuses their edits, so no editor or live session opens.
 */
export function ViewOnlyBoard({ boardId }: { boardId?: string | undefined }) {
  const auth = useAirboardAuth();
  const accessToken = auth.accessToken;
  const accessTokenRef = useRef(accessToken);
  accessTokenRef.current = accessToken;
  const loadedRef = useRef<string | null>(null);
  const [board, setBoard] = useState<SavedBoard | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  useDocumentTitle(board?.title);

  useEffect(() => {
    // Once per board: the sign-in token changes every hour, and a failed
    // request then must not take away the board on screen.
    if (!accessToken || !boardId || loadedRef.current === boardId) return;
    let active = true;
    airboardApi<{ board: SavedBoard }>(`/boards/${encodeURIComponent(boardId)}`, { accessToken })
      .then((result) => {
        if (!active) return;
        loadedRef.current = boardId;
        setFailure(null);
        setBoard(result.board);
      })
      .catch((caught) => active && setFailure(caught instanceof AirboardApiError ? caught.code : "BOARD_LOAD_FAILED"));
    return () => { active = false; };
  }, [accessToken, boardId]);

  const state = useMemo(() => (board ? { ...sharedBoardState(board.latest_state), boardId: board.id } : null), [board]);
  const images = useMemo(() => (board && state
    ? boardImageSources(state, (assetId) =>
      `${AIRBOARD_API_URL}/boards/${encodeURIComponent(board.id)}/assets/${assetId}/content`)
    : []), [board, state]);
  // Board pictures are members-only, so they load with the person's sign-in.
  const loadImage = useCallback(async (url: string, signal: AbortSignal) => {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${accessTokenRef.current ?? ""}` }, signal });
    if (!response.ok) throw new Error("BOARD_ASSET_DOWNLOAD_FAILED");
    const objectUrl = URL.createObjectURL(await response.blob());
    try {
      return await decodeImage(objectUrl, signal);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }, []);

  if (!boardId || failure) {
    return (
      <main className="product-loading">
        <h1>{boardId ? "Could not open this Airboard." : "Your role can't create boards."}</h1>
        <span role={failure ? "alert" : undefined}>
          {!boardId
            ? READ_ONLY_NOTICE
            : failure === "BOARD_NOT_FOUND"
              ? "This board doesn't exist or isn't shared with your workspace."
              : "Something went wrong while opening the board. Please try again."}
        </span>
        <span className="product-loading-actions">
          <Link className="button button-primary" href="/app">Go to my boards</Link>
        </span>
      </main>
    );
  }
  if (!board || !state) return <main className="product-loading"><p role="status">Opening your Airboard…</p></main>;
  return (
    <BoardViewer
      title={board.title}
      state={state}
      images={images}
      loadImage={loadImage}
      notice={READ_ONLY_NOTICE}
      actions={<Link className="button" href="/app">Back to boards</Link>}
    />
  );
}
