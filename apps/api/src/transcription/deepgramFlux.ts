import WebSocket, { type RawData } from "ws";
import type {
  RealtimeTranscriptionProvider,
  RealtimeTranscriptionSession,
  TranscriptionLogger,
  TranscriptionProviderEvent,
  TranscriptionProviderEventHandler,
  TranscriptionRuntimeConfig,
  TranscriptionSessionOptions,
} from "./types";
import {
  acceptDeepgramFinal,
  buildDeepgramFluxConfigureMessage,
  buildDeepgramFluxUrl,
  deepgramFluxModelFor,
  translateDeepgramFluxMessage,
} from "./deepgramFluxProtocol";

const MAX_UPSTREAM_AUDIO_BACKLOG_BYTES = 32 * 1024;
// An address that failed, or dropped a stream this soon after opening it, is
// left alone for a while, so an outage there does not slow down every open.
const PRIMARY_SKIP_MS = 60_000;
const EARLY_CLOSE_MS = 10_000;
// After an address refused the locked Flux version, ask it for the plain name
// this long before trying the version again.
const VERSION_REFUSED_MS = 60 * 60_000;

/** Why one address could not open a stream. `reason` is safe to log: the message may quote keyterms. */
class DialFailure extends Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

type DialledStream = { session: DeepgramFluxSession; modelRequested: string; servedModel?: string };
type DialAttempt = { timeoutMs: number; hasFallback: boolean; signal: AbortSignal | undefined };

export class DeepgramFluxProvider implements RealtimeTranscriptionProvider {
  readonly id = "deepgram";
  private readonly config: TranscriptionRuntimeConfig;
  private readonly now: () => number;
  private readonly log: TranscriptionLogger | undefined;
  private primarySkip: { until: number; reason: string } | null = null;
  /** Until when each address is asked for the plain model name. */
  private readonly versionRefusedUntil = new Map<string, number>();

  constructor(
    config: TranscriptionRuntimeConfig,
    dependencies: { now?: () => number; log?: TranscriptionLogger } = {},
  ) {
    this.config = config;
    this.now = dependencies.now ?? Date.now;
    this.log = dependencies.log;
  }

  /**
   * Opens one stream, trying the second address only after the first has
   * failed, never both at once. Audio waits for the winner, and what the loser
   * said is thrown away.
   */
  async open(
    options: TranscriptionSessionOptions,
    onEvent: TranscriptionProviderEventHandler,
    signal?: AbortSignal,
  ): Promise<RealtimeTranscriptionSession> {
    if (!this.config.apiKey) {
      throw new Error("Deepgram transcription is not configured.");
    }
    if (signal?.aborted) {
      throw cancelled();
    }

    onEvent({ type: "status", status: "connecting" });
    const startedAt = this.now();
    const { providerWebSocketUrl: primary, fallbackWebSocketUrl: fallback, connectTimeoutMs } = this.config;
    const remainingMs = () => connectTimeoutMs - (this.now() - startedAt);
    const primaryTimeoutMs = Math.min(this.config.primaryTimeoutMs, connectTimeoutMs);
    const recentFailure =
      fallback && this.primarySkip && startedAt < this.primarySkip.until ? this.primarySkip.reason : null;
    let endpoint = primary;
    let fallbackReason: string | undefined;
    if (fallback && recentFailure !== null) {
      endpoint = fallback;
      fallbackReason = `recent_${recentFailure}`;
    }
    try {
      let stream: DialledStream | null = null;
      if (fallback) {
        try {
          stream = await this.connect(endpoint, options, onEvent, {
            // In either order the first address keeps its own share of the time.
            timeoutMs:
              endpoint === primary ? primaryTimeoutMs : connectTimeoutMs - primaryTimeoutMs || connectTimeoutMs,
            hasFallback: true,
            signal,
          });
        } catch (error) {
          if (signal?.aborted) throw error;
          const reason = failureReason(error);
          if (endpoint === primary) this.skipPrimary(reason);
          // The first address may be allowed the whole time, if so configured.
          if (remainingMs() <= 0) throw error;
          // An address skipped for failing lately is still better than no voice.
          endpoint = endpoint === primary ? fallback : primary;
          fallbackReason = reason;
        }
      }
      stream ??= await this.connect(endpoint, options, onEvent, {
        timeoutMs: remainingMs(),
        hasFallback: false,
        signal,
      });
      if (endpoint === primary) this.primarySkip = null;
      this.logOpened(endpoint, options.model, stream, startedAt, fallbackReason);
      return stream.session;
    } catch (error) {
      if (!signal?.aborted) {
        this.log?.warn(
          {
            host: hostOf(endpoint),
            ms: this.now() - startedAt,
            reason: failureReason(error),
            ...(fallbackReason ? { fallbackReason } : {}),
          },
          "voice provider stream could not open",
        );
      }
      throw error;
    }
  }

