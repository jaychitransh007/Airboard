import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && context.parentURL) {
      const candidates = [
        new URL(`${specifier}.ts`, context.parentURL),
        ...(specifier.endsWith(".js")
          ? [new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL)]
          : []),
      ];
      for (const candidate of candidates) {
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const { createRecentKeys, registerSemanticIntentRoutes, semanticIntentTimeoutForTranscript } = await import(
  "../src/semanticIntent/routes.ts"
);
const { loadSemanticIntentConfig } = await import("../src/config.ts");

const origin = "https://airboard.test";
const closedContext = {
  selectionCount: 1,
  selected: [
    {
      label: "Planner",
      nodeType: "process",
      ordinal: 1,
      selected: true,
    },
  ],
  objects: [
    {
      label: "Golden Dataset",
      nodeType: "database",
      ordinal: 1,
      selected: false,
    },
    {
      label: "Historical Dataset",
      nodeType: "database",
      ordinal: 2,
      selected: false,
    },
    {
      label: "Planner",
      nodeType: "process",
      ordinal: 1,
      selected: true,
    },
  ],
  edges: [],
  projectGlossary: [
    { term: "Golden Dataset", nodeType: "database" },
    { term: "Historical Dataset", nodeType: "database" },
    { term: "Planner", nodeType: "process" },
  ],
  pointerAvailable: false,
};

function makeConfig() {
  return {
    allowedOrigins: [origin],
    sessionSigningSecret: "test-signing-secret",
    localEntitlements: true,
    rateLimits: { intentPerMinute: 100 },
    semanticIntent: {
      provider: "disabled",
      defaultModel: "gpt-5.6-terra",
      allowedModels: ["gpt-5.6-terra"],
      endpoint: "https://provider.invalid/v1/responses",
      reasoningEffort: "none",
      timeoutMs: 5_000,
      maxConcurrentRequests: 8,
      maxTranscriptCharacters: 500,
    },
  };
}

function requestBody(transcript, context = closedContext) {
  return {
    voiceTurnId: `voice-turn-${crypto.randomUUID()}`,
    transcript,
    parserIssue: "unknown_command",
    context,
  };
}

test("the semantic endpoint resolves exact and observed fan-in turns without an LLM", async (t) => {
  const server = Fastify();
  t.after(() => server.close());
  registerSemanticIntentRoutes(server, makeConfig());

  const transcripts = [
    "Planner gets additional context from Golden Dataset and Historical Dataset.",
    "Planner receives the additional context from the historical data and golden dataset.",
    "So this will accept the additional content from the schema data and another additional context from the historical dataset.",
  ];
  for (const transcript of transcripts) {
    const response = await server.inject({
      method: "POST",
      url: "/intent/resolve",
      headers: { origin },
      payload: requestBody(transcript),
    });
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json();
    assert.equal(result.provider, "airboard-deterministic");
    assert.equal(result.model, "existing-board-fan-in-v1");
    const expectedSources = transcript.includes(
      "historical data and golden dataset",
    )
      ? ["Historical Dataset", "Golden Dataset"]
      : ["Golden Dataset", "Historical Dataset"];
    assert.deepEqual(
      result.plan.actions.map((action) => ({
        type: action.type,
        from: action.from.label,
        to: action.to.label,
        label: action.label,
      })),
      expectedSources.map((from) => ({
        type: "connect",
        from,
        to: "Planner",
        label: "additional context",
      })),
    );
    assert.equal(
      result.plan.actions.some((action) => action.type === "create"),
      false,
    );
    assert.equal(result.metadata.usage, null);
  }
});

test("the semantic endpoint returns an explicit zero-cost no-change result", async (t) => {
  const server = Fastify();
  t.after(() => server.close());
  registerSemanticIntentRoutes(server, makeConfig());

  const satisfiedContext = {
    ...closedContext,
    selectionCount: 0,
    selected: [],
    objects: [
      ...closedContext.objects,
      {
        label: "Policy Store",
        nodeType: "database",
        ordinal: 3,
        selected: false,
      },
      {
        label: "Feature Service",
        nodeType: "service",
        ordinal: 1,
        selected: false,
      },
    ],
    edges: [
      {
        from: { label: "Historical Dataset", nodeType: "database", ordinal: 2 },
        to: { label: "Planner", nodeType: "process", ordinal: 1 },
        label: "additional context",
        occurrence: 1,
      },
      {
        from: { label: "Golden Dataset", nodeType: "database", ordinal: 1 },
        to: { label: "Planner", nodeType: "process", ordinal: 1 },
        label: "additional context",
        occurrence: 1,
      },
    ],
  };
  const response = await server.inject({
    method: "POST",
    url: "/intent/resolve",
    headers: { origin },
    payload: requestBody(
      "Planner receives the additional context from the historical data and golden dataset.",
      satisfiedContext,
    ),
  });
  assert.equal(response.statusCode, 200, response.body);
  const result = response.json();
  assert.deepEqual(
    {
      outcome: result.outcome,
      plan: result.plan,
      provider: result.provider,
      model: result.model,
      usage: result.metadata.usage,
    },
    {
      outcome: "already_satisfied",
      plan: null,
      provider: "airboard-deterministic",
      model: "existing-board-fan-in-v1",
      usage: null,
    },
  );
});

test("the deterministic endpoint rule fails closed when the repair is not unique", async (t) => {
  const server = Fastify();
  t.after(() => server.close());
  registerSemanticIntentRoutes(server, makeConfig());

  const ambiguousContext = {
    ...closedContext,
    selectionCount: 0,
    selected: [],
  };
  const ambiguous = await server.inject({
    method: "POST",
    url: "/intent/resolve",
    headers: { origin },
    payload: requestBody(
      "So this will accept the additional content from the schema data and another additional context from the historical dataset.",
      ambiguousContext,
    ),
  });
  assert.equal(ambiguous.statusCode, 503);
  assert.equal(ambiguous.json().error, "SEMANTIC_INTENT_UNAVAILABLE");

  const unrelated = await server.inject({
    method: "POST",
    url: "/intent/resolve",
    headers: { origin },
    payload: requestBody("Please tell me the weather."),
  });
  assert.equal(unrelated.statusCode, 503);
  assert.equal(unrelated.json().error, "SEMANTIC_INTENT_UNAVAILABLE");

  const malformed = await server.inject({
    method: "POST",
    url: "/intent/resolve",
    headers: { origin },
    payload: requestBody(" "),
  });
  assert.equal(malformed.statusCode, 400);
  assert.equal(malformed.json().error, "INVALID_TRANSCRIPT");
});

function fakeAuth({ entitledOrganizations = [] } = {}) {
  const calls = { authenticate: 0, entitlement: [] };
  return {
    calls,
    async authenticate(request) {
      calls.authenticate += 1;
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
      calls.entitlement.push(organizationId);
      return entitledOrganizations.includes(organizationId)
        ? { status: "trialing" }
        : null;
    },
  };
}

function productionConfig(overrides = {}) {
  return {
    ...makeConfig(),
    localEntitlements: false,
    apiToken: "operator-secret",
    trustedProxyHops: 1,
    ...overrides,
  };
}

const fanInTranscript =
  "Planner gets additional context from Golden Dataset and Historical Dataset.";

test("intent resolution requires an active entitlement for signed-in callers", async (t) => {
  const server = Fastify();
  t.after(() => server.close());
  const auth = fakeAuth({ entitledOrganizations: ["org-paid"] });
  registerSemanticIntentRoutes(server, productionConfig(), undefined, auth);

  const anonymous = await server.inject({
    method: "POST",
    url: "/intent/resolve",
    headers: { origin },
    payload: requestBody(fanInTranscript),
  });
  assert.equal(anonymous.statusCode, 401);
  assert.equal(anonymous.json().error, "AUTH_REQUIRED");

  // A freshly provisioned magic-link account has no active entitlement.
  const unentitled = await server.inject({
    method: "POST",
    url: "/intent/resolve",
    headers: { origin, authorization: "Bearer user:fresh" },
    payload: requestBody(fanInTranscript),
  });
  assert.equal(unentitled.statusCode, 402);
  assert.deepEqual(unentitled.json(), { error: "ACTIVE_ENTITLEMENT_REQUIRED" });
  assert.deepEqual(auth.calls.entitlement, ["org-fresh"]);

  const entitled = await server.inject({
    method: "POST",
    url: "/intent/resolve",
    headers: { origin, authorization: "Bearer user:paid" },
    payload: requestBody(fanInTranscript),
  });
  assert.equal(entitled.statusCode, 200, entitled.body);

  // The operator token is trusted infrastructure and skips account checks.
  const callsBefore = auth.calls.authenticate;
  const operator = await server.inject({
    method: "POST",
    url: "/intent/resolve",
    headers: { origin, authorization: "Bearer operator-secret" },
    payload: requestBody(fanInTranscript),
  });
  assert.equal(operator.statusCode, 200, operator.body);
  assert.equal(auth.calls.authenticate, callsBefore);
});

test("local entitlements keep intent resolution open without an entitlement lookup", async (t) => {
  const server = Fastify();
  t.after(() => server.close());
  const auth = fakeAuth();
  registerSemanticIntentRoutes(server, productionConfig({ localEntitlements: true }), undefined, auth);
  const response = await server.inject({
    method: "POST",
    url: "/intent/resolve",
    headers: { origin, authorization: "Bearer user:local" },
    payload: requestBody(fanInTranscript),
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(auth.calls.entitlement, []);
});

test("intent rate limits follow the profile, not a spoofable forwarded address", async (t) => {
  const server = Fastify();
  t.after(() => server.close());
  const auth = fakeAuth({ entitledOrganizations: ["org-a", "org-b"] });
  registerSemanticIntentRoutes(
    server,
    productionConfig({ rateLimits: { intentPerMinute: 1 } }),
    undefined,
    auth,
  );
  const send = (user, forwardedFor) =>
    server.inject({
      method: "POST",
      url: "/intent/resolve",
      headers: { origin, authorization: `Bearer user:${user}`, "x-forwarded-for": forwardedFor },
      payload: requestBody(fanInTranscript),
    });

  assert.equal((await send("a", "1.1.1.1, 9.9.9.9")).statusCode, 200);
  // Rotating the client-controlled first entry does not reset the budget.
  const rotated = await send("a", "2.2.2.2, 9.9.9.9");
  assert.equal(rotated.statusCode, 429);
  assert.equal(rotated.json().error, "RATE_LIMITED");
  // A different account behind the same address keeps its own budget.
  assert.equal((await send("b", "1.1.1.1, 9.9.9.9")).statusCode, 200);
});

test("a provider outage trips the breaker so later commands fail fast", async (t) => {
  const { createServer } = await import("node:http");
  let providerCalls = 0;
  const provider = createServer((_request, response) => {
    providerCalls += 1;
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "server_error" } }));
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());

  const server = Fastify();
  t.after(() => server.close());
  const config = makeConfig();
  registerSemanticIntentRoutes(server, {
    ...config,
    semanticIntent: {
      ...config.semanticIntent,
      provider: "openai",
      apiKey: "test-key",
      endpoint: `http://127.0.0.1:${provider.address().port}/v1/responses`,
    },
  });
  const send = () =>
    server.inject({
      method: "POST",
      url: "/intent/resolve",
      headers: { origin },
      payload: requestBody("make the planner talk to the dataset"),
    });

  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal((await send()).json().error, "SEMANTIC_INTENT_PROVIDER_UNAVAILABLE");
  }
  assert.equal(providerCalls, 3);

  const fastFail = await send();
  assert.equal(fastFail.statusCode, 503);
  // A cool-down is temporary, so it is not reported as "not configured".
  assert.equal(fastFail.json().error, "SEMANTIC_INTENT_COOLING_DOWN");
  assert.ok(fastFail.json().retryAfterMs > 0);
  assert.ok(Number(fastFail.headers["retry-after"]) > 0);
  assert.equal(providerCalls, 3, "the provider is not called while the breaker is open");
});

