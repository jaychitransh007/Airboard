import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { createServer } from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import WebSocket, { WebSocketServer } from "ws";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && context.parentURL) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return nextResolve(candidate.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { loadTranscriptionConfig } = await import("../src/config.ts");
const { DeepgramFluxProvider } = await import("../src/transcription/deepgramFlux.ts");
const { registerTranscriptionRoutes } = await import("../src/transcription/routes.ts");

// The real provider and session, against stand-ins for Deepgram on loopback.
const KEY = "server-secret-key";
const OPTIONS = { sampleRate: 16_000, model: "flux-general-en", keyterms: ["Airo", "Acme payroll"] };
const FRAME_BYTES = 2_560;
const pcm = (fill) => Buffer.alloc(FRAME_BYTES, fill);

// Polls on setImmediate, so it still works while a test mocks setTimeout.
async function until(condition, what) {
  const giveUpAt = performance.now() + 3_000;
  while (!condition()) {
    if (performance.now() > giveUpAt) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
// Lets anything already on the wire arrive.
async function settle() {
  const doneAt = performance.now() + 30;
  while (performance.now() < doneAt) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * A Flux stand-in that records every connection. By default it opens streams
 * the way Flux does: Connected, then ConfigureSuccess for each Configure.
 */
async function fluxServer(t, { refuseWith, onConnection, served = "flux-general-en-v1.0" } = {}) {
  const connections = [];
  let dials = 0;
  const server = new WebSocketServer({
    port: 0,
    host: "127.0.0.1",
    verifyClient: ({ req }, done) => {
      dials += 1;
      const refusal = typeof refuseWith === "function" ? refuseWith(new URL(req.url, "ws://127.0.0.1")) : refuseWith;
      if (refusal) done(false, refusal);
      else done(true);
    },
  });
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    for (const client of server.clients) client.terminate();
    server.close();
  });
  const { port } = server.address();
  server.on("connection", (socket, request) => {
    const connection = {
      socket,
      tcp: request.socket,
      url: new URL(request.url, "ws://127.0.0.1"),
      headers: request.headers,
      control: [],
      audio: [],
      pings: 0,
      closed: false,
      say: (message) => socket.send(JSON.stringify(message)),
      connect: () =>
        connection.say({
          type: "Connected",
          request_id: `request-${port}-${connections.length}`,
          sequence_id: 0,
          model_info: [{ uuid: "00000000-0000-4000-8000-000000000000", name: served }],
        }),
    };
    connections.push(connection);
    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        connection.audio.push(data);
        return;
      }
      const message = JSON.parse(data.toString());
      connection.control.push(message);
      if (message.type === "Configure" && !onConnection) connection.say({ type: "ConfigureSuccess" });
    });
    socket.on("ping", () => { connection.pings += 1; });
    socket.on("close", () => { connection.closed = true; });
    socket.on("error", () => undefined);
    if (onConnection) onConnection(connection);
    else connection.connect();
  });
  return { url: `ws://127.0.0.1:${port}/v2/listen`, host: `127.0.0.1:${port}`, connections, dials: () => dials };
}

// An address nothing listens on.
async function refusedUrl() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return `ws://127.0.0.1:${port}/v2/listen`;
}

function createProvider({ primary, fallback, now, ...overrides }) {
  const lines = [];
  const provider = new DeepgramFluxProvider(
    {
      ...loadTranscriptionConfig({ DEEPGRAM_API_KEY: KEY }),
      providerWebSocketUrl: primary,
      ...(fallback ? { fallbackWebSocketUrl: fallback } : {}),
      ...overrides,
    },
    {
      ...(now ? { now } : {}),
      log: {
        info: (details, message) => lines.push({ level: "info", message, ...details }),
        warn: (details, message) => lines.push({ level: "warn", message, ...details }),
      },
    },
  );
  const events = [];
  const open = (signal, options = OPTIONS) => provider.open(options, (event) => events.push(event), signal);
  return { open, events, lines };
}