  /**
   * One address. A retired Flux version is refused with HTTP 400, and the
   * plain name then means its successor: a changed voice is better than none.
   */
  private async connect(
    endpoint: string,
    options: TranscriptionSessionOptions,
    onEvent: TranscriptionProviderEventHandler,
    attempt: DialAttempt,
  ): Promise<DialledStream> {
    const { fluxVersion, ...unlocked } = this.config;
    const locked = deepgramFluxModelFor(endpoint, options.model, this.config);
    if (locked === options.model || this.now() < (this.versionRefusedUntil.get(endpoint) ?? 0)) {
      return this.dial(endpoint, options, onEvent, attempt, unlocked);
    }
    const startedAt = this.now();
    try {
      return await this.dial(endpoint, options, onEvent, attempt, this.config);
    } catch (error) {
      const timeoutMs = attempt.timeoutMs - (this.now() - startedAt);
      if (attempt.signal?.aborted || failureReason(error) !== "http_400" || timeoutMs <= 0) throw error;
      const stream = await this.dial(endpoint, options, onEvent, { ...attempt, timeoutMs }, unlocked);
      // It was the version, not one of the other settings.
      this.versionRefusedUntil.set(endpoint, this.now() + VERSION_REFUSED_MS);
      this.log?.warn(
        { host: hostOf(endpoint), modelRefused: locked, fluxVersion },
        "voice provider refused the locked Flux version, using the plain name",
      );
      return stream;
    }
  }

  /** One address and model, from the first packet to ConfigureSuccess. */
  private async dial(
    endpoint: string,
    options: TranscriptionSessionOptions,
    onEvent: TranscriptionProviderEventHandler,
    { timeoutMs, hasFallback, signal }: DialAttempt,
    config: TranscriptionRuntimeConfig,
  ): Promise<DialledStream> {
    const modelRequested = deepgramFluxModelFor(endpoint, options.model, config);
    const socket = new WebSocket(buildDeepgramFluxUrl(endpoint, options, config), {
      headers: {
        Authorization: `Token ${this.config.apiKey}`,
      },
    });
    const session = new DeepgramFluxSession(socket);

    return await new Promise<DialledStream>((resolve, reject) => {
      let state: "opening" | "open" | "lost" = "opening";
      let openedAt = 0;
      let configuring = false;
      let servedModel: string | undefined;
      const seenFinals = new Set<string>();
      // While another address may still take over, what this one says waits
      // until it has won.
      const heldEvents: TranscriptionProviderEvent[] = [];

      const lose = (error: Error) => {
        if (state !== "opening") return;
        state = "lost";
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abortOpening);
        socket.terminate();
        reject(error);
      };
      const abortOpening = () => lose(cancelled());
      const timeout = setTimeout(
        () => lose(new DialFailure("timeout", "Timed out while connecting to the transcription provider.")),
        timeoutMs,
      );
      signal?.addEventListener("abort", abortOpening, { once: true });

      // Runs before the event is passed on: whoever hears it may hang up at
      // once, and that would then look like our own doing.
      const noteEarlyEnd = (reason: string) => {
        if (hasFallback && endpoint === this.config.providerWebSocketUrl && !session.stopping && this.now() - openedAt < EARLY_CLOSE_MS) {
          this.skipPrimary(reason);
        }
      };

      socket.on("message", (raw: RawData) => {
        if (state === "lost") return;
        const translation = translateDeepgramFluxMessage(raw.toString());
        if (translation.finalDedupeKey) {
          if (!acceptDeepgramFinal(seenFinals, translation.finalDedupeKey)) {
            translation.events = translation.events.filter((event) => event.type !== "final");
          }
        }
        const fatalError = translation.events.find(
          (event): event is Extract<TranscriptionProviderEvent, { type: "error" }> =>
            event.type === "error" && event.fatal,
        );
        const configurationError = translation.events.find(
          (event): event is Extract<TranscriptionProviderEvent, { type: "error" }> =>
            event.type === "error" && !event.fatal,
        );

        if (state === "opening") {
          const refusal = fatalError ?? (configuring ? configurationError : undefined);
          if (refusal) {
            lose(new DialFailure(loggableCode(refusal.code), refusal.message));
            return;
          }
        } else if (fatalError) {
          noteEarlyEnd(loggableCode(fatalError.code));
        }

        for (const event of translation.events) {
          if (state === "opening" && hasFallback) heldEvents.push(event);
          else onEvent(event);
        }

        if (translation.connected && state === "opening" && !configuring) {
          configuring = true;
          servedModel = translation.servedModel;
          socket.send(JSON.stringify(buildDeepgramFluxConfigureMessage(options, this.config)));
        }

        if (translation.configured && state === "opening") {
          state = "open";
          openedAt = this.now();
          clearTimeout(timeout);
          signal?.removeEventListener("abort", abortOpening);
          for (const event of heldEvents) onEvent(event);
          resolve({ session, modelRequested, ...(servedModel ? { servedModel } : {}) });
        }
      });

      socket.on("error", (error) => {
        if (state === "open") {
          noteEarlyEnd(socketErrorReason(error));
          onEvent({
            type: "error",
            code: "PROVIDER_SOCKET_ERROR",
            message: error.message,
            fatal: true,
          });
          return;
        }
        // Also reached, already lost, when we terminate a socket mid-dial.
        lose(new DialFailure(socketErrorReason(error), error.message || "Could not reach the transcription provider."));
      });

      socket.on("close", (code, reason) => {
        if (state === "open") {
          noteEarlyEnd(`closed_${code}`);
          onEvent({ type: "status", status: "stopped" });
          return;
        }
        lose(
          new DialFailure(
            `closed_${code}`,
            `Transcription provider closed during startup (${code}${
              reason.length ? `: ${reason.toString()}` : ""
            }).`,
          ),
        );
      });
    });
  }

  private skipPrimary(reason: string): void {
    this.primarySkip = { until: this.now() + PRIMARY_SKIP_MS, reason };
  }

  /** One line per open. Never the URL: its query holds the board's own words. */
  private logOpened(
    endpoint: string,
    model: string,
    { modelRequested, servedModel }: DialledStream,
    startedAt: number,
    fallbackReason: string | undefined,
  ): void {
    const { fluxVersion } = this.config;
    const details = {
      host: hostOf(endpoint),
      ms: this.now() - startedAt,
      modelRequested,
      ...(servedModel ? { modelServed: servedModel } : {}),
      ...(fallbackReason ? { fallbackReason } : {}),
    };
    // A plain name moves to a newer version when Deepgram says so, which is
    // what the lock is there to notice.
    if (fluxVersion && servedModel && servedModel !== `${model}-${fluxVersion}`) {
      this.log?.warn(details, "voice provider stream opened on another Flux version than the locked one");
    } else {
      this.log?.info(details, "voice provider stream opened");
    }
  }
}