test("a person's daily Airo allowance is checked before the model is called", async (t) => {
  const { createServer } = await import("node:http");
  let providerCalls = 0;
  const provider = createServer((_request, response) => {
    providerCalls += 1;
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "server_error" } }));
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());

  const charges = [];
  const rateCounts = [];
  let remaining = 1;
  let failCount = false;
  const auth = {
    ...fakeAuth({ entitledOrganizations: ["org-a", "org-b"] }),
    client: {
      async rpc(name, params) {
        // The shared per-minute limit is counted separately from the allowance.
        if (name === "consume_rate_limit") {
          rateCounts.push(params);
          return { data: true, error: null };
        }
        // The service-wide total is covered by its own test.
        if (name === "consume_service_daily_usage") return { data: 1, error: null };
        charges.push({ name, ...params });
        if (failCount) return { data: null, error: { message: "database unavailable" } };
        if (remaining <= 0) return { data: null, error: null };
        remaining -= 1;
        return { data: 1, error: null };
      },
    },
  };
  const server = Fastify();
  t.after(() => server.close());
  const config = productionConfig();
  registerSemanticIntentRoutes(server, {
    ...config,
    dailyUsage: { airoCommands: 300, voiceSeconds: 600 },
    semanticIntent: {
      ...config.semanticIntent,
      provider: "openai",
      apiKey: "test-key",
      endpoint: `http://127.0.0.1:${provider.address().port}/v1/responses`,
    },
  }, undefined, auth);
  const send = (transcript, person = "a") =>
    server.inject({
      method: "POST",
      url: "/intent/resolve",
      headers: { origin, authorization: `Bearer user:${person}` },
      payload: requestBody(transcript),
    });

  // Built-in answers cost nothing.
  assert.equal((await send(fanInTranscript)).statusCode, 200);
  assert.equal(charges.length, 0);
  // Every request is counted against the shared per-minute limit, by a hash
  // of the caller rather than its profile id.
  assert.equal(rateCounts.length, 1);
  assert.equal(rateCounts[0].p_bucket, "intent");
  assert.match(rateCounts[0].p_key_hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(rateCounts[0]).includes("profile-a"));

  // The first model call is charged and reaches the model.
  assert.equal((await send("make the planner talk to the dataset")).json().error, "SEMANTIC_INTENT_PROVIDER_UNAVAILABLE");
  assert.deepEqual(charges[0], {
    name: "consume_daily_usage",
    p_profile_id: "profile-a",
    p_metric: "airo_commands",
    p_amount: 1,
    p_limit: 300,
  });
  assert.equal(providerCalls, 1);

  // With the allowance used up, the model is not called.
  const exhausted = await send("make the planner talk to the dataset");
  assert.equal(exhausted.statusCode, 429);
  assert.equal(exhausted.json().error, "DAILY_AIRO_LIMIT");
  assert.equal(providerCalls, 1);

  // If the count itself fails, commands still go through, counted here
  // (test/dailyUsage.test.mjs covers how far), but not for someone who had
  // already used theirs up.
  failCount = true;
  assert.equal((await send("make the planner talk to the dataset")).json().error, "DAILY_AIRO_LIMIT");
  assert.equal((await send("make the planner talk to the dataset", "b")).json().error, "SEMANTIC_INTENT_PROVIDER_UNAVAILABLE");
  assert.equal(providerCalls, 2);
});