test("an idle stream is held open with WebSocket pings, never the KeepAlive message Flux rejects", { timeout: 5_000 }, async (t) => {
  const flux = await fluxServer(t);
  const { open } = createProvider({ primary: flux.url });
  const session = await open();
  const [connection] = flux.connections;
  session.keepAlive();
  session.keepAlive();
  session.sendAudio(pcm(1));
  await until(() => connection.audio.length === 1, "the audio");
  assert.equal(connection.pings, 2);
  assert.deepEqual(connection.control.map((message) => message.type), ["Configure"]);

  // A stream that is stopping, or gone, is left alone.
  session.stop();
  session.keepAlive();
  await until(() => connection.control.length === 2, "CloseStream");
  await settle();
  assert.equal(connection.pings, 2);
  assert.equal(connection.control[1].type, "CloseStream");
  session.abort();
  assert.doesNotThrow(() => session.keepAlive());
});

test("replayed audio arrives whole behind a slow connection, while live audio is still dropped", { timeout: 5_000 }, async (t) => {
  const flux = await fluxServer(t);
  const { open } = createProvider({ primary: flux.url });
  const session = await open();
  const [connection] = flux.connections;

  // Flux stops reading: the operating system's buffers fill, then ours.
  connection.socket.pause();
  let live = 0;
  while (live < 8_000 && session.sendAudio(pcm(1)) !== false) live += 1;
  assert.ok(live < 8_000, "live audio is dropped once the connection falls behind");
  assert.equal(session.sendAudio(pcm(1)), false);

  // Eight seconds of held speech, sent in one go as a hand-over does.
  for (let frame = 0; frame < 100; frame += 1) {
    assert.equal(session.sendAudio(pcm(2), { replay: true }), true);
  }
  // Speech that follows is not thrown away because the replay is still going
  // out, but it keeps its own limit.
  let after = 0;
  while (after < 100 && session.sendAudio(pcm(3)) !== false) after += 1;
  assert.equal(after, 13);

  connection.socket.resume();
  await until(() => connection.audio.filter((frame) => frame[0] === 3).length === after, "the backlog");
  assert.equal(connection.audio.filter((frame) => frame[0] === 1).length, live);
  assert.equal(connection.audio.filter((frame) => frame[0] === 2).length, 100);
  // Drained: live audio flows again.
  await until(() => session.sendAudio(pcm(4)) === true, "live audio to flow again");
});

test("with one address a slow open keeps the whole connect timeout, and a refusal is final", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const slow = await fluxServer(t, { onConnection() {} });
  const { open, events } = createProvider({ primary: slow.url });
  let outcome = null;
  void open().catch((error) => { outcome = error; });
  await until(() => slow.connections.length === 1, "the dial");
  // Events are passed on as they come, as they always were.
  slow.connections[0].connect();
  await until(() => events.length === 2, "the connected status");
  assert.deepEqual(events.map((event) => event.status), ["connecting", "connected"]);
  t.mock.timers.tick(9_999);
  await settle();
  assert.equal(outcome, null);
  t.mock.timers.tick(1);
  await until(() => outcome, "the timeout");
  assert.match(outcome.message, /Timed out/);
  assert.equal(slow.dials(), 1);

  const refusing = await fluxServer(t, { refuseWith: 429 });
  const refused = createProvider({ primary: refusing.url });
  await assert.rejects(refused.open(), /429/);
  // Nothing to fall back on, so nothing is skipped either.
  await assert.rejects(refused.open(), /429/);
  assert.equal(refusing.dials(), 2);
});

