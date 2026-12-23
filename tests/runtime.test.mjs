import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentRuntime } from "../packages/harness/dist/index.js";
import { createMockModelProvider, createPiAdapter } from "../packages/pi-adapter/dist/index.js";

const config = { systemPrompt: "You are a test assistant." };

function createRuntime(steps) {
  return createAgentRuntime(createPiAdapter(config, createMockModelProvider(steps)));
}

function observe(runtime) {
  const events = [];
  const unsubscribe = runtime.subscribe((event) => { events.push(event); });
  return { events, unsubscribe };
}

function assertTerminal(events, result) {
  const runEvents = events.filter((event) => event.runId === result.runId);
  assert.ok(runEvents.length >= 2);
  assert.equal(runEvents[0].type, "run.started");
  assert.equal(runEvents.at(-1).type, `run.${result.status}`);
  assert.equal(runEvents.filter(({ type }) =>
    ["run.completed", "run.failed", "run.cancelled"].includes(type)).length, 1);
}

test("creates an idle runtime and executes a normal model response", async () => {
  const runtime = createRuntime([{ chunks: ["Hello"] }]);
  assert.equal(runtime.getStatus(), "idle");
  const pending = runtime.run("Greet me.");
  assert.equal(runtime.getStatus(), "running");
  const result = await pending;
  assert.equal(result.status, "completed");
  assert.deepEqual(result.message, { role: "assistant", text: "Hello" });
  assert.equal(runtime.getStatus(), "completed");
  await runtime.dispose();
});

test("Pi supplies the prompt context and streams ordered message events", async () => {
  const chunks = ["Hello", "，", "EDAgent！"];
  const mock = createMockModelProvider([{ chunks }]);
  const requests = [];
  const provider = {
    ...mock,
    streamFn(model, context, options) {
      requests.push({ model, context, signal: options.signal });
      return mock.streamFn(model, context, options);
    },
  };
  const runtime = createAgentRuntime(createPiAdapter(config, provider));
  const { events } = observe(runtime);
  const result = await runtime.run("Say hello.");

  assert.equal(requests.length, 1);
  assert.equal(requests[0].model.provider, "mock");
  assert.ok(requests[0].signal instanceof AbortSignal);
  assert.deepEqual(requests[0].context.messages.map(({ role, content }) => ({ role, content })), [
    { role: "system", content: config.systemPrompt },
    { role: "user", content: "Say hello." },
  ]);
  assert.deepEqual(events.map(({ type }) => type), [
    "run.started", "message.started", "message.delta", "message.delta", "message.delta",
    "message.completed", "run.completed",
  ]);
  assert.deepEqual(events.filter(({ type }) => type === "message.delta").map(({ payload }) => payload.text), chunks);
  assert.equal(result.message.text, chunks.join(""));
  assert.deepEqual(events.at(-2).payload, result.message);
  assert.deepEqual(events.at(-1).payload, result.message);
  for (const event of events) {
    assert.equal(event.runId, result.runId);
    assert.ok(Number.isFinite(event.timestamp));
  }
  assertTerminal(events, result);
  await runtime.dispose();
});

test("allocates unique run IDs across repeated runs and runtime instances", async () => {
  const first = createRuntime();
  const second = createRuntime();
  const results = [await first.run("1"), await first.run("2"), await second.run("3")];
  assert.equal(new Set(results.map(({ runId }) => runId)).size, 3);
  assert.ok(results.every(({ status }) => status === "completed"));
  await Promise.all([first.dispose(), second.dispose()]);
});

test("propagates a provider error as a safe failure and accepts another run", async () => {
  const secret = "api_key=fixture-secret";
  const runtime = createRuntime([{ error: secret }, { chunks: ["Recovered"] }]);
  const { events } = observe(runtime);
  const failure = await runtime.run("Fail.");
  assert.equal(failure.status, "failed");
  assert.equal(failure.error.code, "model_error");
  assert.equal(runtime.getStatus(), "failed");
  assert.deepEqual(events.map(({ type }) => type), ["run.started", "run.failed"]);
  assert.deepEqual(events.at(-1).payload, failure.error);
  assert.doesNotMatch(JSON.stringify({ events, failure }), /fixture-secret/);
  assertTerminal(events, failure);
  const recovery = await runtime.run("Try again.");
  assert.equal(recovery.message.text, "Recovered");
  assertTerminal(events, recovery);
  await runtime.dispose();
});

test("detects a model function that throws even when Pi settles prompt()", async () => {
  const mock = createMockModelProvider();
  const runtime = createAgentRuntime(createPiAdapter(config, {
    ...mock,
    streamFn() { throw new Error("provider request failed"); },
  }));
  const { events } = observe(runtime);
  const result = await runtime.run("Fail.");
  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "model_error");
  assertTerminal(events, result);
  await runtime.dispose();
});

