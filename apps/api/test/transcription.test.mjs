import assert from "node:assert/strict";
import test from "node:test";

import { loadTranscriptionConfig } from "../src/config.ts";
import { AudioPositionMap } from "../src/transcription/audioPositions.ts";
import {
  acceptDeepgramFinal,
  buildDeepgramFluxConfigureMessage,
  buildDeepgramFluxUrl,
  translateDeepgramFluxMessage,
} from "../src/transcription/deepgramFluxProtocol.ts";
import { publicTranscriptionConfig } from "../src/transcription/publicConfig.ts";
import {
  parseTranscriptionControlMessage,
  resolveTranscriptionConfigure,
  resolveTranscriptionStart,
} from "../src/transcription/protocol.ts";

test("loads provider and model configuration without exposing the server API key", () => {
  const config = loadTranscriptionConfig({
    AIRBOARD_TRANSCRIPTION_PROVIDER: "deepgram",
    AIRBOARD_TRANSCRIPTION_MODEL: "flux-general-multi",
    AIRBOARD_TRANSCRIPTION_ALLOWED_MODELS: "flux-general-en, flux-general-multi",
    AIRBOARD_TRANSCRIPTION_KEYTERMS: "Airo, API, database",
    DEEPGRAM_API_KEY: "server-secret",
  });

  assert.equal(config.apiKey, "server-secret");
  const publicConfig = publicTranscriptionConfig(config);
  assert.deepEqual(publicConfig, {
    available: true,
    provider: "deepgram",
    defaultModel: "flux-general-multi",
    allowedModels: ["flux-general-en", "flux-general-multi"],
    dynamicKeyterms: true,
    features: { liveDrawing: true, handTrackingWorker: true },
  });
  assert.equal(JSON.stringify(publicConfig).includes("server-secret"), false);

  const defaults = loadTranscriptionConfig({});
  assert.ok(defaults.defaultKeyterms.includes("Airo add a circle here"));
  assert.ok(defaults.defaultKeyterms.includes("connect User to API"));
});

test("rejects inconsistent model and turn-threshold environment configuration", () => {
  assert.throws(
    () =>
      loadTranscriptionConfig({
        AIRBOARD_TRANSCRIPTION_MODEL: "flux-general-multi",
        AIRBOARD_TRANSCRIPTION_ALLOWED_MODELS: "flux-general-en",
      }),
    /must be included/,
  );
  assert.throws(
    () =>
      loadTranscriptionConfig({
        AIRBOARD_TRANSCRIPTION_EOT_THRESHOLD: "0.6",
        AIRBOARD_TRANSCRIPTION_EAGER_EOT_THRESHOLD: "0.7",
      }),
    /less than or equal/,
  );
  assert.throws(
    () =>
      loadTranscriptionConfig({
        AIRBOARD_TRANSCRIPTION_ALLOWED_MODELS: "flux-general-en,nova-3",
      }),
    /Flux adapter only supports/,
  );
});

test("parses the client control messages", () => {
  assert.deepEqual(
    parseTranscriptionControlMessage(
      JSON.stringify({
        type: "transcription.start",
        sampleRate: 16000,
        language: "en",
        model: "flux-general-multi",
        keyterms: ["Airo", "API"],
      }),
    ),
    {
      ok: true,
      value: {
        type: "transcription.start",
        sampleRate: 16000,
        language: "en",
        model: "flux-general-multi",
        keyterms: ["Airo", "API"],
      },
    },
  );
  assert.deepEqual(
    parseTranscriptionControlMessage(
      JSON.stringify({
        type: "transcription.configure",
        keyterms: ["Planner", "Golden Dataset", "Historical Dataset"],
      }),
    ),
    {
      ok: true,
      value: {
        type: "transcription.configure",
        keyterms: ["Planner", "Golden Dataset", "Historical Dataset"],
      },
    },
  );
  assert.equal(
    parseTranscriptionControlMessage(
      JSON.stringify({ type: "transcription.configure" }),
    ).ok,
    false,
  );
  assert.equal(
    parseTranscriptionControlMessage(
      JSON.stringify({ type: "transcription.start", sampleRate: 22050 }),
    ).ok,
    false,
  );
  const oversizedKeyterms = Array.from({ length: 11 }, (_, index) =>
    `${index}-${"x".repeat(96)}`,
  );
  const oversized = parseTranscriptionControlMessage(
    JSON.stringify({
      type: "transcription.start",
      sampleRate: 16000,
      keyterms: oversizedKeyterms,
    }),
  );
  assert.equal(oversized.ok, false);
  assert.equal(oversized.error.code, "KEYTERM_BUDGET_EXCEEDED");
});