const FATAL = { type: "Error", code: "INTERNAL_SERVER_ERROR", description: "Could not serve Acme payroll." };
const primaryFailures = [
  ["refuses the connection", async () => ({ url: await refusedUrl() }), "ECONNREFUSED"],
  ["answers 429", (t) => fluxServer(t, { refuseWith: 429 }), "http_429"],
  ["answers 400", (t) => fluxServer(t, { refuseWith: 400 }), "http_400"],
  [
    "sends a fatal error before it is configured",
    (t) =>
      fluxServer(t, {
        onConnection: (connection) => {
          // In one packet, so the speech is already here when the error is read.
          connection.tcp.cork();
          connection.connect();
          connection.say(FATAL);
          connection.say({ type: "TurnInfo", event: "Update", turn_index: 0, transcript: "not to be heard" });
          connection.tcp.uncork();
        },
      }),
    "INTERNAL_SERVER_ERROR",
  ],
  [
    "rejects its settings",
    (t) =>
      fluxServer(t, {
        onConnection: (connection) => {
          connection.socket.on("message", () => connection.say({ type: "ConfigureFailure", code: "BAD_SETTINGS" }));
          connection.connect();
        },
      }),
    "BAD_SETTINGS",
  ],
  [
    "closes before it is configured",
    (t) => fluxServer(t, { onConnection: (connection) => { connection.connect(); connection.socket.close(1011); } }),
    "closed_1011",
  ],
];
for (const [what, startPrimary, reason] of primaryFailures) {
  test(`the second address takes over when the first ${what}`, { timeout: 5_000 }, async (t) => {
    const primary = await startPrimary(t);
    const fallback = await fluxServer(t);
    const { open, events, lines } = createProvider({ primary: primary.url, fallback: fallback.url });
    const session = await open();

    session.sendAudio(pcm(1));
    await until(() => fallback.connections[0].audio.length === 1, "audio on the second address");
    await settle();
    // The browser hears about one connection: nothing from the one that lost.
    assert.deepEqual(events, [
      { type: "status", status: "connecting" },
      { type: "status", status: "connected", requestId: `request-${fallback.host.split(":")[1]}-1` },
    ]);
    for (const connection of primary.connections ?? []) {
      assert.equal(connection.closed, true);
      assert.equal(connection.audio.length, 0);
    }
    assert.equal(lines.length, 1);
    assert.equal(lines[0].fallbackReason, reason);
    assert.equal(lines[0].host, fallback.host);
  });
}

test("a slow first address is dropped after its own timeout, and nothing it says later is heard", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const primary = await fluxServer(t, { onConnection() {} });
  const fallback = await fluxServer(t);
  const { open, events, lines } = createProvider({ primary: primary.url, fallback: fallback.url });
  const opening = open();
  await until(() => primary.connections.length === 1, "the first address");
  const [loser] = primary.connections;
  loser.connect();
  await until(() => loser.control.length === 1, "its Configure");

  t.mock.timers.tick(1_499);
  await settle();
  assert.equal(fallback.dials(), 0, "one address at a time");
  // On the wire as the timeout fires.
  loser.say({ type: "ConfigureSuccess" });
  loser.say({ type: "TurnInfo", event: "Update", turn_index: 0, transcript: "not to be heard" });
  loser.say(FATAL);
  t.mock.timers.tick(1);
  await opening;
  await until(() => loser.closed, "the first connection to go");
  await settle();
  assert.equal(primary.dials(), 1);
  assert.equal(fallback.dials(), 1);
  assert.deepEqual(events.map((event) => event.status), ["connecting", "connected"]);
  assert.match(events[1].requestId, new RegExp(`^request-${fallback.host.split(":")[1]}-`));
  assert.equal(lines[0].fallbackReason, "timeout");
});

test("when both addresses fail, open rejects once and inside the total timeout", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const primary = await fluxServer(t, { onConnection() {} });
  const fallback = await fluxServer(t, { onConnection() {} });
  const { open, events, lines } = createProvider({ primary: primary.url, fallback: fallback.url });
  const rejections = [];
  void open().catch((error) => rejections.push(error));
  await until(() => primary.connections.length === 1, "the first address");
  t.mock.timers.tick(1_500);
  await until(() => fallback.connections.length === 1, "the second address");
  // What is left of ten seconds.
  t.mock.timers.tick(8_499);
  await settle();
  assert.equal(rejections.length, 0);
  t.mock.timers.tick(1);
  await until(() => rejections.length === 1, "the rejection");
  await until(() => fallback.connections[0].closed, "the second connection to go");
  await settle();
  assert.equal(rejections.length, 1);
  assert.match(rejections[0].message, /Timed out/);
  assert.deepEqual(events, [{ type: "status", status: "connecting" }]);
  assert.deepEqual(
    lines.map(({ level, reason, fallbackReason }) => ({ level, reason, fallbackReason })),
    [{ level: "warn", reason: "timeout", fallbackReason: "timeout" }],
  );
});

