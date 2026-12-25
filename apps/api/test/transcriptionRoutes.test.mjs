import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import WebSocket from "ws";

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
const { registerTranscriptionRoutes } = await import("../src/transcription/routes.ts");

const origin = "https://airboard.test";

function fakeAuth({ entitledOrganizations = [], failWith, voiceOffOrganizations = [] } = {}) {
  return {
    // Only the organization_policies read organizationPolicy makes.
    client: {
      from: () => {
        let organizationId = null;
        const query = {
          select: () => query,
          eq: (_column, value) => { organizationId = value; return query; },
          maybeSingle: async () => ({
            data: { voice_enabled: !voiceOffOrganizations.includes(organizationId) },
            error: null,
          }),
        };
        return query;
      },
    },
    async authenticate(request) {
      if (failWith) throw failWith;
      const header = request.headers.authorization;
      const match = typeof header === "string" ? /^Bearer user:(.+)$/.exec(header) : null;
      if (!match) return null;
      return {
        authUserId: match[1],
        profileId: `profile-${match[1]}`,
        organizationId: `org-${match[1]}`,
        role: "owner",
        email: null,
        displayName: match[1],
        tokenKind: "supabase",
      };
    },
    async activeEntitlement(organizationId) {
      return entitledOrganizations.includes(organizationId) ? { status: "active" } : null;
    },
  };
}

// Opens instantly and reports "stopped" when stopped or aborted, like Flux.
const fakeProvider = {
  id: "fake",
  async open(_options, onEvent) {
    const stopped = () => onEvent({ type: "status", status: "stopped" });
    return { sendAudio() {}, updateKeyterms() {}, stop: stopped, abort: stopped };
  },
};

async function startServer(t, { auth, transcription = {}, provider = fakeProvider, dailyUsage, serviceDailyUsage } = {}) {
  const server = Fastify();
  t.after(() => server.close());
  await server.register(websocket);
  registerTranscriptionRoutes(
    server,
    {
      allowedOrigins: [origin],
      localEntitlements: false,
      apiToken: "operator-secret",
      sessionSigningSecret: "test-session-signing-secret-at-least-32-bytes",
      transcription: {
        ...loadTranscriptionConfig({}),
        maxConcurrentStreams: 10,
        maxStreamsPerProfile: 2,
        ...transcription,
      },
      ...(dailyUsage ? { dailyUsage } : {}),
      ...(serviceDailyUsage ? { serviceDailyUsage } : {}),
    },
    auth,
    { provider },
  );
  await server.listen({ port: 0, host: "127.0.0.1" });
  const { port } = server.server.address();
  return `ws://127.0.0.1:${port}/transcription/ws`;
}