test("after an outage, a refused person doesn't use up the one call that tries the model again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-25T12:00:00Z") });
  const { createServer } = await import("node:http");
  let providerCalls = 0;
  const provider = createServer((_request, response) => {
    providerCalls += 1;
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "server_error" } }));
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());
  const auth = {
    ...fakeAuth({ entitledOrganizations: ["org-a", "org-b"] }),
    client: {
      rpc: async (name, params) => name === "consume_rate_limit"
        ? { data: true, error: null }
        : { data: params.p_profile_id === "profile-b" ? null : 1, error: null },
    },
  };
  const server = Fastify();
  t.after(() => server.close());
  const config = productionConfig();
  registerSemanticIntentRoutes(server, {
    ...config,
    dailyUsage: { airoCommands: 300, voiceSeconds: 600 },
    semanticIntent: {
      ...config.semanticIntent,
      provider: "openai",
      apiKey: "test-key",
      endpoint: `http://127.0.0.1:${provider.address().port}/v1/responses`,
    },
  }, undefined, auth);
  const send = async (person) => (await server.inject({
    method: "POST",
    url: "/intent/resolve",
    headers: { origin, authorization: `Bearer user:${person}` },
    payload: requestBody("make the planner talk to the dataset"),
  })).json().error;

  for (let attempt = 0; attempt < 3; attempt += 1) await send("a");
  assert.equal(await send("a"), "SEMANTIC_INTENT_COOLING_DOWN");
  assert.equal(providerCalls, 3);
  t.mock.timers.tick(31_000);
  assert.equal(await send("b"), "DAILY_AIRO_LIMIT");
  assert.equal(await send("a"), "SEMANTIC_INTENT_PROVIDER_UNAVAILABLE", "tries the model again");
  assert.equal(providerCalls, 4);
});

