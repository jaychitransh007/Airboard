import type { TranscriptionRuntimeConfig } from "./transcription/types";
import type { SemanticIntentRuntimeConfig } from "./semanticIntent/types";
import type { DailyUsageLimits } from "./dailyUsage";

const DEEPGRAM_FLUX_MODELS = new Set(["flux-general-en", "flux-general-multi"]);
const DEEPGRAM_FLUX_URL = "wss://api.deepgram.com/v2/listen";

export type ApiConfig = {
  host: string;
  port: number;
  appUrl: string;
  ownerGraceSeconds: number;
  localEntitlements: boolean;
  /** Refuse every change with 503 MAINTENANCE (AIRBOARD_READ_ONLY=true), e.g. while the database moves. */
  readOnly: boolean;
  /** Share live-board events across API instances through Supabase Realtime (AIRBOARD_REALTIME_FANOUT, on unless "off"). */
  realtimeFanOut: boolean;
  /**
   * Offer email sign-in links (AIRBOARD_EMAIL_SIGN_IN_ENABLED). Off in
   * production unless set to "true": Supabase's built-in mailer reaches only
   * the project's own team, and the pilot signs people in with Google.
   */
  emailSignInEnabled: boolean;
  allowedOrigins: string[];
  sessionSigningSecret: string;
  /** Optional shared token guarding provider-spending endpoints. */
  apiToken?: string;
  /** Proxies whose X-Forwarded-For entries are trusted for client IPs. */
  trustedProxyHops: number;
  rateLimits: {
    intentPerMinute: number;
    sessionStartPerMinute: number;
    voiceTracePerMinute: number;
    /** Board socket connections per caller address. */
    boardConnectionsPerMinute: number;
    /** `/sessions/:id/state` and `/heartbeat` calls per caller address. */
    boardReadsPerMinute: number;
    /** Voice-transcription socket connections per caller address. */
    transcriptionConnectionsPerMinute: number;
    /** Board events one socket may send in 10 seconds (drawing sends one per pointer move). */
    boardEventsPerTenSeconds: number;
  };
  /** Open board sockets each instance allows at once, so one caller cannot hold every connection. */
  boardSockets: {
    perParticipant: number;
    perCaller: number;
    perSession: number;
  };
  /** Per-person daily allowances for the paid providers, held in the database across instances. */
  dailyUsage: DailyUsageLimits;
  /** Daily totals for everyone together, a ceiling on provider spend however many accounts sign up. */
  serviceDailyUsage: DailyUsageLimits;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  stripe: {
    enabled: boolean;
    secretKey?: string;
    webhookSecret?: string;
    personalPriceId?: string;
    teamPriceId?: string;
  };
  email: {
    resendApiKey?: string;
    from: string;
  };
  cronSecret?: string;
  transcription: TranscriptionRuntimeConfig;
  semanticIntent: SemanticIntentRuntimeConfig;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const isProduction = env.NODE_ENV === "production";
  const appUrl = env.AIRBOARD_APP_URL?.trim() || "http://localhost:3000";
  const allowedOrigins = (env.AIRBOARD_ALLOWED_ORIGINS ?? "http://localhost:3000")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  // Without Supabase the API would quietly keep boards in memory and lose
  // them on every restart, so production refuses to start instead.
  if (isProduction && (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY)) {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required in production.");
  }
  if (isProduction && allowedOrigins.includes("*")) {
    throw new Error("AIRBOARD_ALLOWED_ORIGINS must list exact origins in production; `*` is not supported.");
  }
  const sessionSigningSecret =
    env.AIRBOARD_SESSION_SIGNING_SECRET?.trim() || "airboard-local-development-signing-key";
  if (isProduction && sessionSigningSecret === "airboard-local-development-signing-key") {
    throw new Error("AIRBOARD_SESSION_SIGNING_SECRET is required in production.");
  }
  return {
    host: env.HOST ?? "127.0.0.1",
    port: Number(env.PORT ?? 4000),
    appUrl,
    ownerGraceSeconds: Number(env.AIRBOARD_OWNER_GRACE_SECONDS ?? 180),
    localEntitlements: !isProduction && env.AIRBOARD_LOCAL_ENTITLEMENTS !== "false",
    readOnly: env.AIRBOARD_READ_ONLY === "true",
    realtimeFanOut: env.AIRBOARD_REALTIME_FANOUT !== "off",
    emailSignInEnabled: isProduction
      ? env.AIRBOARD_EMAIL_SIGN_IN_ENABLED === "true"
      : env.AIRBOARD_EMAIL_SIGN_IN_ENABLED !== "false",
    sessionSigningSecret,
    allowedOrigins,
    ...(env.AIRBOARD_API_TOKEN?.trim() ? { apiToken: env.AIRBOARD_API_TOKEN.trim() } : {}),
    // Cloud Run (which always sets K_SERVICE) sits behind exactly one front
    // end that appends the client address. Add a hop for an external load
    // balancer in front of it; anything else defaults to the socket address.
    trustedProxyHops: parseNumber(
      env.AIRBOARD_TRUSTED_PROXY_HOPS,
      env.K_SERVICE ? 1 : 0,
      0,
      5,
      "AIRBOARD_TRUSTED_PROXY_HOPS",
    ),
    rateLimits: {
      intentPerMinute: parseNumber(
        env.AIRBOARD_RATE_LIMIT_INTENT_PER_MINUTE,
        30,
        1,
        10_000,
        "AIRBOARD_RATE_LIMIT_INTENT_PER_MINUTE",
      ),
      sessionStartPerMinute: parseNumber(
        env.AIRBOARD_RATE_LIMIT_SESSION_START_PER_MINUTE,
        10,
        1,
        10_000,
        "AIRBOARD_RATE_LIMIT_SESSION_START_PER_MINUTE",
      ),
      voiceTracePerMinute: parseNumber(
        env.AIRBOARD_RATE_LIMIT_VOICE_TRACE_PER_MINUTE,
        240,
        1,
        100_000,
        "AIRBOARD_RATE_LIMIT_VOICE_TRACE_PER_MINUTE",
      ),
      boardConnectionsPerMinute: parseNumber(
        env.AIRBOARD_RATE_LIMIT_BOARD_CONNECTIONS_PER_MINUTE,
        120,
        1,
        100_000,
        "AIRBOARD_RATE_LIMIT_BOARD_CONNECTIONS_PER_MINUTE",
      ),
      boardReadsPerMinute: parseNumber(
        env.AIRBOARD_RATE_LIMIT_BOARD_READS_PER_MINUTE,
        300,
        1,
        100_000,
        "AIRBOARD_RATE_LIMIT_BOARD_READS_PER_MINUTE",
      ),
      transcriptionConnectionsPerMinute: parseNumber(
        env.AIRBOARD_RATE_LIMIT_TRANSCRIPTION_CONNECTIONS_PER_MINUTE,
        60,
        1,
        100_000,
        "AIRBOARD_RATE_LIMIT_TRANSCRIPTION_CONNECTIONS_PER_MINUTE",
      ),
      boardEventsPerTenSeconds: parseNumber(
        env.AIRBOARD_RATE_LIMIT_BOARD_EVENTS_PER_10_SECONDS,
        5_000,
        10,
        1_000_000,
        "AIRBOARD_RATE_LIMIT_BOARD_EVENTS_PER_10_SECONDS",
      ),
    },
    boardSockets: {
      // Several tabs of one person on one board, plus a reconnect overlap.
      perParticipant: parseNumber(env.AIRBOARD_BOARD_SOCKETS_PER_PARTICIPANT, 3, 1, 100, "AIRBOARD_BOARD_SOCKETS_PER_PARTICIPANT"),
      // An office behind one address can hold a few meetings at once; each
      // instance takes 80 requests, sockets included.
      perCaller: parseNumber(env.AIRBOARD_BOARD_SOCKETS_PER_CALLER, 30, 1, 1_000, "AIRBOARD_BOARD_SOCKETS_PER_CALLER"),
      perSession: parseNumber(env.AIRBOARD_BOARD_SOCKETS_PER_SESSION, 50, 1, 1_000, "AIRBOARD_BOARD_SOCKETS_PER_SESSION"),
    },
    dailyUsage: {
      airoCommands: parseNumber(env.AIRBOARD_DAILY_AIRO_COMMANDS, 500, 1, 1_000_000, "AIRBOARD_DAILY_AIRO_COMMANDS"),
      voiceSeconds:
        60 * parseNumber(env.AIRBOARD_DAILY_VOICE_MINUTES, 240, 1, 24 * 60, "AIRBOARD_DAILY_VOICE_MINUTES"),
    },
    // However many accounts sign up, Airo and voice together stop here each
    // UTC day. 3,000 voice minutes is about US$23 a day at Deepgram's Flux
    // rate of US$0.0077 a minute. Raise these as real use grows.
    serviceDailyUsage: {
      airoCommands: parseNumber(
        env.AIRBOARD_SERVICE_DAILY_AIRO_COMMANDS,
        5_000,
        1,
        10_000_000,
        "AIRBOARD_SERVICE_DAILY_AIRO_COMMANDS",
      ),
      voiceSeconds:
        60 *
        parseNumber(env.AIRBOARD_SERVICE_DAILY_VOICE_MINUTES, 3_000, 1, 10_000_000, "AIRBOARD_SERVICE_DAILY_VOICE_MINUTES"),
    },
    ...(env.SUPABASE_URL ? { supabaseUrl: env.SUPABASE_URL } : {}),
    ...(env.SUPABASE_SERVICE_ROLE_KEY
      ? { supabaseServiceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY }
      : {}),
    stripe: {
      enabled: env.AIRBOARD_BILLING_ENABLED === "true",
      ...(env.STRIPE_SECRET_KEY?.trim() ? { secretKey: env.STRIPE_SECRET_KEY.trim() } : {}),
      ...(env.STRIPE_WEBHOOK_SECRET?.trim()
        ? { webhookSecret: env.STRIPE_WEBHOOK_SECRET.trim() }
        : {}),
      ...(env.STRIPE_PERSONAL_PRICE_ID?.trim()
        ? { personalPriceId: env.STRIPE_PERSONAL_PRICE_ID.trim() }
        : {}),
      ...(env.STRIPE_TEAM_PRICE_ID?.trim()
        ? { teamPriceId: env.STRIPE_TEAM_PRICE_ID.trim() }
        : {}),
    },
    email: {
      from: env.AIRBOARD_EMAIL_FROM?.trim() || "Airboard <hello@airboard.app>",
      ...(env.RESEND_API_KEY?.trim() ? { resendApiKey: env.RESEND_API_KEY.trim() } : {}),
    },
    ...(env.AIRBOARD_CRON_SECRET?.trim() ? { cronSecret: env.AIRBOARD_CRON_SECRET.trim() } : {}),
    transcription: loadTranscriptionConfig(env),
    semanticIntent: loadSemanticIntentConfig(env),
  };
}