test("a cancelled open never dials the second address", { timeout: 5_000 }, async (t) => {
  const primary = await fluxServer(t, { onConnection() {} });
  const fallback = await fluxServer(t, { onConnection() {} });
  const { open, lines } = createProvider({ primary: primary.url, fallback: fallback.url, primaryTimeoutMs: 250 });

  const first = new AbortController();
  const opening = open(first.signal);
  await until(() => primary.connections.length === 1, "the first address");
  first.abort();
  await assert.rejects(opening, /cancelled/);
  await until(() => primary.connections[0].closed, "the first connection to go");
  await settle();
  assert.equal(fallback.dials(), 0);
  assert.equal(lines.length, 0, "a cancelled open says nothing about the provider");

  // Nor did it count against the first address; cancelled during the second
  // attempt, that connection goes too.
  const second = new AbortController();
  const falling = open(second.signal);
  await until(() => fallback.connections.length === 1, "the second address");
  assert.equal(primary.dials(), 2);
  second.abort();
  await assert.rejects(falling, /cancelled/);
  await until(() => fallback.connections[0].closed, "the second connection to go");

  await assert.rejects(open(AbortSignal.abort()), /cancelled/);
  assert.equal(primary.dials(), 2);
});

test("a failed first address is skipped for a minute, then tried again", { timeout: 5_000 }, async (t) => {
  let clock = 1_000_000;
  const primary = await fluxServer(t, { refuseWith: 503 });
  const fallback = await fluxServer(t);
  const { open, lines } = createProvider({ primary: primary.url, fallback: fallback.url, now: () => clock });
  await open();
  assert.deepEqual([primary.dials(), fallback.dials()], [1, 1]);
  clock += 59_999;
  await open();
  assert.deepEqual([primary.dials(), fallback.dials()], [1, 2]);
  assert.equal(lines[1].fallbackReason, "recent_http_503");
  clock += 1;
  await open();
  assert.deepEqual([primary.dials(), fallback.dials()], [2, 3]);
});

test("a skipped first address is still used when the second one fails", { timeout: 5_000 }, async (t) => {
  let primaryUp = false;
  let fallbackUp = true;
  const answer = (up) => (connection) => {
    connection.connect();
    if (!up()) connection.socket.close(1011);
    else connection.socket.on("message", (data) => {
      if (String(data).includes("Configure")) connection.say({ type: "ConfigureSuccess" });
    });
  };
  const primary = await fluxServer(t, { onConnection: answer(() => primaryUp) });
  const fallback = await fluxServer(t, { onConnection: answer(() => fallbackUp) });
  const { open, lines } = createProvider({ primary: primary.url, fallback: fallback.url });
  await open();
  assert.deepEqual([primary.dials(), fallback.dials()], [1, 1]);

  primaryUp = true;
  fallbackUp = false;
  await open();
  assert.deepEqual([primary.dials(), fallback.dials()], [2, 2]);
  assert.equal(lines[1].host, primary.host);
  assert.equal(lines[1].fallbackReason, "closed_1011");
  // It works again, so it is first again.
  await open();
  assert.deepEqual([primary.dials(), fallback.dials()], [3, 2]);

  primaryUp = false;
  await assert.rejects(open());
  assert.deepEqual([primary.dials(), fallback.dials()], [4, 3], "each address once");
});