test("every call to the model is charged, whatever turn it names", async (t) => {
  const { createServer } = await import("node:http");
  let answer = "refuse";
  let providerCalls = 0;
  const provider = createServer((_request, response) => {
    providerCalls += 1;
    if (answer === "drop") return response.destroy();
    // Not a plan: the model ran, so the call was billed, but it answered nothing useful.
    response.writeHead(answer === "refuse" ? 500 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(answer === "refuse" ? { error: { code: "server_error" } } : { id: "resp_1", output: [] }));
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());
  const charges = [];
  const auth = {
    ...fakeAuth({ entitledOrganizations: ["org-a"] }),
    client: {
      async rpc(name, params) {
        if (name === "consume_rate_limit") return { data: true, error: null };
        if (name === "consume_service_daily_usage") return { data: 1, error: null };
        charges.push(params);
        return { data: 1, error: null };
      },
    },
  };
  const config = productionConfig();
  const newServer = () => {
    const server = Fastify();
    t.after(() => server.close());
    registerSemanticIntentRoutes(server, {
      ...config,
      dailyUsage: { airoCommands: 300, voiceSeconds: 600 },
      semanticIntent: {
        ...config.semanticIntent,
        provider: "openai",
        apiKey: "test-key",
        endpoint: `http://127.0.0.1:${provider.address().port}/v1/responses`,
      },
    }, undefined, auth);
    return server;
  };
  let server = newServer();
  const turn = requestBody("make the planner talk to the dataset");
  const send = (payload) =>
    server.inject({
      method: "POST",
      url: "/intent/resolve",
      headers: { origin, authorization: "Bearer user:a" },
      payload,
    });

  // The provider refused it, so it billed nothing: the app's one retry of
  // that turn is not charged, and the next one is.
  await send(turn);
  assert.equal(charges.length, 1);
  await send(turn);
  assert.equal(providerCalls, 2);
  assert.equal(charges.length, 1, "the refused call's charge carries over once");
  // That retry was refused too, so its charge still bought nothing.
  answer = "useless";
  await send(turn);
  assert.equal(charges.length, 1);
  assert.equal(providerCalls, 3);
  // Now the model has run on it. The same turn's name buys nothing more.
  for (let call = 2; call <= 5; call += 1) {
    await send(turn);
    assert.equal(charges.length, call, "a turn is not free once charged");
  }

  // Another turn can't use a refused turn's charge.
  server = newServer();
  charges.length = 0;
  answer = "refuse";
  await send(turn);
  await send(requestBody("make the planner talk to the dataset"));
  assert.equal(charges.length, 2);

  // A dropped connection doesn't say whether the model ran, so it is spent.
  server = newServer();
  charges.length = 0;
  answer = "drop";
  await send(turn);
  await send(turn);
  assert.equal(charges.length, 2);
});

test("calls sharing one turn at the same moment are each charged", async (t) => {
  const { createServer } = await import("node:http");
  const provider = createServer((_request, response) => {
    setTimeout(() => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: "resp_1", output: [] }));
    }, 20);
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());
  let charges = 0;
  const auth = {
    ...fakeAuth({ entitledOrganizations: ["org-a"] }),
    client: {
      async rpc(name) {
        if (name === "consume_rate_limit") return { data: true, error: null };
        if (name !== "consume_service_daily_usage") charges += 1;
        return { data: 1, error: null };
      },
    },
  };
  const server = Fastify();
  t.after(() => server.close());
  const config = productionConfig();
  registerSemanticIntentRoutes(server, {
    ...config,
    dailyUsage: { airoCommands: 300, voiceSeconds: 600 },
    semanticIntent: {
      ...config.semanticIntent,
      provider: "openai",
      apiKey: "test-key",
      endpoint: `http://127.0.0.1:${provider.address().port}/v1/responses`,
    },
  }, undefined, auth);
  const turn = requestBody("make the planner talk to the dataset");
  await Promise.all(Array.from({ length: 3 }, () => server.inject({
    method: "POST",
    url: "/intent/resolve",
    headers: { origin, authorization: "Bearer user:a" },
    payload: turn,
  })));
  assert.equal(charges, 3);
});