function connect(url, user) {
  const socket = new WebSocket(url, {
    headers: { origin, ...(user ? { authorization: `Bearer user:${user}` } : {}) },
  });
  const messages = [];
  const waiters = [];
  socket.on("message", (data) => {
    messages.push(JSON.parse(data.toString()));
    for (const waiter of [...waiters]) waiter();
  });
  const closed = new Promise((resolve) => {
    socket.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  socket.on("error", () => undefined);
  const nextMessage = (type) =>
    new Promise((resolve, reject) => {
      const check = () => {
        const index = messages.findIndex((message) => message.type === type);
        if (index < 0) return false;
        waiters.splice(waiters.indexOf(check), 1);
        resolve(messages.splice(index, 1)[0]);
        return true;
      };
      waiters.push(check);
      if (check()) return;
      closed.then(() => reject(new Error(`socket closed before ${type}`)));
    });
  const start = () => {
    const send = () => socket.send(JSON.stringify({ type: "transcription.start", sampleRate: 16000 }));
    if (socket.readyState === WebSocket.OPEN) send();
    else socket.once("open", send);
  };
  return { socket, closed, nextMessage, start, messages };
}

test("transcription sockets close with ACTIVE_ENTITLEMENT_REQUIRED for unentitled accounts", { timeout: 5_000 }, async (t) => {
  const url = await startServer(t, { auth: fakeAuth({ entitledOrganizations: ["org-paid"] }) });

  const anonymous = connect(url);
  assert.deepEqual(await anonymous.closed, { code: 1008, reason: "Airboard authentication required" });

  const fresh = connect(url, "fresh");
  fresh.start();
  assert.deepEqual(await fresh.closed, { code: 1008, reason: "ACTIVE_ENTITLEMENT_REQUIRED" });

  const paid = connect(url, "paid");
  paid.start();
  assert.equal((await paid.nextMessage("transcription.ready")).provider, "fake");
  paid.socket.close();
});

test("a failed authorization lookup closes with a retryable server code", { timeout: 5_000 }, async (t) => {
  const url = await startServer(t, { auth: fakeAuth({ failWith: new Error("PROFILE_LOOKUP_FAILED") }) });
  const client = connect(url, "paid");
  assert.deepEqual(await client.closed, { code: 1011, reason: "AUTHORIZATION_UNAVAILABLE" });
});

test("one account cannot hold more than its per-profile share of streams", { timeout: 5_000 }, async (t) => {
  const url = await startServer(t, {
    auth: fakeAuth({ entitledOrganizations: ["org-a", "org-b"] }),
  });
  const first = connect(url, "a");
  const second = connect(url, "a");
  first.start();
  second.start();
  await first.nextMessage("transcription.ready");
  await second.nextMessage("transcription.ready");

  const third = connect(url, "a");
  third.start();
  const refused = await third.nextMessage("transcription.error");
  assert.equal(refused.code, "TRANSCRIPTION_PROFILE_LIMIT");
  assert.equal(refused.fatal, true);

  // Other accounts still get the remaining global capacity.
  const other = connect(url, "b");
  other.start();
  await other.nextMessage("transcription.ready");

  // Closing a socket returns its slot to the account.
  first.socket.close();
  await first.closed;
  const retry = connect(url, "a");
  retry.start();
  await retry.nextMessage("transcription.ready");

  for (const client of [second, third, other, retry]) client.socket.close();
});

test("the global stream cap still answers with the capacity code", { timeout: 5_000 }, async (t) => {
  const url = await startServer(t, {
    auth: fakeAuth({ entitledOrganizations: ["org-a", "org-b"] }),
    transcription: { maxConcurrentStreams: 1 },
  });
  const holder = connect(url, "a");
  holder.start();
  await holder.nextMessage("transcription.ready");
  const blocked = connect(url, "b");
  blocked.start();
  assert.equal((await blocked.nextMessage("transcription.error")).code, "TRANSCRIPTION_CAPACITY_REACHED");
  holder.socket.close();
  blocked.socket.close();
});

test("a one-minute ticket opens the socket, so the sign-in token never goes in a URL", { timeout: 5_000 }, async (t) => {
  const url = await startServer(t, { auth: fakeAuth({ entitledOrganizations: ["org-paid"] }) });
  const api = url.replace("ws://", "http://").replace("/transcription/ws", "");
  const ticketFor = (user) =>
    fetch(`${api}/transcription/ticket`, {
      method: "POST",
      headers: user ? { authorization: `Bearer user:${user}` } : {},
    });

  // No ticket without a signed-in, entitled account.
  assert.equal((await ticketFor()).status, 401);
  const unentitled = await ticketFor("fresh");
  assert.equal(unentitled.status, 403);
  assert.equal((await unentitled.json()).error, "ACTIVE_ENTITLEMENT_REQUIRED");

  const issued = await (await ticketFor("paid")).json();
  assert.equal(issued.expiresInSeconds, 60);
  const withTicket = connect(`${url}?ticket=${encodeURIComponent(issued.ticket)}`);
  withTicket.start();
  assert.equal((await withTicket.nextMessage("transcription.ready")).provider, "fake");

  // A forged ticket is refused like a missing sign-in.
  const forged = connect(`${url}?ticket=forged.ticket`);
  assert.deepEqual(await forged.closed, { code: 1008, reason: "Airboard authentication required" });

  // Tickets still count against the account's stream share.
  const second = connect(`${url}?ticket=${encodeURIComponent((await (await ticketFor("paid")).json()).ticket)}`);
  second.start();
  await second.nextMessage("transcription.ready");
  const third = connect(`${url}?ticket=${encodeURIComponent((await (await ticketFor("paid")).json()).ticket)}`);
  third.start();
  assert.equal((await third.nextMessage("transcription.error")).code, "TRANSCRIPTION_PROFILE_LIMIT");
  for (const client of [withTicket, second, third]) client.socket.close();
});

test("repeated provider failures make later starts fail fast", { timeout: 5_000 }, async (t) => {
  let opens = 0;
  const downProvider = {
    id: "down",
    async open() {
      opens += 1;
      throw new Error("Deepgram unreachable");
    },
  };
  const url = await startServer(t, { auth: fakeAuth({ entitledOrganizations: ["org-a"] }), provider: downProvider });
  const startOnce = async () => {
    const client = connect(url, "a");
    client.start();
    const error = await client.nextMessage("transcription.error");
    client.socket.close();
    return error;
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal((await startOnce()).message, "Deepgram unreachable");
  }
  const fastFail = await startOnce();
  assert.equal(fastFail.code, "TRANSCRIPTION_PROVIDER_UNAVAILABLE");
  assert.match(fastFail.message, /Try again shortly/);
  assert.equal(opens, 3, "the provider is not dialled while the breaker is open");
});

test("a new start recovers once the provider is back and the cooldown has passed", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let down = true;
  let opens = 0;
  const provider = {
    id: "fake",
    async open(options, onEvent) {
      opens += 1;
      if (down) throw new Error("Deepgram unreachable");
      return fakeProvider.open(options, onEvent);
    },
  };
  const url = await startServer(t, { auth: fakeAuth({ entitledOrganizations: ["org-a"] }), provider });
  const refusedStart = async () => {
    const client = connect(url, "a");
    client.start();
    const error = await client.nextMessage("transcription.error");
    client.socket.close();
    return error.message;
  };
  for (let attempt = 0; attempt < 3; attempt += 1) await refusedStart();
  down = false;
  t.mock.timers.tick(29_000);
  assert.match(await refusedStart(), /Try again shortly/);
  assert.equal(opens, 3);

  t.mock.timers.tick(2_000);
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  assert.equal(opens, 4);
  client.socket.close();
});

test("an admin who turns voice off stops new voice tickets for the whole organization", { timeout: 5_000 }, async (t) => {
  const url = await startServer(t, {
    auth: fakeAuth({ entitledOrganizations: ["org-quiet", "org-loud"], voiceOffOrganizations: ["org-quiet"] }),
  });
  const api = url.replace("ws://", "http://").replace("/transcription/ws", "");
  const ticketFor = (user) =>
    fetch(`${api}/transcription/ticket`, { method: "POST", headers: { authorization: `Bearer user:${user}` } });

  const refused = await ticketFor("quiet");
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).error, "VOICE_DISABLED_BY_ADMIN");
  assert.equal((await ticketFor("loud")).status, 200);
});

