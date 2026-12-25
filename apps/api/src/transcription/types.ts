export type TranscriptionProviderStatus =
  | "connecting"
  | "connected"
  | "stopping"
  | "stopped";

export type TranscriptionSessionOptions = {
  sampleRate: number;
  language?: string;
  model: string;
  keyterms: string[];
};

/**
 * Positions in milliseconds of audio. In a provider event they count the audio
 * sent to that provider stream; in a message to the browser, the audio received
 * from it since `transcription.ready`. Absent when unknown.
 */
export type TranscriptAudioPositions = {
  /** Where the transcript's last word ended. */
  lastWordEndMs?: number;
  /** How much audio the provider had processed when it sent this. */
  audioEndMs?: number;
};

export type TranscriptionProviderEvent =
  | {
      type: "status";
      status: TranscriptionProviderStatus;
      requestId?: string;
    }
  | ({
      type: "partial";
      transcript: string;
      turnIndex?: number;
      confidence?: number;
      providerEvent?: string;
    } & TranscriptAudioPositions)
  | ({
      type: "final";
      transcript: string;
      turnIndex?: number;
      confidence?: number;
      providerEvent?: string;
      /** Why the turn ended, as the provider gave it. */
      trigger?: string;
    } & TranscriptAudioPositions)
  | {
      type: "error";
      code: string;
      message: string;
      fatal: boolean;
    };

export type TranscriptionProviderEventHandler = (event: TranscriptionProviderEvent) => void;

export interface RealtimeTranscriptionSession {
  /**
   * Returns `false` when the frame was dropped; anything else means it was
   * sent. Live audio is dropped once the provider connection falls behind,
   * because late commands are worse than lost ones; `replay` marks held speech
   * sent in one go, which must arrive whole. The caller bounds it.
   */
  sendAudio(pcm16Frame: Uint8Array, options?: { replay?: boolean }): boolean | void;
  updateKeyterms(keyterms: string[]): void;
  /**
   * Holds the provider stream open while no audio is sent (the browser stops
   * sending during silence), so silence is neither streamed nor billed.
   */
  keepAlive?(): void;
  stop(): void;
  abort(): void;
}

export interface RealtimeTranscriptionProvider {
  readonly id: string;
  open(
    options: TranscriptionSessionOptions,
    onEvent: TranscriptionProviderEventHandler,
    signal?: AbortSignal,
  ): Promise<RealtimeTranscriptionSession>;
}

/** Structured log lines, as Fastify's logger takes them. */
export type TranscriptionLogger = {
  info(details: Record<string, unknown>, message: string): void;
  warn(details: Record<string, unknown>, message: string): void;
};

export type TranscriptionRuntimeConfig = {
  provider: string;
  defaultModel: string;
  allowedModels: string[];
  defaultKeyterms: string[];
  providerWebSocketUrl: string;
  /** Dialled when the first address fails; absent when there is no other. */
  fallbackWebSocketUrl?: string;
  /** How long one open may take, over every address tried. */
  connectTimeoutMs: number;
  /** The first address's share of it. Applies only when there is a fallback. */
  primaryTimeoutMs: number;
  /** The Flux version to stay on, such as "v1.0"; absent takes whichever the plain name serves. */
  fluxVersion?: string;
  /** Hosts that accept a version in the model name. The rest get the plain name. */
  fluxVersionedHosts: string[];
  eotThreshold: number;
  eagerEotThreshold?: number;
  eotTimeoutMs: number;
  maxConcurrentStreams: number;
  /** Per-account share of maxConcurrentStreams. */
  maxStreamsPerProfile: number;
  maxSessionMs: number;
  maxAudioBytesPerSecond: number;
  apiKey?: string;
  /** Off switches every board reads from /transcription/config. */
  features: { liveDrawing: boolean; handTrackingWorker: boolean };
};

export type TranscriptionStartMessage = {
  type: "transcription.start";
  sampleRate: number;
  language?: string;
  model?: string;
  keyterms?: string[];
};

export type TranscriptionConfigureMessage = {
  type: "transcription.configure";
  keyterms: string[];
};

export type TranscriptionControlMessage =
  | TranscriptionStartMessage
  | TranscriptionConfigureMessage
  | { type: "transcription.stop" }
  | { type: "transcription.abort" };

export type TranscriptionServerMessage =
  | {
      type: "transcription.ready";
      provider: string;
      model: string;
      sampleRate: number;
    }
  | ({
      type: "transcription.partial" | "transcription.final";
      transcript: string;
      turnIndex?: number;
      confidence?: number;
      providerEvent?: string;
      /** On a final, why the turn ended, as the provider gave it. */
      trigger?: string;
    } & TranscriptAudioPositions)
  | {
      type: "transcription.provider";
      provider: string;
      status: TranscriptionProviderStatus;
      requestId?: string;
    }
  | {
      type: "transcription.configured";
      keytermCount: number;
    }
  | {
      type: "transcription.error";
      code: string;
      message: string;
      fatal?: boolean;
    }
  | {
      type: "transcription.stopped";
      reason: "completed" | "aborted" | "provider_closed";
    }
  | {
      /**
       * The provider stream nears its time limit and a replacement is being
       * opened behind it. Audio keeps flowing and the switch loses nothing;
       * a client may use this moment to pause a long-quiet session instead.
       */
      type: "transcription.renewing";
    }
  | {
      /**
       * Today's voice minutes are running low: sent once as the remainder
       * falls to 15 minutes and once at 5 minutes. "service" means the
       * pilot-wide total, not the person's own allowance, is the nearer limit.
       */
      type: "transcription.allowance_warning";
      remainingMinutes: number;
      scope: "personal" | "service";
      message: string;
    };