test("recent keys expire after their window and stay bounded", () => {
  let now = 0;
  const keys = createRecentKeys(1_000, 2, () => now);
  keys.remember("a");
  assert.equal(keys.has("a"), true);
  now = 1_001;
  assert.equal(keys.has("a"), false);
  keys.remember("b");
  keys.remember("c");
  keys.remember("d");
  assert.equal(keys.has("b"), false, "the oldest key is dropped past the limit");
  assert.equal(keys.has("c"), true);
  assert.equal(keys.has("d"), true);
  assert.equal(keys.take("c"), true, "a taken key was there");
  assert.equal(keys.take("c"), false, "and is there only once");
  now = 3_000;
  assert.equal(keys.take("d"), false, "an expired key can't be taken");
});

test("the service's daily Airo total stops every account once reached, and refused people never count against it", async (t) => {
  const { createServer } = await import("node:http");
  let providerCalls = 0;
  const provider = createServer((_request, response) => {
    providerCalls += 1;
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "server_error" } }));
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());

  // Mirrors consume_daily_usage_with_service_limit: both totals or neither.
  const calls = [];
  let serviceLeft = 2;
  const personalLeft = new Map([["profile-a", 1], ["profile-b", 5]]);
  const auth = {
    ...fakeAuth({ entitledOrganizations: ["org-a", "org-b"] }),
    client: {
      async rpc(name, params) {
        if (name === "consume_rate_limit") return { data: true, error: null };
        calls.push({ name, ...params });
        const left = personalLeft.get(params.p_profile_id) ?? 0;
        if (left <= 0) return { data: "exhausted", error: null };
        if (serviceLeft <= 0) return { data: "service_exhausted", error: null };
        personalLeft.set(params.p_profile_id, left - 1);
        serviceLeft -= 1;
        return { data: "allowed", error: null };
      },
    },
  };
  const server = Fastify();
  t.after(() => server.close());
  const config = productionConfig();
  const semanticIntent = {
    ...config.semanticIntent,
    provider: "openai",
    apiKey: "test-key",
    endpoint: `http://127.0.0.1:${provider.address().port}/v1/responses`,
  };
  registerSemanticIntentRoutes(server, {
    ...config,
    dailyUsage: { airoCommands: 300, voiceSeconds: 600 },
    serviceDailyUsage: { airoCommands: 2, voiceSeconds: 600 },
    semanticIntent,
  }, undefined, auth);
  const send = (user, target = server) =>
    target.inject({
      method: "POST",
      url: "/intent/resolve",
      headers: { origin, authorization: `Bearer user:${user}` },
      payload: requestBody("make the planner talk to the dataset"),
    });

  // a's one command counts; a's refused ones don't touch the service total.
  assert.equal((await send("a")).json().error, "SEMANTIC_INTENT_PROVIDER_UNAVAILABLE");
  assert.deepEqual(calls[0], {
    name: "consume_daily_usage_with_service_limit",
    p_profile_id: "profile-a",
    p_metric: "airo_commands",
    p_amount: 1,
    p_limit: 300,
    p_service_limit: 2,
  });
  for (let attempt = 0; attempt < 3; attempt += 1) assert.equal((await send("a")).json().error, "DAILY_AIRO_LIMIT");
  assert.equal(serviceLeft, 1);

  // b takes the last command of the day; after that nobody reaches the model,
  // and b keeps the rest of b's own allowance.
  assert.equal((await send("b")).json().error, "SEMANTIC_INTENT_PROVIDER_UNAVAILABLE");
  const refused = await send("b");
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.json().error, "SERVICE_AIRO_LIMIT");
  assert.match(refused.json().message, /everyone in the pilot/);
  assert.equal(personalLeft.get("profile-b"), 4);
  assert.equal(providerCalls, 2);

  // A request refused as busy charges nothing.
  const busy = Fastify();
  t.after(() => busy.close());
  registerSemanticIntentRoutes(busy, {
    ...config,
    dailyUsage: { airoCommands: 300, voiceSeconds: 600 },
    serviceDailyUsage: { airoCommands: 2, voiceSeconds: 600 },
    semanticIntent: { ...semanticIntent, maxConcurrentRequests: 0 },
  }, undefined, auth);
  const before = calls.length;
  assert.equal((await send("b", busy)).json().error, "SEMANTIC_INTENT_CAPACITY_REACHED");
  assert.equal(calls.length, before);
});