// A provider whose every stream ("leg") is recorded: the audio it was sent,
// whether it was dropped, and a way to make it speak.
function recordingProvider({ failOpen = () => false, dropFrame = () => false, whenOpened = async () => {} } = {}) {
  const legs = [];
  return {
    legs,
    provider: {
      id: "fake",
      async open(options, onEvent) {
        if (failOpen(legs.length)) throw new Error("Deepgram unreachable");
        const leg = {
          options,
          frames: [],
          replayed: 0,
          keepAlives: 0,
          aborted: false,
          stopped: false,
          emit: onEvent,
        };
        legs.push(leg);
        await whenOpened(legs.length);
        const stopped = () => onEvent({ type: "status", status: "stopped" });
        return {
          sendAudio(frame, options) {
            if (dropFrame(frame)) return false;
            leg.frames.push(Buffer.from(frame));
            if (options?.replay) leg.replayed += 1;
          },
          updateKeyterms() {},
          keepAlive() {
            leg.keepAlives += 1;
          },
          stop() {
            leg.stopped = true;
            stopped();
          },
          abort() {
            leg.aborted = true;
            stopped();
          },
        };
      },
    },
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition, what) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    await delay(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}
// A PCM16 frame whose bytes all equal `fill`, so frames can be told apart.
const pcm = (fill, bytes = 2_560) => Buffer.alloc(bytes, fill);
const isPrimer = (frame) => frame.every((byte) => byte === 0);

test("a stream nearing its time limit hands over to a replacement on the same socket, replaying the turn in progress", { timeout: 5_000 }, async (t) => {
  const { legs, provider } = recordingProvider();
  // One stream for the account and for the instance: the overlap must not
  // need a second slot.
  const url = await startServer(t, {
    auth: fakeAuth({ entitledOrganizations: ["org-a"] }),
    provider,
    transcription: { maxConcurrentStreams: 1, maxStreamsPerProfile: 1, maxSessionMs: 400 },
  });
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  assert.equal(legs.length, 1);

  // A finished turn, then the start of the next one.
  client.socket.send(pcm(1));
  await until(() => legs[0].frames.some((frame) => frame[0] === 1), "the first frame");
  legs[0].emit({ type: "final", transcript: "Airo add a user", turnIndex: 0 });
  assert.equal((await client.nextMessage("transcription.final")).turnIndex, 0);

  // Keep talking through the limit, so the switch cannot wait for a pause.
  const talking = setInterval(() => client.socket.send(pcm(2)), 60);
  t.after(() => clearInterval(talking));
  await client.nextMessage("transcription.renewing");
  await until(() => legs.length === 2 && legs[0].aborted, "the handover");
  clearInterval(talking);

  // The replacement heard the unfinished turn again, from its start, and
  // never the finished one; the old leg was dropped, not asked to finish.
  const replayed = legs[1].frames;
  assert.ok(replayed.length > 0);
  assert.ok(replayed.every((frame) => frame[0] === 2), "only the turn in progress is replayed");
  assert.equal(legs[0].stopped, false);
  const sentToOld = legs[0].frames.filter((frame) => frame[0] === 2).length;
  assert.ok(replayed.length >= sentToOld, "every frame of the turn reaches the replacement");

  // New audio goes only to the replacement, and its turns keep counting up.
  const oldCount = legs[0].frames.length;
  client.socket.send(pcm(3));
  await until(() => legs[1].frames.some((frame) => frame[0] === 3), "audio on the replacement");
  assert.equal(legs[0].frames.length, oldCount);
  legs[1].emit({ type: "partial", transcript: "add a database", turnIndex: 0 });
  assert.equal((await client.nextMessage("transcription.partial")).turnIndex, 1);

  // The browser saw one unbroken stream.
  assert.equal(client.messages.some((message) => message.type === "transcription.error" || message.type === "transcription.stopped"), false);
  assert.equal(client.messages.filter((message) => message.type === "transcription.ready").length, 0);
  client.socket.close();
});

test("a turn re-heard by a replacement keeps its number, so the browser sees it finish", { timeout: 5_000 }, async (t) => {
  const { legs, provider } = recordingProvider();
  const url = await startServer(t, {
    auth: fakeAuth({ entitledOrganizations: ["org-a"] }),
    provider,
    transcription: { maxSessionMs: 400 },
  });
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  client.socket.send(pcm(1));
  await until(() => legs[0].frames.some((frame) => frame[0] === 1), "the first turn");
  legs[0].emit({ type: "final", transcript: "Airo add a user", turnIndex: 0 });
  const talking = setInterval(() => client.socket.send(pcm(2)), 40);
  t.after(() => clearInterval(talking));
  await until(() => legs[0].frames.some((frame) => frame[0] === 2), "the second turn");
  legs[0].emit({ type: "partial", transcript: "Airo add a data", turnIndex: 1 });
  assert.equal((await client.nextMessage("transcription.partial")).turnIndex, 1);
  await until(() => legs.length === 2 && legs[0].aborted, "the handover");

  // The replacement hears turn 1 again from its start, as its own turn 0.
  legs[1].emit({ type: "partial", transcript: "Airo add", turnIndex: 0 });
  assert.equal((await client.nextMessage("transcription.partial")).turnIndex, 1);

  // Replaced once more before the turn ends: still the same turn.
  await until(() => legs.length === 3 && legs[1].aborted, "the second handover");
  clearInterval(talking);
  legs[2].emit({ type: "final", transcript: "Airo add a database", turnIndex: 0 });
  assert.equal((await client.nextMessage("transcription.final")).turnIndex, 0, "the first turn's final");
  assert.equal((await client.nextMessage("transcription.final")).turnIndex, 1);
  legs[2].emit({ type: "partial", transcript: "Airo", turnIndex: 1 });
  assert.equal((await client.nextMessage("transcription.partial")).turnIndex, 2);
  client.socket.close();
});

test("a turn cut off by a silence keeps its number to itself when the stream reopens", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { legs, provider } = recordingProvider();
  const url = await startServer(t, { auth: fakeAuth({ entitledOrganizations: ["org-a"] }), provider });
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  client.socket.send(pcm(1));
  await until(() => legs[0].frames.some((frame) => frame[0] === 1), "audio");
  legs[0].emit({ type: "partial", transcript: "Airo add", turnIndex: 0 });
  t.mock.timers.tick(5_000);
  legs[0].emit({ type: "status", status: "stopped" });
  client.socket.send(pcm(2));
  await until(() => legs.length === 2 && legs[1].frames.length === 1, "the reopened stream");
  // None of turn 0 was replayed, so this is another turn.
  legs[1].emit({ type: "partial", transcript: "Airo undo", turnIndex: 0 });
  const numbers = [];
  for (let index = 0; index < 2; index += 1) numbers.push((await client.nextMessage("transcription.partial")).turnIndex);
  assert.deepEqual(numbers, [0, 1]);
  client.socket.close();
});