test("resolves only allowed models and merges domain keyterms case-insensitively", () => {
  const config = loadTranscriptionConfig({
    AIRBOARD_TRANSCRIPTION_KEYTERMS: "Airo,API",
  });
  const resolved = resolveTranscriptionStart(
    {
      type: "transcription.start",
      sampleRate: 16000,
      model: "flux-general-en",
      keyterms: ["airo", "database"],
    },
    config,
  );
  assert.deepEqual(resolved, {
    ok: true,
    value: {
      sampleRate: 16000,
      model: "flux-general-en",
      keyterms: ["Airo", "API", "database"],
    },
  });

  const rejected = resolveTranscriptionStart(
    { type: "transcription.start", sampleRate: 16000, model: "unapproved" },
    config,
  );
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, "MODEL_NOT_ALLOWED");

  const configured = resolveTranscriptionConfigure(
    {
      type: "transcription.configure",
      keyterms: ["Planner", "Golden Dataset", "Historical Dataset"],
    },
    config,
  );
  assert.equal(configured.ok, true);
  assert.deepEqual(configured.value, [
    "Airo",
    "API",
    "Planner",
    "Golden Dataset",
    "Historical Dataset",
  ]);
});

test("keeps the wake head while prioritizing live board labels over a large static tail", () => {
  const config = loadTranscriptionConfig({
    AIRBOARD_TRANSCRIPTION_KEYTERMS: Array.from(
      { length: 100 },
      (_, index) => `static-${index}`,
    ).join(","),
  });
  const resolved = resolveTranscriptionStart(
    {
      type: "transcription.start",
      sampleRate: 16000,
      keyterms: ["Planner", "Golden Dataset", "Historical Dataset"],
    },
    config,
  );
  assert.equal(resolved.ok, true);
  assert.deepEqual(resolved.value.keyterms.slice(0, 11), [
    "static-0",
    "static-1",
    "static-2",
    "static-3",
    "static-4",
    "static-5",
    "static-6",
    "static-7",
    "Planner",
    "Golden Dataset",
    "Historical Dataset",
  ]);
  assert.equal(resolved.value.keyterms.length, 100);
});

test("builds a Flux V2 URL and Configure message with repeated keyterms", () => {
  const options = {
    sampleRate: 16000,
    model: "flux-general-multi",
    language: "en",
    keyterms: ["Airo", "payment service"],
  };
  const tuning = { eotThreshold: 0.7, eagerEotThreshold: 0.4, eotTimeoutMs: 1200 };
  const url = new URL(buildDeepgramFluxUrl("wss://api.deepgram.com", options, tuning));
  assert.equal(url.pathname, "/v2/listen");
  assert.equal(url.searchParams.get("model"), "flux-general-multi");
  assert.equal(url.searchParams.get("encoding"), "linear16");
  assert.equal(url.searchParams.get("sample_rate"), "16000");
  assert.deepEqual(url.searchParams.getAll("keyterm"), ["Airo", "payment service"]);
  assert.deepEqual(url.searchParams.getAll("language_hint"), ["en"]);
  assert.equal(url.searchParams.get("mip_opt_out"), "true", "meeting audio stays out of Deepgram's model training");

  assert.deepEqual(buildDeepgramFluxConfigureMessage(options, tuning), {
    type: "Configure",
    thresholds: {
      eot_threshold: 0.7,
      eot_timeout_ms: 1200,
      eager_eot_threshold: 0.4,
    },
    keyterms: ["Airo", "payment service"],
    language_hints: ["en"],
  });
});