test("long narrations get a longer planning budget and fit the transcript limit", () => {
  assert.equal(semanticIntentTimeoutForTranscript(5_000, 80), 5_000, "a short command keeps the base budget");
  assert.equal(semanticIntentTimeoutForTranscript(5_000, 1_000), 5_000 + 760 * 9);
  assert.equal(semanticIntentTimeoutForTranscript(5_000, 2_000), 20_000, "capped at 20 s");
  assert.equal(semanticIntentTimeoutForTranscript(30_000, 2_000), 30_000, "a larger configured budget wins");
  assert.equal(loadSemanticIntentConfig({ OPENAI_API_KEY: "k" }).maxTranscriptCharacters, 2_000);
});

test("the rate limit and the entitlement are looked up together, and a rate limit is reported first", async (t) => {
  let entitlementCalled;
  const entitlementSeen = new Promise((resolve) => {
    entitlementCalled = resolve;
  });
  const base = fakeAuth({ entitledOrganizations: ["org-paid"] });
  const auth = {
    ...base,
    async activeEntitlement(organizationId) {
      entitlementCalled();
      return base.activeEntitlement(organizationId);
    },
    client: {
      async rpc(name) {
        if (name !== "consume_rate_limit") return { data: 1, error: null };
        // Finishes only once the entitlement lookup has started, so a
        // sequential check would stall here until the test times out.
        const started = await Promise.race([
          entitlementSeen.then(() => true),
          new Promise((resolve) => setTimeout(() => resolve(false), 2_000)),
        ]);
        overlapped.push(started);
        return { data: rateAllowed, error: null };
      },
    },
  };
  let rateAllowed = true;
  // The limiter swallows its own errors, so the overlap is checked here.
  const overlapped = [];
  const server = Fastify();
  t.after(() => server.close());
  registerSemanticIntentRoutes(server, productionConfig(), undefined, auth);
  const send = (user) =>
    server.inject({
      method: "POST",
      url: "/intent/resolve",
      headers: { origin, authorization: `Bearer user:${user}` },
      payload: requestBody(fanInTranscript),
    });

  assert.equal((await send("paid")).statusCode, 200);
  const unentitled = await send("fresh");
  assert.equal(unentitled.statusCode, 402);
  assert.deepEqual(unentitled.json(), { error: "ACTIVE_ENTITLEMENT_REQUIRED" });

  // Rate-limited and not entitled: the rate limit wins, as before.
  rateAllowed = false;
  const both = await send("fresh");
  assert.equal(both.statusCode, 429);
  assert.equal(both.json().error, "RATE_LIMITED");
  assert.deepEqual(overlapped, [true, true, true], "the entitlement lookup starts while the rate limit is counted");
});