test("speech after a pause is a new turn even if the last one never got its final", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { legs, provider } = recordingProvider();
  const url = await startServer(t, {
    auth: fakeAuth({ entitledOrganizations: ["org-a"] }),
    provider,
    transcription: { maxSessionMs: 400 },
  });
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  client.socket.send(pcm(1));
  await until(() => legs[0].frames.some((frame) => frame[0] === 1), "the first turn");
  legs[0].emit({ type: "partial", transcript: "Airo add", turnIndex: 0 });
  assert.equal((await client.nextMessage("transcription.partial")).turnIndex, 0);
  t.mock.timers.tick(2_000);
  client.socket.send(pcm(2));
  await until(() => legs.length === 2 && legs[0].aborted, "the handover");
  assert.ok(legs[1].frames.every((frame) => frame[0] === 2), "only what followed the pause is replayed");
  legs[1].emit({ type: "partial", transcript: "Airo undo", turnIndex: 0 });
  assert.equal((await client.nextMessage("transcription.partial")).turnIndex, 1);
  client.socket.close();
});

test("audio held while a stream opens is sent as replay, and live audio is not", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let letOpen = () => {};
  const { legs, provider } = recordingProvider({
    whenOpened: (count) => (count === 2 ? new Promise((resolve) => { letOpen = resolve; }) : undefined),
  });
  const url = await startServer(t, { auth: fakeAuth({ entitledOrganizations: ["org-a"] }), provider });
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  t.mock.timers.tick(5_000);
  legs[0].emit({ type: "status", status: "stopped" });

  // Speech returns; the reopened stream takes a while.
  for (let frame = 0; frame < 20; frame += 1) client.socket.send(pcm(7));
  await until(() => legs.length === 2, "the reopening");
  await delay(30);
  letOpen();
  await until(() => legs[1].frames.length === 20, "the held audio");
  assert.equal(legs[1].replayed, 20);
  client.socket.send(pcm(8));
  await until(() => legs[1].frames.length === 21, "live audio");
  assert.equal(legs[1].replayed, 20);
  client.socket.close();
});