test("translates Flux updates and final turns with stable deduplication keys", () => {
  assert.deepEqual(
    translateDeepgramFluxMessage(
      JSON.stringify({ type: "Connected", request_id: "request-1", sequence_id: 0 }),
    ),
    {
      connected: true,
      configured: false,
      events: [{ type: "status", status: "connected", requestId: "request-1" }],
    },
  );
  assert.equal(
    translateDeepgramFluxMessage(JSON.stringify({ type: "ConfigureSuccess" })).configured,
    true,
  );
  assert.deepEqual(
    translateDeepgramFluxMessage(
      JSON.stringify({
        type: "ConfigureFailure",
        code: "INVALID_THRESHOLD",
        description: "Threshold configuration is invalid.",
      }),
    ).events,
    [
      {
        type: "error",
        code: "INVALID_THRESHOLD",
        message: "Threshold configuration is invalid.",
        fatal: false,
      },
    ],
  );

  const partial = translateDeepgramFluxMessage(
    JSON.stringify({
      type: "TurnInfo",
      event: "Update",
      turn_index: 3,
      transcript: "Airo add a",
      words: [{ confidence: 0.8 }, { confidence: 1 }],
    }),
  );
  assert.deepEqual(partial.events, [
    {
      type: "partial",
      transcript: "Airo add a",
      turnIndex: 3,
      confidence: 0.9,
      providerEvent: "Update",
    },
  ]);

  const final = translateDeepgramFluxMessage(
    JSON.stringify({
      type: "TurnInfo",
      event: "EndOfTurn",
      turn_index: 3,
      sequence_id: 9,
      transcript: "Airo add a circle",
      end_of_turn_confidence: 0.93,
    }),
  );
  assert.equal(final.finalDedupeKey, "turn:3");
  assert.equal(final.events[0].type, "final");

  const sequenceFallback = translateDeepgramFluxMessage(
    JSON.stringify({
      type: "TurnInfo",
      event: "EndOfTurn",
      sequence_id: 10,
      transcript: "Airo add a database",
    }),
  );
  assert.equal(sequenceFallback.finalDedupeKey, "sequence:10");

  const seen = new Set();
  assert.equal(acceptDeepgramFinal(seen, "turn:3"), true);
  assert.equal(acceptDeepgramFinal(seen, "turn:3"), false);
  assert.equal(acceptDeepgramFinal(seen, "turn:4"), true);
});

test("reads where the last word ended and why the turn did, from strings or numbers", () => {
  const turn = (fields) =>
    translateDeepgramFluxMessage(
      JSON.stringify({ type: "TurnInfo", event: "EndOfTurn", turn_index: 0, transcript: "Airo undo", ...fields }),
    ).events[0];
  const base = { type: "final", transcript: "Airo undo", turnIndex: 0, providerEvent: "EndOfTurn" };
  assert.deepEqual(
    turn({ words: [{ end: 0.4 }, { word: "undo", start: 0.5, end: 1.2800001 }], audio_window_end: "1.52", trigger: "model" }),
    { ...base, lastWordEndMs: 1_280, audioEndMs: 1_520, trigger: "model" },
  );
  assert.deepEqual(turn({ words: [{ end: "0.96" }], audio_window_end: 1 }), { ...base, lastWordEndMs: 960, audioEndMs: 1_000 });
  // Only the last word will do, and anything that isn't a number is left out.
  for (const end of [undefined, null, "", " ", "soon", "Infinity", {}]) {
    assert.deepEqual(turn({ words: [{ end: 0.4 }, { end }], audio_window_end: end, trigger: 7 }), base);
  }
  assert.deepEqual(turn({ words: [], trigger: "" }), base);

  // A trigger belongs to an ended turn.
  const update = translateDeepgramFluxMessage(
    JSON.stringify({ type: "TurnInfo", event: "Update", transcript: "Airo", trigger: "model" }),
  );
  assert.deepEqual(update.events, [{ type: "partial", transcript: "Airo", providerEvent: "Update" }]);
});