test("a seen entitlement is reused, a missing one is looked up again, and a 429 never waits for the lookup", async (t) => {
  const base = fakeAuth({ entitledOrganizations: ["org-paid"] });
  let slowEntitlement = false;
  const auth = {
    ...base,
    async activeEntitlement(organizationId) {
      if (slowEntitlement) await new Promise((resolve) => setTimeout(resolve, 3_000));
      return base.activeEntitlement(organizationId);
    },
    client: {
      async rpc(name) {
        return { data: name === "consume_rate_limit" ? rateAllowed : 1, error: null };
      },
    },
  };
  let rateAllowed = true;
  const server = Fastify();
  t.after(() => server.close());
  registerSemanticIntentRoutes(server, productionConfig(), undefined, auth);
  const send = (user) =>
    server.inject({
      method: "POST",
      url: "/intent/resolve",
      headers: { origin, authorization: `Bearer user:${user}` },
      payload: requestBody(fanInTranscript),
    });

  assert.equal((await send("paid")).statusCode, 200);
  assert.equal((await send("paid")).statusCode, 200);
  assert.deepEqual(base.calls.entitlement, ["org-paid"], "the second request trusts the seen entitlement");
  assert.equal((await send("fresh")).statusCode, 402);
  assert.equal((await send("fresh")).statusCode, 402);
  assert.deepEqual(base.calls.entitlement, ["org-paid", "org-fresh", "org-fresh"], "no entitlement is never cached");

  rateAllowed = false;
  slowEntitlement = true;
  const startedAt = Date.now();
  const limited = await send("other");
  assert.equal(limited.statusCode, 429);
  assert.ok(Date.now() - startedAt < 1_500, "the refusal does not wait for the entitlement lookup");
});