test("the browser is told where the last word ended, in audio it sent", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { legs, provider } = recordingProvider({ dropFrame: (frame) => frame[0] === 9 });
  const url = await startServer(t, { auth: fakeAuth({ entitledOrganizations: ["org-a"] }), provider });
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  const positions = async (leg, event) => {
    leg.emit({ type: "partial", transcript: "Airo", turnIndex: 0, ...event });
    const { lastWordEndMs, audioEndMs } = await client.nextMessage("transcription.partial");
    return { lastWordEndMs, audioEndMs };
  };
  const heard = async (leg, count) => until(() => leg.frames.length === count, `${count} frames`);

  // Each frame is 80 ms. The stream began with 100 ms of silence of our own.
  client.socket.send(pcm(1));
  client.socket.send(pcm(1));
  await heard(legs[0], 3);
  assert.deepEqual(await positions(legs[0], { lastWordEndMs: 200, audioEndMs: 260 }), { lastWordEndMs: 100, audioEndMs: 160 });
  // Inside our silence there is nothing of the browser's to point at.
  assert.deepEqual(await positions(legs[0], { lastWordEndMs: 90, audioEndMs: 100 }), { lastWordEndMs: undefined, audioEndMs: undefined });

  // A dropped frame was still sent by the browser: later positions shift by
  // it, and a word ending just before the gap stays before it.
  client.socket.send(pcm(9));
  client.socket.send(pcm(2));
  await heard(legs[0], 4);
  assert.deepEqual(await positions(legs[0], { lastWordEndMs: 260, audioEndMs: 340 }), { lastWordEndMs: 160, audioEndMs: 320 });
  // Never past the audio there is.
  assert.deepEqual(await positions(legs[0], { audioEndMs: 400 }), { lastWordEndMs: undefined, audioEndMs: 320 });

  // A reopened stream counts from zero again; the browser does not.
  t.mock.timers.tick(5_000);
  legs[0].emit({ type: "status", status: "stopped" });
  client.socket.send(pcm(3));
  await until(() => legs.length === 2 && legs[1].frames.length === 1, "the reopened stream");
  assert.deepEqual(await positions(legs[1], { lastWordEndMs: 40, audioEndMs: 80 }), { lastWordEndMs: 360, audioEndMs: 400 });

  legs[1].emit({ type: "final", transcript: "Airo undo", turnIndex: 0, trigger: "model" });
  const final = await client.nextMessage("transcription.final");
  assert.equal(final.trigger, "model");
  assert.equal("lastWordEndMs" in final, false);
  assert.equal("audioEndMs" in final, false);
  client.socket.close();
});

test("a word that ends exactly at a dropped frame is not moved past the gap by rounding", { timeout: 5_000 }, async (t) => {
  const { legs, provider } = recordingProvider({ dropFrame: (frame) => frame[0] === 9 });
  const url = await startServer(t, { auth: fakeAuth({ entitledOrganizations: ["org-a"] }), provider });
  const client = connect(url, "a");
  client.socket.once("open", () => client.socket.send(JSON.stringify({ type: "transcription.start", sampleRate: 24_000 })));
  await client.nextMessage("transcription.ready");
  // 40 ms frames after 100 ms of our own silence; 140 ms is not exact as a fraction of a second.
  const frame = (fill, ms = 40) => Buffer.alloc(ms * 48, fill);
  client.socket.send(frame(1));
  client.socket.send(frame(9, 400));
  client.socket.send(frame(2));
  await until(() => legs[0].frames.length === 3, "the audio");
  legs[0].emit({ type: "partial", transcript: "Airo", turnIndex: 0, lastWordEndMs: 140, audioEndMs: 180 });
  const partial = await client.nextMessage("transcription.partial");
  assert.equal(partial.lastWordEndMs, 40);
  assert.equal(partial.audioEndMs, 480);
  client.socket.close();
});

test("positions count from the first audio after ready, not from audio sent too early", { timeout: 5_000 }, async (t) => {
  let letOpen = () => {};
  const { legs, provider } = recordingProvider({ whenOpened: () => new Promise((resolve) => { letOpen = resolve; }) });
  const url = await startServer(t, { auth: fakeAuth({ entitledOrganizations: ["org-a"] }), provider });
  const client = connect(url, "a");
  client.start();
  await until(() => legs.length === 1, "the opening");
  client.socket.send(pcm(1));
  await delay(30);
  letOpen();
  await client.nextMessage("transcription.ready");
  client.socket.send(pcm(2));
  await until(() => legs[0].frames.length === 2, "both frames");
  legs[0].emit({ type: "partial", transcript: "Airo", turnIndex: 0, lastWordEndMs: 80, audioEndMs: 120 });
  const partial = await client.nextMessage("transcription.partial");
  assert.equal("lastWordEndMs" in partial, false);
  assert.equal(partial.audioEndMs, 40);
  client.socket.close();
});