test("aborts the Pi provider signal during streaming, suppresses success and can run again", { timeout: 2000 }, async () => {
  const mock = createMockModelProvider([
    { chunks: ["First", "Second"], delayMs: 20 },
    { chunks: ["After cancellation"] },
  ]);
  let providerSignal;
  const runtime = createAgentRuntime(createPiAdapter(config, {
    ...mock,
    streamFn(model, context, options) {
      providerSignal = options.signal;
      return mock.streamFn(model, context, options);
    },
  }));
  const { events } = observe(runtime);
  const cancelResults = [];
  const unsubscribe = runtime.subscribe(({ type }) => {
    if (type === "message.delta") cancelResults.push(runtime.cancel(), runtime.cancel());
  });
  const result = await runtime.run("Cancel once the first chunk arrives.");
  unsubscribe();
  assert.equal(providerSignal.aborted, true);
  assert.deepEqual(cancelResults, [true, false]);
  assert.equal(result.status, "cancelled");
  assert.equal(result.error.code, "cancelled");
  assert.equal(runtime.getStatus(), "cancelled");
  assert.deepEqual(events.map(({ type }) => type), [
    "run.started", "message.started", "message.delta", "run.cancelled",
  ]);
  assertTerminal(events, result);
  const retry = await runtime.run("Retry.");
  assert.equal(retry.message.text, "After cancellation");
  assertTerminal(events, retry);
  await runtime.dispose();
});

test("rejects overlapping and reentrant starts without adding a second run", async () => {
  const runtime = createRuntime();
  const { events } = observe(runtime);
  let reentrant;
  runtime.subscribe(({ type }) => {
    if (type === "run.completed") {
      reentrant = assert.rejects(runtime.run("From terminal observer."), { code: "busy" });
    }
  });
  const pending = runtime.run("First.");
  await assert.rejects(runtime.run("Busy."), { code: "busy" });
  const result = await pending;
  assert.ok(reentrant);
  await reentrant;
  assert.equal(new Set(events.map(({ runId }) => runId)).size, 1);
  assertTerminal(events, result);
  await runtime.dispose();
});

test("isolates concurrent instances even if they use the same adapter", async () => {
  const adapter = createPiAdapter(config, createMockModelProvider([
    { chunks: ["A"], delayMs: 20 },
    { chunks: ["B"], delayMs: 20 },
  ]));
  const first = createAgentRuntime(adapter);
  const second = createAgentRuntime(adapter);
  const firstEvents = observe(first).events;
  const secondEvents = observe(second).events;
  first.subscribe(({ type }) => { if (type === "message.started") first.cancel(); });
  const [a, b] = await Promise.all([first.run("A"), second.run("B")]);
  assert.equal(first.getStatus(), "cancelled");
  assert.equal(second.getStatus(), "completed");
  assert.equal(b.message.text, "B");
  assertTerminal(firstEvents, a);
  assertTerminal(secondEvents, b);
  assert.ok(firstEvents.every(({ runId }) => runId === a.runId));
  assert.ok(secondEvents.every(({ runId }) => runId === b.runId));
  await Promise.all([first.dispose(), second.dispose()]);
});

test("unsubscribes during delivery and isolates failing observers", async () => {
  const runtime = createRuntime();
  const { events, unsubscribe } = observe(runtime);
  runtime.subscribe(({ type }) => { if (type === "run.started") unsubscribe(); });
  runtime.subscribe(() => { throw new Error("observer failed"); });
  runtime.subscribe(async () => { throw new Error("async observer failed"); });
  const remaining = observe(runtime).events;
  const result = await runtime.run("Continue.");
  assert.deepEqual(events.map(({ type }) => type), ["run.started"]);
  assertTerminal(remaining, result);
  await runtime.dispose();
});

test("disposal aborts active work, delivers its terminal event and closes the runtime", { timeout: 2000 }, async () => {
  const runtime = createRuntime([{ chunks: ["Deferred"], delayMs: 20 }]);
  const { events, unsubscribe } = observe(runtime);
  const { promise: started, resolve } = Promise.withResolvers();
  runtime.subscribe(({ type }) => { if (type === "message.started") resolve(); });
  const running = runtime.run("Dispose while streaming.");
  await started;
  const disposal = runtime.dispose();
  await assert.rejects(runtime.run("Too late."), { code: "disposed" });
  assert.throws(() => runtime.subscribe(() => {}), { code: "disposed" });
  const result = await running;
  await disposal;
  assert.equal(result.status, "cancelled");
  assertTerminal(events, result);
  assert.equal(runtime.getStatus(), "disposed");
  assert.equal(runtime.cancel(), false);
  unsubscribe();
  await runtime.dispose();
  assert.equal(runtime.getStatus(), "disposed");
});

test("allows cancellation immediately after submitting a run", async () => {
  const runtime = createRuntime([{ chunks: ["Still available"] }]);
  const { events } = observe(runtime);
  const pending = runtime.run("Cancel before starting Pi.");
  assert.equal(runtime.cancel(), true);
  const result = await pending;
  assert.equal(result.status, "cancelled");
  assert.deepEqual(events.map(({ type }) => type), ["run.started", "run.cancelled"]);
  assertTerminal(events, result);
  assert.equal((await runtime.run("Next.")).message.text, "Still available");
  await runtime.dispose();
});

test("runs the Template Agent demo and displays the streamed mock output", () => {
  const entry = fileURLToPath(new URL("../apps/template-agent/dist/index.js", import.meta.url));
  const output = execFileSync(process.execPath, [entry, "--demo"], { encoding: "utf8" });
  assert.match(output, /Runtime: Pi Agent Core\r?\nProvider: Mock/);
  assert.deepEqual(output.split(/\r?\n/).filter((line) => line.startsWith("[")), [
    "[run.started]",
    "[message.started]",
    "[message.delta] Hello",
    "[message.delta]  from the Mock model.",
    "[message.completed]",
    "[run.completed]",
  ]);
});
