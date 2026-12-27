import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { existsSync } from "node:fs";
import { readFile, symlink } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { runCli } from "#template-cli";
import { resolve, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PythonError, PythonRunner } from "#python-runner";
import { createAgentRuntime, createAgentSession, ToolRegistry, ToolFailure } from "#harness";
import type { AgentEvent } from "#contracts";
import { createMockModelProvider, createPiAdapter } from "#pi-adapter";
import { workspace } from "../fixtures/workspace.js";

const options = { directory: resolve("tests/python"), executable: process.env.EDAGENT_PYTHON_EXECUTABLE,
  scripts: { test: "测试 脚本.py", missing: "none.py", escape: "../python/测试 脚本.py" } };
const runner = new PythonRunner(options);
function exited(pid: number) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

test("Python version, environment isolation, Unicode chunks and redacted stderr", async () => {
  const { data } = await runner.check();
  assert.ok(Array.isArray(data.version) && data.version[0] >= 3);
  const saved = process.env;
  process.env = { ...saved, PRIVATE_TOKEN: "test", DEEPSEEK_API_KEY: "test", PYTHONPATH: "test" };
  try {
    const text = "工程📝".repeat(6000);
    const reply = await runner.run("test", { text, mode: "diagnostic" });
    assert.equal(reply.data.text, text);
    assert.equal(reply.data.leak, false);
    assert.ok(reply.stderrBytes >= 15 && reply.durationMs > 0);
    assert.doesNotMatch(JSON.stringify(reply), /secret|private/);
    exited(Number(reply.data.pid));
  } finally { process.env = saved; }
});

test("reject absent interpreter, unregistered, missing and escaping scripts and oversized input", async () => {
  await assert.rejects(new PythonRunner({ ...options, executable: resolve("missing.exe") }).check(),
    { code: "python_start_failed" });
  for (const name of ["missing", "other", "escape"])
    await assert.rejects(runner.run(name, {}), { code: "python_script" });
  await assert.rejects(runner.run("test", { text: "汉".repeat(22000) }), { code: "python_input_limit" });
});

for (const [mode, code] of Object.entries({
  exit: "python_exit", invalid: "python_protocol", log: "python_protocol", id: "python_protocol",
  version: "python_protocol", mixed: "python_protocol", status: "python_protocol", bad_error: "python_protocol",
  error: "python_failed", stdout: "python_stdout_limit", stderr: "python_stderr_limit",
})) test("real Python failure " + mode, async () => {
  await assert.rejects(runner.run("test", { mode }), e => {
    assert.ok(e instanceof PythonError);
    assert.equal(e.code, code);
    assert.doesNotMatch(String(e) + JSON.stringify(e), /secret|private|Traceback/);
    return true;
  });
});

test("refuse a script directory redirected by a junction", async t => {
  const { root } = await workspace(t);
  const directory = join(root, "link");
  await symlink(options.directory, directory, "junction");
  await assert.rejects(new PythonRunner({ ...options, directory }).run("test", {}), { code: "python_script" });
});

test("cleanup failure takes priority over cancellation", async t => {
  const registry = new ToolRegistry();
  const provider = createMockModelProvider([{ calls: [{ name: "cleanup", arguments: {}, id: "x" }] }]);
  const session = createAgentSession(createAgentRuntime(createPiAdapter({ systemPrompt: "test" }, provider), { registry }));
  t.after(() => session.dispose());
  registry.register({
    name: "cleanup", description: "test", awaitCleanup: true,
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    async execute() {
      session.cancel();
      await delay(10);
      throw new ToolFailure("cleanup_failed");
    },
    validateResult: () => false,
  });
  const result = await session.run("执行");
  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "cleanup_failed");
});

test("pre-abort, subprocess deadline and reuse", async t => {
  const timers = () => process.getActiveResourcesInfo().filter(name => name === "Timeout").length;
  const before = timers();
  const { root } = await workspace(t);
  const marker = join(root, "pid");
  const payload = { mode: "slow", marker };
  await assert.rejects(runner.run("test", payload, { signal: AbortSignal.abort() }), { code: "cancelled" });
  assert.ok(!existsSync(marker));
  await assert.rejects(runner.run("test", payload, { timeoutMs: 800 }), { code: "python_timeout" });
  exited(Number(await readFile(marker)));
  assert.equal((await runner.run("test", { text: "恢复" })).data.text, "恢复");
  assert.ok(timers() <= before);
});

for (const mode of ["cancel", "tool", "run", "reset", "dispose", "/cancel", "/reset", "/exit", "SIGINT"])
test("Pi waits for Python on " + mode, async t => {
  const { root } = await workspace(t);
  const marker = join(root, "pid");
  const registry = new ToolRegistry();
  let signal: AbortSignal | undefined;
  registry.register({
    name: "slow", description: "test", awaitCleanup: true,
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    async execute(_, ctx) {
      signal = ctx.signal;
      try { return (await runner.run("test", { mode: "slow", marker }, { signal, timeoutMs: "parent" })).data; }
      catch (e) { if (e instanceof PythonError) throw new ToolFailure(e.code); throw e; }
    },
    validateResult: () => true,
  });
  const provider = createMockModelProvider([{ calls: [{ name: "slow", arguments: {}, id: "x" }] }, { chunks: ["好"] }]);
  const session = createAgentSession(createAgentRuntime(createPiAdapter({ systemPrompt: "test" }, provider),
    { registry, toolTimeoutMs: mode === "tool" ? 850 : 5000, runTimeoutMs: mode === "run" ? 850 : 5000 }));
  t.after(() => session.dispose());
  const events: AgentEvent[] = [];
  session.subscribe(e => { events.push(e); });
  const cli = mode.startsWith("/") || mode === "SIGINT";
  const input = new PassThrough();
  const closed = cli ? runCli({ session, provider: "mock", model: "mock" }, input, new PassThrough()) : undefined;
  const pending = cli ? undefined : session.run("执行");
  if (cli) input.write("执行\n");
  for (let i = 0; i < 150 && !existsSync(marker); i++) await delay(10);
  const pid = Number(await readFile(marker));
  if (cli) {
    if (mode === "SIGINT") process.emit("SIGINT");
    else input.write(mode + "\n");
    if (mode !== "/exit") {
      for (let i = 0; i < 200 && !events.some(e => e.type === "run.cancelled"); i++) await delay(10);
      assert.ok(events.some(e => e.type === "run.cancelled"));
      input.write("/exit\n");
    }
    await closed;
    exited(pid);
    assert.ok(events.some(e => e.type === "tool.cancelled"));
    return;
  }
  if (mode === "cancel") assert.ok(session.cancel());
  if (mode === "reset") await session.reset();
  if (mode === "dispose") await session.dispose();
  const result = await pending;
  assert.ok(result);
  exited(pid);
  assert.ok(signal?.aborted);
  assert.equal(getEventListeners(signal, "abort").length, 0);
  if (mode === "tool") {
    assert.equal(result.status, "completed");
    assert.ok(events.some(e => e.type === "tool.failed" && e.payload.error === "tool_timeout"));
  } else {
    assert.ok(result.status !== "completed");
    assert.equal(result.error.code, mode === "run" ? "run_timeout" : "cancelled");
    assert.ok(events.some(e => e.type === "tool.cancelled"));
  }
  const n = events.length;
  if (mode !== "dispose") assert.equal((await session.run("继续")).status, "completed");
  if (mode === "cancel") await delay(1900);
  assert.ok(!existsSync(marker + ".late"));
  assert.ok(events.slice(n).every(e => e.runId !== result.runId));
});