test("reads the model Flux serves only when Connected names it", () => {
  const connected = (model_info) => translateDeepgramFluxMessage(JSON.stringify({ type: "Connected", model_info }));
  assert.equal(connected([{ uuid: "u", name: "flux-general-en-v1.0" }]).servedModel, "flux-general-en-v1.0");
  for (const modelInfo of [undefined, null, [], [null], [{ uuid: "u" }], "flux-general-en-v1.0"]) {
    assert.equal("servedModel" in connected(modelInfo), false);
  }
});

test("maps a provider stream's audio positions onto the browser's", () => {
  const map = new AudioPositionMap();
  assert.equal(map.receivedEnd(10), null, "nothing sent yet");
  map.sentPrimer(100);
  map.sent(80, 1_000);
  map.sent(80, 1_080);
  // 80 bytes received at 1160 were dropped.
  map.sent(80, 1_240);
  assert.equal(map.receivedEnd(100), null, "our own silence");
  assert.equal(map.receivedEnd(101), 1_001);
  assert.equal(map.receivedEnd(260), 1_160, "an end at the gap stays before it");
  assert.equal(map.receivedEnd(261), 1_241);
  assert.equal(map.receivedEnd(9_999), 1_320, "never past the audio sent");

  // Every other frame dropped, for a long time: old marks go, new ones hold.
  for (let frame = 0; frame < 5_000; frame += 1) map.sent(80, 2_000 + frame * 160);
  assert.equal(map.receivedEnd(340 + 5_000 * 80), 2_000 + 4_999 * 160 + 80);
  assert.equal(map.receivedEnd(101), null);
});

test("dials a second Deepgram address only when it is another one", () => {
  const addresses = (env) => {
    const config = loadTranscriptionConfig(env);
    return [config.providerWebSocketUrl, config.fallbackWebSocketUrl];
  };
  const current = "wss://api.deepgram.com/v2/listen";
  const india = "wss://api.in.deepgram.com/v2/listen";
  assert.deepEqual(addresses({}), [current, undefined]);
  assert.equal("fallbackWebSocketUrl" in loadTranscriptionConfig({}), false);
  assert.deepEqual(addresses({ DEEPGRAM_WEBSOCKET_URL: "wss://api.deepgram.com" }), [current, undefined]);
  assert.deepEqual(addresses({ DEEPGRAM_WEBSOCKET_URL: india }), [india, current]);
  assert.deepEqual(addresses({ DEEPGRAM_WEBSOCKET_URL: india, DEEPGRAM_FALLBACK_WEBSOCKET_URL: " OFF " }), [india, undefined]);
  assert.deepEqual(addresses({ DEEPGRAM_FALLBACK_WEBSOCKET_URL: india }), [current, india]);
  assert.throws(() => addresses({ DEEPGRAM_FALLBACK_WEBSOCKET_URL: "https://api.deepgram.com" }), /DEEPGRAM_FALLBACK_WEBSOCKET_URL/);
  assert.throws(() => addresses({ DEEPGRAM_WEBSOCKET_URL: "api.deepgram.com" }), /DEEPGRAM_WEBSOCKET_URL/);

  assert.equal(loadTranscriptionConfig({}).primaryTimeoutMs, 1_500);
  assert.equal(loadTranscriptionConfig({ AIRBOARD_TRANSCRIPTION_PRIMARY_TIMEOUT_MS: "250" }).primaryTimeoutMs, 250);
  for (const value of ["249", "10001", "soon"]) {
    assert.throws(
      () => loadTranscriptionConfig({ AIRBOARD_TRANSCRIPTION_PRIMARY_TIMEOUT_MS: value }),
      /AIRBOARD_TRANSCRIPTION_PRIMARY_TIMEOUT_MS/,
    );
  }
});

