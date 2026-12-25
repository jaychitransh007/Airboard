import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

// The API's sources import each other without extensions.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && context.parentURL) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
    }
    return nextResolve(specifier, context);
  },
});

const { createDailyUsage } = await import("../src/dailyUsage.ts");

const limits = { airoCommands: 3, voiceSeconds: 100 };
const service = { service: { airoCommands: 5, voiceSeconds: 150 } };

function failingClient() {
  const client = { calls: 0, down: true, async rpc() {
    client.calls += 1;
    return client.down ? { data: null, error: { message: "database unavailable" } } : { data: "allowed", error: null };
  } };
  return client;
}

test("while the database can't count, each person's limit still holds", async () => {
  const errors = [];
  const client = failingClient();
  const usage = createDailyUsage(client, limits, (error) => errors.push(error), service);
  for (let used = 0; used < 3; used += 1) assert.equal(await usage.consume("a", "airo_commands", 1), "allowed");
  assert.equal(await usage.consume("a", "airo_commands", 1), "exhausted");
  assert.equal(errors.length, 4, "every failed count is reported");
  // Another person, and another kind of use, have their own allowance.
  assert.equal(await usage.consume("b", "airo_commands", 1), "allowed");
  assert.equal(await usage.consume("a", "voice_seconds", 90), "allowed");
  assert.equal(await usage.consume("a", "voice_seconds", 20), "exhausted");
  assert.equal(await usage.consume("a", "voice_seconds", 10), "allowed", "a refused amount isn't counted");
});

test("while the database can't count, the service's total still holds, and is reported once", async () => {
  const reached = [];
  const usage = createDailyUsage(failingClient(), limits, () => {}, { ...service, onServiceLimitReached: (metric) => reached.push(metric) });
  const verdicts = [];
  for (const person of ["a", "a", "b", "b", "c", "c", "d"]) verdicts.push(await usage.consume(person, "airo_commands", 1));
  assert.deepEqual(verdicts, ["allowed", "allowed", "allowed", "allowed", "allowed", "service_exhausted", "service_exhausted"]);
  assert.deepEqual(reached, ["airo_commands"]);
});

test("the database's own count decides again as soon as it answers", async () => {
  const client = failingClient();
  const usage = createDailyUsage(client, limits, () => {}, service);
  for (let used = 0; used < 4; used += 1) await usage.consume("a", "airo_commands", 1);
  client.down = false;
  assert.equal(await usage.consume("a", "airo_commands", 1), "allowed");
  assert.equal(client.calls, 5);
});

test("what was counted here is forgotten with the UTC day", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-25T23:59:00Z") });
  const usage = createDailyUsage(failingClient(), limits, () => {}, service);
  for (let used = 0; used < 3; used += 1) await usage.consume("a", "airo_commands", 1);
  assert.equal(await usage.consume("a", "airo_commands", 1), "exhausted");
  t.mock.timers.setTime(Date.parse("2026-12-26T00:00:30Z"));
  assert.equal(await usage.consume("a", "airo_commands", 1), "allowed");
});

test("a database that never answers is given up on, and counted here", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const errors = [];
  const usage = createDailyUsage({ rpc: () => new Promise(() => {}) }, limits, (error) => errors.push(error), service);
  const verdicts = [];
  for (let used = 0; used < 4; used += 1) {
    const waiting = usage.consume("a", "airo_commands", 1);
    t.mock.timers.tick(1_500);
    verdicts.push(await waiting);
  }
  assert.deepEqual(verdicts, ["allowed", "allowed", "allowed", "exhausted"]);
  assert.equal(errors.length, 4);
});

test("what the database counted, or refused, still holds when it goes down", async () => {
  const answers = ["allowed", "allowed", "exhausted"];
  const client = { async rpc() {
    const data = answers.shift();
    return data ? { data, error: null } : { data: null, error: { message: "database unavailable" } };
  } };
  const usage = createDailyUsage(client, limits, () => {}, service);
  assert.equal(await usage.consume("a", "airo_commands", 1), "allowed");
  assert.equal(await usage.consume("a", "airo_commands", 1), "allowed");
  assert.equal(await usage.consume("b", "airo_commands", 1), "exhausted");
  // Down from here.
  assert.equal(await usage.consume("b", "airo_commands", 1), "exhausted", "still refused");
  assert.equal(await usage.consume("a", "airo_commands", 1), "allowed");
  assert.equal(await usage.consume("a", "airo_commands", 1), "exhausted", "the two before count");
});
