# Voice Agent Architecture and Observability

## Runtime flow

1. Deepgram emits interim and finalized speech. Only finalized, wake-routed turns can become commands. Interim speech is drawn at most (see Live drawing).
2. The deterministic parser handles clear single operations locally.
3. Parse failures and grounding failures call the semantic planner with a generated `voiceTurnId`.
4. The planner receives a bounded graph snapshot, project glossary, and pending clarification state.
5. OpenAI must call the strict `propose_diagram_plan` function once.
6. Airboard validates the typed plan, resolves references without exposing internal IDs, and applies it to a shadow board.
7. The plan applies immediately as one atomic change, with no preview or confirmation step; Undo reverts it in one step.

The capability registry in `packages/core/src/semanticCapabilities.ts` is the source for the palette, default labels, speech keyterms, deterministic aliases, and planner vocabulary. The typed contract and validator live in `packages/core/src/semanticPlan.ts`.

## Live drawing

With live drawing on, a command is on the canvas while it is still being said. The code is in `apps/web/src/features/board/liveDraft/`.

- **A draft is only a picture.** `LiveDrawing` lays drafts over the board when the canvas is painted. They are never on the board itself, saved, exported, sent to other people, in the undo history or in the planner's request. The command still runs once, when its sentence is over.
- **Every word update re-reads the whole sentence** with the same code that will run the command (`readLiveDraft`, `scene/sceneIntentExecutor.ts`), against the board as it is at that moment. The command then reuses the draft's element ids, pointer and view, so it lands exactly where it was drawn.
- **The gate** (`liveDraftGate.ts`) decides when a reading may be drawn. A complete create is drawn at once. Anything that more words could turn into something else, and anything said without "Airo", waits until the words have stood still for 450 ms or the sentence ends. Undo, redo, view changes, media and answers to a question are never drawn, nor is a change to more than 250 shapes.
- **Free-form requests** go to the planner once the words have stood still for 650 ms, at most twice per sentence. An answer that only adds and connects shapes is drawn before the command runs.
- **A command said in pieces** stays one command. `spokenRepairs.ts` mends what speech recognition often gets wrong ("add a service. Call billing"), and only when the rules can't read the words as they were heard. While the rest of a held command is still being said, the command waits up to 12 s for it instead of 4 s.
- **A follow-up without "Airo"** counts when it began inside the 8 s window, even if it ends after it.
- **Undo on a draft** takes back the latest drawn command: the rest of its sentence does nothing, up to the next "Airo". Earlier commands, also those in the same sentence, and the last real change stay. **Undo** on a notice takes back the change the notice names.
- **Pressing a draft** runs its command at once, so the shape can be dragged.
- **The words Airo heard** are shown over the board, only for speech that is meant for it. If hearing drops, a notice says so until it is back.
- **People on a live link** see a command when it runs, not while it is spoken. A Meet audience sees the presenter's canvas, drafts included.
- **"Here"** keeps the hand's position at the end of the sentence, as before. The draft follows the hand until then.

Two switches on the API, both on outside production and off in production until set:

| Setting | Off means |
| --- | --- |
| `AIRBOARD_LIVE_DRAWING` | Voice works as it did before: nothing is drawn until the command runs, words are not mended, and the waits above go back |
| `AIRBOARD_HAND_TRACKING_WORKER` | Hands are tracked on the page's main thread, as before |

Boards read them from `GET /transcription/config` when they open, and again when voice starts and the last reading is over a minute old. In one browser, `localStorage["airboard.live-drawing.v1"]` set to `on` or `off` overrides the first.

## Typed grounding

Plans can refer to:

- the current selection;
- the current pointer target;
- an exact visible label plus optional occurrence;
- a node type plus spatial ordinal, such as `user 2`;
- a handle created earlier in the same plan.

The model sees labels, node types, ordinals, selection state, geometry, existing directed edges, and current-board terminology. It never receives trusted board-object IDs. Instance labels remain distinct from type aliases. Branch actions expand into separate labelled connectors, and every action is validated against the rolling preview state captured for that request. A response is rejected if the board or selection changed while planning.

## Clarification

A clarification contains a direct question and at least one typed missing slot but no executable actions. Airboard keeps the previous transcript, question, and slots in memory and supplies them with the next Airo turn. Short answers such as “yes” and “no” are treated as literal slot values when the question requests a branch label. Clarification state is tied to the same board snapshot, expires after two minutes, and is cleared by a board change, Clear, explicit cancellation, or a complete deterministic command.

## Trace contract

One `voiceTurnId` correlates these append-only stages:

- `capture_metadata`
- `stt_final`
- `turn_timing`
- `wake_classification`
- `parser_outcome`
- `semantic_request`
- `semantic_result` or `semantic_failure`
- `clarification`
- `preview`
- `action_applied`, `action_failed`, or `action_undone`
- `turn_completed`

`turn_timing` is recorded once per spoken command, and counts milliseconds from the end of the person's last word: `lastWordToFirstDrawMs`, `lastWordToRightMs` (when the final result was first on screen) and `lastWordToClosedMs` (when the command ran). The first two are negative when the drawing came before the person stopped, and empty when the command didn't apply. It holds no words.

The API adds `semantic.server.requested`, `semantic.server.completed`, and `semantic.server.failed`, including provider/model, bounded redacted input, typed output, OpenAI response/request IDs, client request ID, processing time, total latency, and usage.

Traces are stored, content-free, in the `voice_trace_events` table (14-day retention); to follow one turn, filter that table or the API logs by `voiceTurnId`. There is no read endpoint.

## Failure taxonomy

Provider failures are not presented as command misunderstanding:

- `SEMANTIC_INTENT_QUOTA_EXHAUSTED`
- `SEMANTIC_INTENT_RATE_LIMITED`
- `SEMANTIC_INTENT_PROVIDER_AUTH_FAILED`
- `SEMANTIC_INTENT_MODEL_UNAVAILABLE`
- `SEMANTIC_INTENT_TIMEOUT`
- `SEMANTIC_INTENT_INVALID_PROVIDER_OUTPUT`
- `SEMANTIC_INTENT_PROVIDER_UNAVAILABLE`

The server records errors with the logger's `err` field so stack/message data remains serializable. OpenAI `x-request-id` and the unique `X-Client-Request-Id` are preserved for support correlation.

## Privacy and retention

- Raw audio is not retained and is rejected by the trace protocol.
- Transcript and board context are bounded and may contain meeting-sensitive content.
- Credentials, authorization values, audio buffers, and secret/token fields are rejected or redacted.
- The local diagnostic buffer is limited by turns and events and disappears on restart.
- Production must add authentication/authorization, encrypted persistent storage where required, retention policy, deletion/export, and audit access before exposing trace retrieval.

## Verification

Run deterministic and contract tests:

```sh
node --test packages/core/test/*.test.mjs apps/api/test/*.test.mjs apps/web/test/*.test.mjs
```

Run live semantic evaluation after starting the API:

```sh
pnpm eval:voice
```

The v1 corpus is `evals/voice-intent/v1.json`. Add a case for every observed production failure and keep expected assertions semantic rather than tied to exact wording.