test("locks the Flux version only on hosts that accept versioned names", () => {
  const modelAt = (endpoint, env, model = "flux-general-en") => {
    const config = loadTranscriptionConfig(env);
    const url = new URL(buildDeepgramFluxUrl(endpoint, { sampleRate: 16_000, model, keyterms: [] }, config));
    return url.searchParams.get("model");
  };
  const current = "wss://api.deepgram.com/v2/listen";
  const india = "wss://api.in.deepgram.com/v2/listen";
  assert.equal(modelAt(current, {}), "flux-general-en-v1.0");
  assert.equal(modelAt(current, {}, "flux-general-multi"), "flux-general-multi-v1.0");
  assert.equal(modelAt(india, {}), "flux-general-en");
  assert.equal(modelAt(current, { DEEPGRAM_FLUX_VERSION: "off" }), "flux-general-en");
  assert.equal(
    modelAt(india, { DEEPGRAM_FLUX_VERSION: "V1.5", DEEPGRAM_FLUX_VERSIONED_HOSTS: "api.deepgram.com, API.in.deepgram.com" }),
    "flux-general-en-v1.5",
  );
  for (const version of ["1.0", "v1", "v1.0-beta", "latest"]) {
    assert.throws(() => loadTranscriptionConfig({ DEEPGRAM_FLUX_VERSION: version }), /DEEPGRAM_FLUX_VERSION/);
  }

  // What the browser sees, and may ask for, keeps the plain names.
  assert.doesNotMatch(JSON.stringify(publicTranscriptionConfig(loadTranscriptionConfig({}))), /v1\.0/);
});

test("new features are on by default, except in production until the operator sets them", () => {
  const features = (env) => publicTranscriptionConfig(loadTranscriptionConfig(env)).features;
  assert.deepEqual(features({}), { liveDrawing: true, handTrackingWorker: true });
  assert.deepEqual(features({ NODE_ENV: "production" }), { liveDrawing: false, handTrackingWorker: false });
  assert.deepEqual(features({ NODE_ENV: "production", AIRBOARD_LIVE_DRAWING: "on" }), { liveDrawing: true, handTrackingWorker: false });
  assert.deepEqual(features({ AIRBOARD_HAND_TRACKING_WORKER: "off" }), { liveDrawing: true, handTrackingWorker: false });
  for (const name of ["AIRBOARD_LIVE_DRAWING", "AIRBOARD_HAND_TRACKING_WORKER"]) {
    assert.throws(() => loadTranscriptionConfig({ [name]: "true" }), new RegExp(`${name} must be one of: on, off`));
  }
});

test("caps each profile at two concurrent streams unless configured", () => {
  assert.equal(loadTranscriptionConfig({}).maxStreamsPerProfile, 2);
  assert.equal(
    loadTranscriptionConfig({ AIRBOARD_TRANSCRIPTION_MAX_STREAMS_PER_PROFILE: "1" }).maxStreamsPerProfile,
    1,
  );
  assert.throws(
    () => loadTranscriptionConfig({ AIRBOARD_TRANSCRIPTION_MAX_STREAMS_PER_PROFILE: "0" }),
    /AIRBOARD_TRANSCRIPTION_MAX_STREAMS_PER_PROFILE/,
  );
});

test("each instance carries 50 voice streams by default, so three instances stay inside Deepgram's 150", () => {
  const defaults = loadTranscriptionConfig({});
  assert.equal(defaults.maxConcurrentStreams, 50);
  assert.equal(defaults.maxSessionMs, 30 * 60 * 1_000);
  assert.equal(
    loadTranscriptionConfig({ AIRBOARD_TRANSCRIPTION_MAX_CONCURRENT_STREAMS: "12" }).maxConcurrentStreams,
    12,
  );
});