function cancelled(): Error {
  return new Error("Transcription provider connection was cancelled.");
}

function hostOf(endpoint: string): string {
  return new URL(endpoint).host;
}

function failureReason(error: unknown): string {
  return error instanceof DialFailure ? error.reason : "dial_failed";
}

function loggableCode(code: string): string {
  return /^[\w.-]{1,64}$/.test(code) ? code : "provider_error";
}

// `ws` reports a refused upgrade only in the error's text.
function socketErrorReason(error: Error & { code?: unknown }): string {
  const status = /^Unexpected server response: (\d{3})$/.exec(error.message)?.[1];
  if (status) return `http_${status}`;
  return typeof error.code === "string" ? loggableCode(error.code) : "socket_error";
}

class DeepgramFluxSession implements RealtimeTranscriptionSession {
  /** We ended this stream, so its close is not the provider's doing. */
  stopping = false;
  private readonly socket: WebSocket;
  /** Live audio sent since the last replayed frame. */
  private liveBytes = 0;

  constructor(socket: WebSocket) {
    this.socket = socket;
  }

  sendAudio(pcm16Frame: Uint8Array, options: { replay?: boolean } = {}): boolean {
    if (this.stopping || this.socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    // Interactive commands should never arrive seconds late. If the provider
    // connection falls behind, discard new audio until its bounded queue
    // drains instead of building an unbounded stale-audio backlog. Replayed
    // speech is bounded by the caller and must arrive whole; while it goes out,
    // only the live audio queued behind it counts, or the words that follow a
    // replay would be dropped.
    if (options.replay) {
      this.liveBytes = 0;
    } else {
      if (Math.min(this.socket.bufferedAmount, this.liveBytes) >= MAX_UPSTREAM_AUDIO_BACKLOG_BYTES) {
        return false;
      }
      this.liveBytes += pcm16Frame.byteLength;
    }
    this.socket.send(pcm16Frame, { binary: true });
    return true;
  }

  updateKeyterms(keyterms: string[]): void {
    if (this.stopping || this.socket.readyState !== WebSocket.OPEN) {
      return;
    }
    this.socket.send(JSON.stringify({ type: "Configure", keyterms }));
  }

  keepAlive(): void {
    if (this.stopping || this.socket.readyState !== WebSocket.OPEN) {
      return;
    }
    // Flux closes a stream after 60 s with neither audio nor pings. It has no
    // KeepAlive message: it answers one with an error and closes at once.
    this.socket.ping();
  }

  stop(): void {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: "CloseStream" }));
    }
  }

  abort(): void {
    this.stopping = true;
    if (
      this.socket.readyState === WebSocket.OPEN ||
      this.socket.readyState === WebSocket.CONNECTING
    ) {
      this.socket.terminate();
    }
  }
}