test("a first address that drops a stream soon after opening it is skipped too, but not for a stream we ended", { timeout: 5_000 }, async (t) => {
  let clock = 1_000_000;
  const primary = await fluxServer(t);
  const fallback = await fluxServer(t);
  const { open, events } = createProvider({ primary: primary.url, fallback: fallback.url, now: () => clock });
  const stoppedEvents = () => events.filter((event) => event.status === "stopped").length;

  // We hang up.
  (await open()).abort();
  await until(() => stoppedEvents() === 1, "the first stream's end");
  // It runs for ten seconds first.
  await open();
  clock += 10_000;
  primary.connections[1].socket.close(1000);
  await until(() => stoppedEvents() === 2, "the second stream's end");
  assert.equal(fallback.dials(), 0);

  // The provider hangs up after nine seconds. The board drops the stream as
  // soon as it hears the error, which must not look like our own hang-up.
  const session = await open();
  assert.equal(fallback.dials(), 0);
  clock += 9_999;
  primary.connections[2].say(FATAL);
  await until(() => events.at(-1).type === "error", "the error");
  session.abort();
  await open();
  assert.deepEqual([primary.dials(), fallback.dials()], [3, 1]);

  clock += 60_000;
  await open();
  primary.connections[3].socket.close(1011);
  await until(() => stoppedEvents() === 4, "the fourth stream's end");
  await open();
  assert.deepEqual([primary.dials(), fallback.dials()], [4, 2]);
});

test("the Flux version is locked per address, and both addresses get the same settings without the key", { timeout: 5_000 }, async (t) => {
  const primary = await fluxServer(t, {
    onConnection: (connection) => { connection.connect(); connection.say(FATAL); },
  });
  const fallback = await fluxServer(t);
  const { open, lines } = createProvider({
    primary: primary.url,
    fallback: fallback.url,
    fluxVersion: "v1.0",
    fluxVersionedHosts: [fallback.host],
  });
  await open();
  const [first] = primary.connections;
  const [second] = fallback.connections;
  assert.equal(first.url.searchParams.get("model"), "flux-general-en");
  assert.equal(second.url.searchParams.get("model"), "flux-general-en-v1.0");
  const rest = ({ url }) => [...url.searchParams].filter(([name]) => name !== "model");
  assert.deepEqual(rest(first), rest(second));
  for (const connection of [first, second]) {
    assert.equal(connection.url.searchParams.get("mip_opt_out"), "true");
    assert.equal(connection.headers.authorization, `Token ${KEY}`);
    assert.equal(connection.url.href.includes(KEY), false);
  }
  // The version is only in the address: Configure has no field for it.
  assert.deepEqual(Object.keys(second.control[0]).sort(), ["keyterms", "thresholds", "type"]);

  // One line for the open, with nothing secret or spoken in it.
  assert.equal(lines.length, 1);
  const [{ level, message, ms, ...details }] = lines;
  assert.equal(level, "info");
  assert.equal(message, "voice provider stream opened");
  assert.ok(ms >= 0);
  assert.deepEqual(details, {
    host: fallback.host,
    modelRequested: "flux-general-en-v1.0",
    modelServed: "flux-general-en-v1.0",
    fallbackReason: "INTERNAL_SERVER_ERROR",
  });
  assert.doesNotMatch(JSON.stringify(lines), /server-secret|keyterm|payroll|\?/);
});

test("another Flux version than the locked one is a warning, on an alias address too", { timeout: 5_000 }, async (t) => {
  const moved = await fluxServer(t, { served: "flux-general-en-v1.5" });
  const locked = createProvider({ primary: moved.url, fluxVersion: "v1.0", fluxVersionedHosts: [] });
  await locked.open();
  assert.equal(locked.lines.length, 1);
  assert.equal(locked.lines[0].level, "warn");
  assert.equal(locked.lines[0].modelRequested, "flux-general-en");
  assert.equal(locked.lines[0].modelServed, "flux-general-en-v1.5");

  // Nothing was asked for, so nothing is wrong.
  const { fluxVersion: _version, ...unlockedConfig } = loadTranscriptionConfig({ DEEPGRAM_API_KEY: KEY });
  const lines = [];
  const log = { info: () => lines.push("info"), warn: () => lines.push("warn") };
  await new DeepgramFluxProvider({ ...unlockedConfig, providerWebSocketUrl: moved.url }, { log }).open(OPTIONS, () => {});
  assert.deepEqual(lines, ["info"]);
});