export function loadSemanticIntentConfig(
  env: NodeJS.ProcessEnv = process.env,
): SemanticIntentRuntimeConfig {
  const provider = (env.AIRBOARD_INTENT_PROVIDER ?? "openai").trim().toLowerCase();
  const explicitAllowedModels = splitList(env.AIRBOARD_INTENT_ALLOWED_MODELS);
  const allowedModels = explicitAllowedModels.length
    ? explicitAllowedModels
    : ["gpt-5.6-luna"];
  const defaultModel = (env.AIRBOARD_INTENT_MODEL ?? allowedModels[0])?.trim();
  if (!defaultModel || !allowedModels.includes(defaultModel)) {
    throw new Error("AIRBOARD_INTENT_MODEL must be included in AIRBOARD_INTENT_ALLOWED_MODELS.");
  }
  const endpoint = validateHttpUrl(
    env.OPENAI_RESPONSES_URL?.trim() || "https://api.openai.com/v1/responses",
    "OPENAI_RESPONSES_URL",
  );
  const reasoningEffort = parseChoice(
    env.AIRBOARD_INTENT_REASONING_EFFORT,
    "none",
    ["none", "minimal", "low", "medium"] as const,
    "AIRBOARD_INTENT_REASONING_EFFORT",
  );
  // Priority cut Luna's p95 from about 4.0 s to 2.4 s on the real-command
  // corpus (2026-11-05); voice commands wait on this call.
  const serviceTier = parseChoice(
    env.AIRBOARD_INTENT_SERVICE_TIER,
    "priority",
    ["auto", "default", "flex", "priority"] as const,
    "AIRBOARD_INTENT_SERVICE_TIER",
  );
  const apiKey = (env.AIRBOARD_INTENT_API_KEY ?? env.OPENAI_API_KEY)?.trim();
  // Streaming ends the wait at the finished tool call instead of after the
  // whole response body (about 0.3 s less per planner call, 2026-11-15).
  const stream =
    parseChoice(env.AIRBOARD_INTENT_STREAM, "on", ["on", "off"] as const, "AIRBOARD_INTENT_STREAM") === "on";

  return {
    provider,
    defaultModel,
    allowedModels,
    endpoint,
    reasoningEffort,
    serviceTier,
    timeoutMs: parseNumber(
      env.AIRBOARD_INTENT_TIMEOUT_MS,
      5_000,
      250,
      15_000,
      "AIRBOARD_INTENT_TIMEOUT_MS",
    ),
    maxConcurrentRequests: parseNumber(
      env.AIRBOARD_INTENT_MAX_CONCURRENT_REQUESTS,
      8,
      1,
      100,
      "AIRBOARD_INTENT_MAX_CONCURRENT_REQUESTS",
    ),
    // About two minutes of narration, so a presenter can describe a whole
    // flow in one go instead of splitting it (it was 500, about 30 s).
    maxTranscriptCharacters: parseNumber(
      env.AIRBOARD_INTENT_MAX_TRANSCRIPT_CHARACTERS,
      2_000,
      64,
      4_000,
      "AIRBOARD_INTENT_MAX_TRANSCRIPT_CHARACTERS",
    ),
    stream,
    ...(apiKey ? { apiKey } : {}),
  };
}