test("a streamed planner answer keeps the browser's wire shape, and a server error inside the stream still trips the breaker", async (t) => {
  const { createServer } = await import("node:http");
  const { AIRBOARD_SEMANTIC_PLAN_TOOL_NAME, AIRBOARD_SEMANTIC_PLAN_CONTRACT_VERSION } = await import(
    "@airboard/core/semantic-plan"
  );
  const plan = {
    version: AIRBOARD_SEMANTIC_PLAN_CONTRACT_VERSION,
    status: "resolved",
    issueCode: "none",
    clarificationQuestion: null,
    missingSlots: [],
    actions: [
      { type: "create", nodeType: "database", label: "Orders", handle: "orders", placement: { kind: "auto" } },
    ],
  };
  const item = {
    id: "fc_1",
    type: "function_call",
    status: "completed",
    name: AIRBOARD_SEMANTIC_PLAN_TOOL_NAME,
    call_id: "call_1",
    arguments: JSON.stringify(plan),
  };
  const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  let mode = "ok";
  let providerCalls = 0;
  const requestBodies = [];
  const provider = createServer((request, response) => {
    providerCalls += 1;
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      requestBodies.push(JSON.parse(raw));
      response.writeHead(200, { "content-type": "text/event-stream", "x-request-id": "req_route_stream" });
      response.write(event("response.created", { response: { id: "resp_route", status: "in_progress" } }));
      if (mode === "fail") {
        response.end(event("response.failed", { response: { status: "failed", error: { code: "server_error" } } }));
        return;
      }
      response.write(event("response.output_item.added", { output_index: 0, item: { ...item, arguments: "", status: "in_progress" } }));
      response.write(event("response.output_item.done", { output_index: 0, item }));
      response.end(
        event("response.completed", {
          response: {
            id: "resp_route",
            status: "completed",
            output: [item],
            usage: {
              input_tokens: 100,
              input_tokens_details: { cached_tokens: 90 },
              output_tokens: 10,
              output_tokens_details: { reasoning_tokens: 0 },
              total_tokens: 110,
            },
          },
        }),
      );
    });
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => provider.close());

  const server = Fastify();
  t.after(() => server.close());
  const config = makeConfig();
  registerSemanticIntentRoutes(server, {
    ...config,
    semanticIntent: {
      ...config.semanticIntent,
      provider: "openai",
      apiKey: "test-key",
      stream: true,
      endpoint: `http://127.0.0.1:${provider.address().port}/v1/responses`,
    },
  });
  const send = () =>
    server.inject({
      method: "POST",
      url: "/intent/resolve",
      headers: { origin },
      payload: requestBody("make the planner talk to the dataset"),
    });

  const ok = await send();
  assert.equal(ok.statusCode, 200, ok.body);
  const body = ok.json();
  assert.deepEqual(Object.keys(body).sort(), ["metadata", "model", "plan", "provider"]);
  assert.deepEqual(body.plan, plan);
  // Exactly the keys the browser checks; the stream timings stay in the server log.
  assert.deepEqual(Object.keys(body.metadata).sort(), [
    "clientRequestId",
    "providerProcessingMs",
    "providerRequestId",
    "responseId",
    "responseModel",
    "totalLatencyMs",
    "usage",
  ]);
  assert.ok(
    body.metadata.usage === null ||
      JSON.stringify(Object.keys(body.metadata.usage).sort()) ===
        JSON.stringify(["inputTokens", "outputTokens", "totalTokens"]),
  );
  assert.equal(requestBodies[0].stream, true);

  mode = "fail";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal((await send()).json().error, "SEMANTIC_INTENT_PROVIDER_UNAVAILABLE");
  }
  assert.equal(providerCalls, 4);
  const fastFail = await send();
  assert.equal(fastFail.statusCode, 503);
  assert.equal(fastFail.json().error, "SEMANTIC_INTENT_COOLING_DOWN");
  assert.equal(providerCalls, 4);
});