test("replayed audio keeps the position it first had", { timeout: 5_000 }, async (t) => {
  const { legs, provider } = recordingProvider();
  const url = await startServer(t, {
    auth: fakeAuth({ entitledOrganizations: ["org-a"] }),
    provider,
    transcription: { maxSessionMs: 400 },
  });
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  client.socket.send(pcm(1));
  client.socket.send(pcm(1));
  await until(() => legs[0].frames.length === 3, "the first turn");
  legs[0].emit({ type: "final", transcript: "Airo undo", turnIndex: 0 });
  const talking = setInterval(() => client.socket.send(pcm(2)), 40);
  t.after(() => clearInterval(talking));
  await until(() => legs.length === 2 && legs[0].aborted, "the handover");
  clearInterval(talking);
  // The replacement's first 80 ms are the third 80 ms of the browser's audio.
  legs[1].emit({ type: "partial", transcript: "Airo", turnIndex: 0, lastWordEndMs: 50, audioEndMs: 80 });
  const partial = await client.nextMessage("transcription.partial");
  assert.equal(partial.lastWordEndMs, 210);
  assert.equal(partial.audioEndMs, 240);
  client.socket.close();
});

test("a replacement that is ready during a pause takes over at once", { timeout: 5_000 }, async (t) => {
  const { legs, provider } = recordingProvider();
  const url = await startServer(t, {
    auth: fakeAuth({ entitledOrganizations: ["org-a"] }),
    provider,
    transcription: { maxSessionMs: 2_000 },
  });
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  await client.nextMessage("transcription.renewing");
  await until(() => legs.length === 2 && legs[0].aborted, "the handover");
  // Nothing to replay, so the replacement gets a moment of silence instead.
  assert.ok(legs[1].frames.length === 1 && isPrimer(legs[1].frames[0]));
  client.socket.close();
});

test("when the replacement cannot open, the stream ends at its limit as before", { timeout: 5_000 }, async (t) => {
  const { legs, provider } = recordingProvider({ failOpen: (opened) => opened >= 1 });
  const url = await startServer(t, {
    auth: fakeAuth({ entitledOrganizations: ["org-a"] }),
    provider,
    transcription: { maxSessionMs: 200 },
  });
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  // Speech right up to the limit keeps the old leg in use until then.
  const talking = setInterval(() => client.socket.send(pcm(1)), 40);
  t.after(() => clearInterval(talking));
  const limit = await client.nextMessage("transcription.error");
  clearInterval(talking);
  assert.equal(limit.code, "TRANSCRIPTION_SESSION_LIMIT");
  assert.equal(limit.fatal, true);
  assert.equal((await client.nextMessage("transcription.stopped")).reason, "aborted");
  assert.equal(legs.length, 1);
  client.socket.close();
});

test("silence is not streamed: the provider is kept open with KeepAlive, and a stream it closes in silence reopens on speech", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { legs, provider } = recordingProvider();
  const url = await startServer(t, { auth: fakeAuth({ entitledOrganizations: ["org-a"] }), provider });
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");

  // No audio arrives during a silence: keep-alives hold the stream.
  t.mock.timers.tick(5_000);
  await until(() => legs[0].keepAlives >= 1, "a keep-alive");

  // The provider gives up on the silent stream anyway (its no-audio timeout):
  // the browser is not told, and nothing is lost.
  legs[0].emit({ type: "error", code: "NET-0001", message: "no audio", fatal: true });
  assert.equal(legs[0].aborted, true);
  await delay(30);
  assert.equal(client.messages.some((message) => message.type === "transcription.error" || message.type === "transcription.stopped"), false);

  // Speech reopens a provider stream and its first words reach it.
  client.socket.send(pcm(7));
  await until(() => legs.length === 2 && legs[1].frames.some((frame) => frame[0] === 7), "the reopened stream");
  legs[1].emit({ type: "final", transcript: "Airo add a queue", turnIndex: 0 });
  assert.equal((await client.nextMessage("transcription.final")).transcript, "Airo add a queue");
  client.socket.close();
});

test("a forgotten tab whose provider stream went dormant still reaches its limit, and its stream slots return", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { legs, provider } = recordingProvider();
  const url = await startServer(t, {
    auth: fakeAuth({ entitledOrganizations: ["org-a"] }),
    provider,
    transcription: { maxStreamsPerProfile: 1 },
  });
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");

  // The provider closes the silent leg; no leg time limit is left to fire.
  t.mock.timers.tick(5_000);
  legs[0].emit({ type: "error", code: "NET-0001", message: "no audio", fatal: true });
  assert.equal(legs[0].aborted, true);
  t.mock.timers.tick(10 * 60_000);
  await delay(300);
  assert.equal(client.messages.some((message) => message.type === "transcription.error"), false, "not before the quiet limit");

  // Twenty quiet minutes in, the stream reaches its limit like a leg would:
  // the browser's quiet-tab check runs on TRANSCRIPTION_SESSION_LIMIT.
  t.mock.timers.tick(10 * 60_000);
  const limit = await client.nextMessage("transcription.error");
  assert.equal(limit.code, "TRANSCRIPTION_SESSION_LIMIT");
  assert.equal(limit.fatal, true);
  assert.equal((await client.nextMessage("transcription.stopped")).reason, "aborted");
  assert.equal(legs.length, 1, "no provider stream was opened for it");

  // The account's only slot is free again, even with the old socket open.
  const next = connect(url, "a");
  next.start();
  await next.nextMessage("transcription.ready");
  client.socket.close();
  next.socket.close();
});