export function loadTranscriptionConfig(
  env: NodeJS.ProcessEnv = process.env,
): TranscriptionRuntimeConfig {
  const provider = (env.AIRBOARD_TRANSCRIPTION_PROVIDER ?? "deepgram").trim().toLowerCase();
  const explicitAllowedModels = splitList(env.AIRBOARD_TRANSCRIPTION_ALLOWED_MODELS);
  const allowedModels = explicitAllowedModels.length
    ? explicitAllowedModels
    : ["flux-general-en", "flux-general-multi"];
  const defaultModel = (env.AIRBOARD_TRANSCRIPTION_MODEL ?? allowedModels[0])?.trim();
  if (!defaultModel || !allowedModels.includes(defaultModel)) {
    throw new Error(
      "AIRBOARD_TRANSCRIPTION_MODEL must be included in AIRBOARD_TRANSCRIPTION_ALLOWED_MODELS.",
    );
  }
  if (
    provider === "deepgram" &&
    allowedModels.some((model) => !DEEPGRAM_FLUX_MODELS.has(model))
  ) {
    throw new Error(
      "The Deepgram Flux adapter only supports flux-general-en and flux-general-multi.",
    );
  }

  const apiKey = env.DEEPGRAM_API_KEY?.trim();
  const providerWebSocketUrl = validateWebSocketUrl(
    env.DEEPGRAM_WEBSOCKET_URL?.trim() || DEEPGRAM_FLUX_URL,
    "DEEPGRAM_WEBSOCKET_URL",
  );
  const fallbackSetting = env.DEEPGRAM_FALLBACK_WEBSOCKET_URL?.trim() || DEEPGRAM_FLUX_URL;
  const fallbackWebSocketUrl =
    fallbackSetting.toLowerCase() === "off"
      ? undefined
      : validateWebSocketUrl(fallbackSetting, "DEEPGRAM_FALLBACK_WEBSOCKET_URL");
  // Versioned model names work only on api.deepgram.com so far; Deepgram says
  // its other regions will follow.
  const versionedHosts = splitList(env.DEEPGRAM_FLUX_VERSIONED_HOSTS?.toLowerCase());
  const fluxVersion = (env.DEEPGRAM_FLUX_VERSION?.trim() || "v1.0").toLowerCase();
  if (fluxVersion !== "off" && !/^v\d+\.\d+$/.test(fluxVersion)) {
    throw new Error("DEEPGRAM_FLUX_VERSION must look like v1.0, or be off.");
  }
  // Drawing while people speak and hand tracking in its own thread stay off in
  // production until the operator turns them on.
  const newFeatureDefault = env.NODE_ENV === "production" ? "off" : "on";
  const readSwitch = (name: "AIRBOARD_LIVE_DRAWING" | "AIRBOARD_HAND_TRACKING_WORKER") =>
    parseChoice(env[name], newFeatureDefault, ["on", "off"] as const, name) === "on";
  const eotThreshold = parseNumber(
    env.AIRBOARD_TRANSCRIPTION_EOT_THRESHOLD,
    0.7,
    0.5,
    0.9,
    "AIRBOARD_TRANSCRIPTION_EOT_THRESHOLD",
  );
  const eagerEotThreshold = env.AIRBOARD_TRANSCRIPTION_EAGER_EOT_THRESHOLD
    ? parseNumber(
        env.AIRBOARD_TRANSCRIPTION_EAGER_EOT_THRESHOLD,
        0.4,
        0.3,
        0.9,
        "AIRBOARD_TRANSCRIPTION_EAGER_EOT_THRESHOLD",
      )
    : undefined;
  if (eagerEotThreshold !== undefined && eagerEotThreshold > eotThreshold) {
    throw new Error(
      "AIRBOARD_TRANSCRIPTION_EAGER_EOT_THRESHOLD must be less than or equal to AIRBOARD_TRANSCRIPTION_EOT_THRESHOLD.",
    );
  }
  return {
    provider,
    defaultModel,
    allowedModels,
    defaultKeyterms: splitList(
      env.AIRBOARD_TRANSCRIPTION_KEYTERMS ??
        "Airo,Airboard,Hey Airo,Airo add a circle here,Airo add a user here,Airo connect User to API,Airo confirm,Airo cancel,add a circle here,add a user here,add an API here,add a database here,add a service here,add a queue here,connect User to API,API,database,queue,connector,service,circle,user,payment",
    ).slice(0, 100),
    providerWebSocketUrl,
    ...(fallbackWebSocketUrl && fallbackWebSocketUrl !== providerWebSocketUrl
      ? { fallbackWebSocketUrl }
      : {}),
    connectTimeoutMs: parseNumber(
      env.AIRBOARD_TRANSCRIPTION_CONNECT_TIMEOUT_MS,
      10_000,
      1_000,
      30_000,
      "AIRBOARD_TRANSCRIPTION_CONNECT_TIMEOUT_MS",
    ),
    primaryTimeoutMs: parseNumber(
      env.AIRBOARD_TRANSCRIPTION_PRIMARY_TIMEOUT_MS,
      1_500,
      250,
      10_000,
      "AIRBOARD_TRANSCRIPTION_PRIMARY_TIMEOUT_MS",
    ),
    ...(fluxVersion !== "off" ? { fluxVersion } : {}),
    fluxVersionedHosts: versionedHosts.length ? versionedHosts : ["api.deepgram.com"],
    features: {
      liveDrawing: readSwitch("AIRBOARD_LIVE_DRAWING"),
      handTrackingWorker: readSwitch("AIRBOARD_HAND_TRACKING_WORKER"),
    },
    eotThreshold,
    eotTimeoutMs: parseNumber(
      env.AIRBOARD_TRANSCRIPTION_EOT_TIMEOUT_MS,
      1_200,
      500,
      10_000,
      "AIRBOARD_TRANSCRIPTION_EOT_TIMEOUT_MS",
    ),
    // Deepgram allows 150 live streams per project and the API runs at most
    // 3 instances, so 50 each stays inside it. A load test of the relay put
    // 100 streams at about 10% of one core and 150 MB. Cloud Run concurrency
    // on the API is 250 (infra/cloud-run/release.sh), so 50 voice users and
    // their board sockets leave room for everything else.
    maxConcurrentStreams: parseNumber(
      env.AIRBOARD_TRANSCRIPTION_MAX_CONCURRENT_STREAMS,
      50,
      1,
      100,
      "AIRBOARD_TRANSCRIPTION_MAX_CONCURRENT_STREAMS",
    ),
    // Two, not one: a live Airo stream plus one reconnect overlap, because a
    // replacement socket can send transcription.start before the server has
    // observed the old socket's close and released its slot.
    maxStreamsPerProfile: parseNumber(
      env.AIRBOARD_TRANSCRIPTION_MAX_STREAMS_PER_PROFILE,
      2,
      1,
      20,
      "AIRBOARD_TRANSCRIPTION_MAX_STREAMS_PER_PROFILE",
    ),
    // The longest one provider stream lives. A few seconds before it, the API
    // opens a replacement behind the same browser socket and switches over
    // (transcription/routes.ts), replaying the turn in progress, so the
    // browser never sees the cut and no extra stream slot is taken.
    maxSessionMs: parseNumber(
      env.AIRBOARD_TRANSCRIPTION_MAX_SESSION_MS,
      30 * 60 * 1_000,
      10_000,
      4 * 60 * 60 * 1_000,
      "AIRBOARD_TRANSCRIPTION_MAX_SESSION_MS",
    ),
    maxAudioBytesPerSecond: parseNumber(
      env.AIRBOARD_TRANSCRIPTION_MAX_AUDIO_BYTES_PER_SECOND,
      128 * 1_024,
      32 * 1_024,
      1_024 * 1_024,
      "AIRBOARD_TRANSCRIPTION_MAX_AUDIO_BYTES_PER_SECOND",
    ),
    ...(eagerEotThreshold !== undefined ? { eagerEotThreshold } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

function splitList(input: string | undefined): string[] {
  return (input ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parseNumber(
  input: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  const parsed = input === undefined ? fallback : Number(input);
  if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}.`);
  }
  return parsed;
}

function parseChoice<const T extends readonly string[]>(
  input: string | undefined,
  fallback: T[number],
  allowed: T,
  name: string,
): T[number] {
  const value = (input ?? fallback).trim().toLowerCase();
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`${name} must be one of: ${allowed.join(", ")}.`);
  }
  return value as T[number];
}

function validateHttpUrl(input: string, name: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`${name} must be a valid HTTP(S) URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${name} must use HTTP or HTTPS.`);
  }
  return url.toString();
}

function validateWebSocketUrl(input: string, name: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`${name} must be a valid WebSocket URL.`);
  }
  if (url.protocol !== "wss:" && url.protocol !== "ws:") {
    throw new Error(`${name} must use ws:// or wss://.`);
  }
  // A bare host means the Flux path, so both spellings compare as one address.
  if (url.pathname === "/") url.pathname = "/v2/listen";
  return url.toString();
}