test("a retired Flux version is replaced by the plain name, and tried again an hour later", { timeout: 5_000 }, async (t) => {
  let retired = true;
  const flux = await fluxServer(t, {
    served: "flux-general-en-v1.5",
    refuseWith: (url) => (retired && url.searchParams.get("model") === "flux-general-en-v1.0" ? 400 : undefined),
  });
  const other = await fluxServer(t);
  let now = 0;
  const provider = createProvider({
    primary: flux.url,
    fallback: other.url,
    fluxVersion: "v1.0",
    fluxVersionedHosts: [flux.host],
    now: () => now,
  });
  const models = () => flux.connections.map(({ url }) => url.searchParams.get("model"));
  await provider.open();
  assert.deepEqual([flux.dials(), models()], [2, ["flux-general-en"]]);
  assert.equal(provider.lines[0].level, "warn");
  assert.equal(provider.lines[0].modelRefused, "flux-general-en-v1.0");
  assert.equal(provider.lines[1].modelRequested, "flux-general-en");

  now = 59 * 60_000;
  await provider.open();
  assert.equal(flux.dials(), 3, "the refused name is not asked for again");
  retired = false;
  now = 61 * 60_000;
  await provider.open();
  assert.equal(models().at(-1), "flux-general-en-v1.0");
  assert.equal(other.dials(), 0);
});

test("a refusal that is not about the version is still a failure", { timeout: 5_000 }, async (t) => {
  const flux = await fluxServer(t, { refuseWith: 400 });
  const provider = createProvider({ primary: flux.url, fluxVersion: "v1.0", fluxVersionedHosts: [flux.host] });
  await assert.rejects(provider.open(), /400/);
  assert.equal(flux.dials(), 2);
  assert.equal(provider.lines.length, 1);
  assert.equal(provider.lines[0].reason, "http_400");
});

test("the browser keeps the plain model name while Flux is asked for the locked version", { timeout: 5_000 }, async (t) => {
  const origin = "https://airboard.test";
  const flux = await fluxServer(t);
  const transcription = {
    ...loadTranscriptionConfig({ DEEPGRAM_API_KEY: KEY }),
    providerWebSocketUrl: flux.url,
    fluxVersionedHosts: [flux.host],
  };
  const server = Fastify();
  t.after(() => server.close());
  await server.register(websocket);
  registerTranscriptionRoutes(server, {
    allowedOrigins: [origin],
    localEntitlements: true,
    sessionSigningSecret: "test-session-signing-secret-at-least-32-bytes",
    transcription,
  });
  await server.listen({ port: 0, host: "127.0.0.1" });
  const { port } = server.server.address();
  const config = await (await fetch(`http://127.0.0.1:${port}/transcription/config`)).json();
  assert.equal(config.defaultModel, "flux-general-en");

  const browser = new WebSocket(`ws://127.0.0.1:${port}/transcription/ws`, { headers: { origin } });
  t.after(() => browser.terminate());
  const messages = [];
  browser.on("message", (data) => messages.push(JSON.parse(data.toString())));
  await new Promise((resolve) => browser.once("open", resolve));
  browser.send(JSON.stringify({ type: "transcription.start", sampleRate: 16_000, model: config.defaultModel }));
  await until(() => messages.some((message) => message.type === "transcription.ready"), "ready");
  assert.equal(messages.find((message) => message.type === "transcription.ready").model, "flux-general-en");
  assert.equal(flux.connections[0].url.searchParams.get("model"), "flux-general-en-v1.0");

  // Real Flux messages, real positions: the stream opened with 100 ms of
  // silence of ours, which is not the browser's audio.
  browser.send(pcm(1));
  await until(() => flux.connections[0].audio.length === 2, "the audio");
  flux.connections[0].say({
    type: "TurnInfo",
    event: "EndOfTurn",
    turn_index: 0,
    transcript: "Airo add a database",
    words: [{ word: "Airo", start: 0.1, end: 0.12 }, { word: "database", start: "0.13", end: "0.16" }],
    audio_window_end: "0.18",
    trigger: "timeout",
  });
  await until(() => messages.some((message) => message.type === "transcription.final"), "the final");
  assert.deepEqual(messages.find((message) => message.type === "transcription.final"), {
    type: "transcription.final",
    transcript: "Airo add a database",
    turnIndex: 0,
    providerEvent: "EndOfTurn",
    lastWordEndMs: 60,
    audioEndMs: 80,
    trigger: "timeout",
  });
});