test("a replacement the provider closes before it takes over is never promoted", { timeout: 5_000 }, async (t) => {
  const { legs, provider } = recordingProvider();
  const url = await startServer(t, {
    auth: fakeAuth({ entitledOrganizations: ["org-a"] }),
    provider,
    transcription: { maxSessionMs: 600 },
  });
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  // Talking keeps the replacement on standby instead of taking over in a pause.
  const talking = setInterval(() => client.socket.send(pcm(1)), 40);
  t.after(() => clearInterval(talking));
  await client.nextMessage("transcription.renewing");
  await until(() => legs.length === 2, "the replacement");
  await delay(20);
  legs[1].emit({ type: "status", status: "stopped" });
  assert.equal(legs[1].aborted, true);

  // At the limit, the dead replacement is not made current: the stream ends,
  // so the browser reconnects instead of streaming into a closed leg.
  const limit = await client.nextMessage("transcription.error");
  clearInterval(talking);
  assert.equal(limit.code, "TRANSCRIPTION_SESSION_LIMIT");
  assert.equal(legs[0].aborted || legs[0].stopped, true);
  assert.equal(legs[1].frames.filter((frame) => frame[0] === 1).length, 0, "no speech went to the closed replacement");
  client.socket.close();
});

test("a provider close while audio is flowing still ends the stream, so the browser reconnects", { timeout: 5_000 }, async (t) => {
  const { legs, provider } = recordingProvider();
  const url = await startServer(t, { auth: fakeAuth({ entitledOrganizations: ["org-a"] }), provider });
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  client.socket.send(pcm(1));
  await until(() => legs[0].frames.some((frame) => frame[0] === 1), "audio");
  legs[0].emit({ type: "status", status: "stopped" });
  assert.equal((await client.nextMessage("transcription.stopped")).reason, "provider_closed");
  client.socket.close();
});

// A Supabase stand-in for the voice allowance: the charging RPCs, and the
// daily_usage / service_daily_usage rows the warnings read.
function meteredAuth({ users, rpc, usedSeconds, serviceUsedSeconds = () => 0 }) {
  const signedIn = fakeAuth({ entitledOrganizations: users.map((user) => `org-${user}`) });
  return {
    ...signedIn,
    client: {
      from(table) {
        if (table !== "daily_usage" && table !== "service_daily_usage") return signedIn.client.from(table);
        const query = {
          select: () => query,
          eq: () => query,
          maybeSingle: async () => ({
            data: { amount: table === "daily_usage" ? usedSeconds() : serviceUsedSeconds() },
            error: null,
          }),
        };
        return query;
      },
      async rpc(name, params) {
        if (name === "consume_rate_limit") return { data: true, error: null };
        return rpc(name, params);
      },
    },
  };
}

// Sends `seconds` of 16 kHz PCM16 in one-second frames, a second apart on the
// mocked clock so the per-second audio rate limit holds.
async function speak(t, client, seconds) {
  for (let second = 0; second < seconds; second += 1) {
    t.mock.timers.tick(1_001);
    client.socket.send(pcm(5, 32_000));
    await delay(5);
  }
}

test("voice is charged for audio sent, not open time, and stops when a person's minutes run out", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const charges = [];
  let blocksLeft = 2;
  const auth = meteredAuth({
    users: ["a"],
    usedSeconds: () => 0,
    async rpc(name, params) {
      charges.push({ name, ...params });
      if (blocksLeft <= 0) return { data: null, error: null };
      blocksLeft -= 1;
      return { data: 15, error: null };
    },
  });
  const { legs, provider } = recordingProvider();
  const url = await startServer(t, { auth, provider, dailyUsage: { airoCommands: 500, voiceSeconds: 600 } });

  // The first block is paid when the stream starts.
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  assert.deepEqual(charges, [
    { name: "consume_daily_usage", p_profile_id: "profile-a", p_metric: "voice_seconds", p_amount: 15, p_limit: 600 },
  ]);

  // An hour with the board open and nobody speaking costs nothing more.
  t.mock.timers.tick(60 * 60_000);
  await delay(20);
  assert.equal(charges.length, 1);

  // Speech uses the paid block, and the next is bought ahead of need.
  await speak(t, client, 8);
  await until(() => charges.length === 2, "the second block");
  // The third block is refused: the stream ends.
  await speak(t, client, 15);
  const limit = await client.nextMessage("transcription.error");
  assert.equal(limit.code, "DAILY_VOICE_LIMIT");
  assert.equal(limit.fatal, true);
  await client.nextMessage("transcription.stopped");
  assert.equal(charges.length, 3);
  // Nothing beyond the paid 30 seconds reached the provider.
  const sentSeconds = legs[0].frames.filter((frame) => !isPrimer(frame)).reduce((total, frame) => total + frame.length, 0) / 32_000;
  assert.ok(sentSeconds <= 30, `sent ${sentSeconds}s`);

  // A new stream is refused before the provider opens.
  client.start();
  const refused = await client.nextMessage("transcription.error");
  assert.equal(refused.code, "DAILY_VOICE_LIMIT");
  assert.match(refused.message, /midnight UTC/);
  assert.equal(legs.length, 1);
  client.socket.close();
});

test("voice stops for everyone when the service's daily minutes run out", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const calls = [];
  let serviceBlocksLeft = 2;
  const auth = meteredAuth({
    users: ["a", "b"],
    usedSeconds: () => 0,
    async rpc(name, params) {
      // Each person still has plenty of their own minutes.
      calls.push({ name, ...params });
      if (serviceBlocksLeft <= 0) return { data: "service_exhausted", error: null };
      serviceBlocksLeft -= 1;
      return { data: "allowed", error: null };
    },
  });
  const { legs, provider } = recordingProvider();
  const url = await startServer(t, {
    auth,
    provider,
    dailyUsage: { airoCommands: 500, voiceSeconds: 600 },
    serviceDailyUsage: { airoCommands: 500, voiceSeconds: 30 },
  });

  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  assert.deepEqual(calls, [{
    name: "consume_daily_usage_with_service_limit",
    p_profile_id: "profile-a",
    p_metric: "voice_seconds",
    p_amount: 15,
    p_limit: 600,
    p_service_limit: 30,
  }]);

  // The second block uses the service's last minutes; the third ends the stream.
  await speak(t, client, 23);
  const limit = await client.nextMessage("transcription.error");
  assert.equal(limit.code, "SERVICE_VOICE_LIMIT");
  assert.equal(limit.fatal, true);
  assert.match(limit.message, /everyone in the pilot/);
  await client.nextMessage("transcription.stopped");
  client.socket.close();

  // Someone else is refused before Deepgram is ever dialled.
  const other = connect(url, "b");
  other.start();
  assert.equal((await other.nextMessage("transcription.error")).code, "SERVICE_VOICE_LIMIT");
  assert.equal(legs.length, 1);
  assert.equal(other.messages.some((message) => message.type === "transcription.ready"), false);
  other.socket.close();
});

test("the browser is warned as today's voice minutes fall to 15 and to 5", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  // 20 minutes a day, 4 m 45 s used before this stream: each block charged
  // adds to what the warning reads.
  let used = 285 - 15;
  const auth = meteredAuth({
    users: ["a"],
    usedSeconds: () => used,
    async rpc() {
      used += 15;
      return { data: used, error: null };
    },
  });
  const url = await startServer(t, { auth, dailyUsage: { airoCommands: 500, voiceSeconds: 20 * 60 } });
  const client = connect(url, "a");
  client.start();
  await client.nextMessage("transcription.ready");
  // Nothing to say while more than 15 minutes are left.
  await delay(20);
  assert.equal(client.messages.some((message) => message.type === "transcription.allowance_warning"), false);

  used = 20 * 60 - 15 * 60 - 1;
  await speak(t, client, 8);
  const first = await client.nextMessage("transcription.allowance_warning");
  assert.deepEqual(
    { remainingMinutes: first.remainingMinutes, scope: first.scope },
    { remainingMinutes: 14, scope: "personal" },
  );
  assert.match(first.message, /About 14 minutes of Airo voice left today/);

  // Only once per threshold.
  await speak(t, client, 15);
  await delay(20);
  assert.equal(client.messages.some((message) => message.type === "transcription.allowance_warning"), false);

  used = 20 * 60 - 5 * 60 - 1;
  await speak(t, client, 15);
  const second = await client.nextMessage("transcription.allowance_warning");
  assert.equal(second.remainingMinutes, 4);
  client.socket.close();
});

test("the pilot-wide total warns when it is nearer than the person's own limit", { timeout: 5_000 }, async () => {
  const { createVoiceAllowanceReader, nextVoiceAllowanceWarning } = await import("../src/transcription/voiceAllowance.ts");
  const reads = [];
  const client = {
    from(table) {
      const query = {
        select: () => query,
        eq: (column, value) => { reads.push([table, column, value]); return query; },
        maybeSingle: async () => ({ data: table === "daily_usage" ? { amount: 60 } : { amount: 2_900 * 60 }, error: null }),
      };
      return query;
    },
  };
  const reader = createVoiceAllowanceReader(
    client,
    { airoCommands: 1, voiceSeconds: 240 * 60 },
    { airoCommands: 1, voiceSeconds: 3_000 * 60 },
  );
  const remaining = await reader.remaining("profile-a");
  assert.deepEqual(remaining, { seconds: 100 * 60, scope: "service" });
  assert.ok(reads.some(([table, column, value]) => table === "daily_usage" && column === "profile_id" && value === "profile-a"));

  const warned = new Set();
  assert.equal(nextVoiceAllowanceWarning(remaining, warned), null);
  // Falling straight past both thresholds sends one warning.
  const late = nextVoiceAllowanceWarning({ seconds: 200, scope: "service" }, warned);
  assert.equal(late.remainingMinutes, 3);
  assert.match(late.message, /everyone in the pilot/);
  assert.equal(nextVoiceAllowanceWarning({ seconds: 100, scope: "service" }, warned), null);
  // A failed read warns nobody.
  const broken = createVoiceAllowanceReader(
    { from: () => { throw new Error("db down"); } },
    { airoCommands: 1, voiceSeconds: 60 },
    undefined,
  );
  assert.equal(await broken.remaining("profile-a"), null);
});
