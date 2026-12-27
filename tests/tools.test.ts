import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdir, readdir, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import test from "node:test";
import { PassThrough } from "node:stream";
import { runCli } from "#template-cli";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentEvent, ToolContext, ToolDefinition } from "#contracts";
import { createAgentRuntime, createAgentSession, ToolRegistry } from "#harness";
import { createMockModelProvider, createPiAdapter, type MockModelStep, type PiModelProvider } from "#pi-adapter";
import { createWorkspace } from "#template-config";
import { workspace } from "./fixtures/workspace.js";

const context = (): ToolContext => ({ runId: randomUUID(), sessionId: randomUUID(), toolCallId: randomUUID(),
  signal: new AbortController().signal });
const echo: ToolDefinition = {
  name: "echo", description: "echo",
  parameters: { type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false },
  async execute({ n }) { return { n }; },
  validateResult: data => Number.isInteger(data.n),
};
const call = (id = "a", name = "echo", args: Record<string, string | number> = { n: 7 }) =>
  ({ id, name, arguments: args });
const ask = { calls: [call()], tokens: 5 };
const done = { chunks: ["完成"], tokens: 8 };

test("registry validates names, arguments, results and hides exceptions", async () => {
  const registry = new ToolRegistry();
  registry.register(echo);
  assert.equal(registry.get("echo"), echo);
  assert.equal(registry.list()[0].name, echo.name);
  for (const name of ["echo", "", "../x", "bad name"]) assert.throws(() => registry.register({ ...echo, name }));
  registry.register({ ...echo, name: "bad", async execute() { return {}; } });
  registry.register({ ...echo, name: "throws", async execute() { throw Error("private"); } });
  for (const [name, error] of [["missing", "unknown_tool"], ["bad", "invalid_result"], ["throws", "tool_failed"]])
    assert.deepEqual(await registry.execute(name, { n: 1 }, context()), { ok: false, error });
  for (const args of [{}, { n: "3" }, { n: 1, extra: 2 }, null])
    assert.deepEqual(await registry.execute("echo", args, context()), { ok: false, error: "invalid_arguments" });
});

function fixture(steps: MockModelStep[], tool = echo, options: Parameters<typeof createAgentRuntime>[1] = {}) {
  const mock = createMockModelProvider(steps);
  const registry = new ToolRegistry();
  registry.register(tool);
  const messages: Parameters<PiModelProvider["streamFn"]>[1]["messages"][] = [];
  const adapter = createPiAdapter({ systemPrompt: "system" }, { ...mock, streamFn(model, ctx, opts) {
    messages.push(structuredClone(ctx.messages));
    return mock.streamFn(model, ctx, opts);
  } });
  const session = createAgentSession(createAgentRuntime(adapter, { registry, ...options }));
  const events: AgentEvent[] = [];
  session.subscribe(e => { events.push(e); });
  return { session, messages, events };
}

for (const count of [1, 2]) test("native Pi receives tool results and aggregates usage for " + count + " calls", async t => {
  const seen: ToolContext[] = [];
  const { session, events, messages } = fixture([...Array.from({ length: count }, (_, i) =>
    ({ calls: [call("id" + i)], tokens: 5 })), done], { ...echo, async execute(args, ctx) {
    seen.push(ctx);
    return { n: Number(args.n) + 1 };
  } });
  t.after(() => session.dispose());
  const result = await session.run("执行");
  assert.equal(result.status, "completed");
  assert.equal(result.message.text, "完成");
  assert.equal(seen.length, count);
  assert.equal(messages.length, count + 1);
  seen.forEach(({ toolCallId, runId, sessionId }, i) => {
    assert.equal(toolCallId, "id" + i);
    assert.equal(runId, result.runId);
    assert.equal(sessionId, session.snapshot().sessionId);
    const last = messages[i + 1].at(-1);
    assert.ok(last?.role === "toolResult" && !last.isError && last.toolCallId === toolCallId);
    const block = last.content[0];
    assert.equal(block.type, "text");
    assert.deepEqual(JSON.parse(block.text), { ok: true, data: { n: 8 } });
  });
  assert.deepEqual(events.filter(e => e.type.startsWith("tool.")).map(e => e.type),
    seen.flatMap(() => ["tool.started", "tool.completed"]));
  assert.equal(result.usage?.totalTokens, count * 5 + 8);
  assert.equal(session.snapshot().usage.coverage.totalTokens, count + 1);
  assert.equal(result.toolCalls, count);
});

test("unknown and invalid calls are bounded, no coercion or sensitive event data", async () => {
  const { session, events } = fixture([{ calls: [call("x", "private"), call("y", "echo", { n: "7" })] }, done]);
  await session.run("试");
  assert.deepEqual(events.filter(e => e.type === "tool.failed").map(e => e.payload.error), ["unknown_tool", "invalid_arguments"]);
  assert.ok(!JSON.stringify(events).includes("private"));
  await session.dispose();
});

test("tool limit stops Pi before another request and retains earlier usage", async () => {
  const { session, messages } = fixture([ask, ask, done], echo, { maxToolCalls: 1 });
  const result = await session.run("试");
  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "tool_limit");
  assert.equal(result.usage?.totalTokens, 10);
  assert.equal(messages.length, 2);
  assert.equal((await session.run("继续")).status, "completed");
  await session.dispose();
});

test("a required read cannot exceed the tool budget or publish a rejected draft", async t => {
  let calls = 0;
  const { session, events } = fixture([ask, done, done], {
    ...echo, async execute(args) { calls++; return args; },
  }, {
    maxToolCalls: 1,
    requireTool: () => ({
      name: "echo", args: { n: 8 },
      answer(result) {
        assert.ok(result?.ok);
        return { status: "completed", message: { role: "assistant", text: String(result.data.n) } };
      },
    }),
  });
  t.after(() => session.dispose());
  const rejected = await session.run("查 8");
  assert.equal(rejected.status, "failed");
  assert.equal(rejected.error.code, "tool_limit");
  assert.equal(rejected.usage?.totalTokens, 13);
  assert.equal(calls, 0);
  assert.deepEqual(events.map(e => e.type), ["run.started", "tool.started", "tool.failed", "run.failed"]);
  assert.deepEqual(session.history(), []);
  events.length = 0;
  const recovered = await session.run("再查 8");
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.message.text, "8");
  assert.equal(calls, 1);
  assert.deepEqual(events.map(e => e.type), ["run.started", "tool.started", "tool.completed",
    "message.started", "message.delta", "message.completed", "run.completed"]);
  assert.doesNotMatch(JSON.stringify(events), /完成/);
});

for (const mode of ["cancel", "timeout", "run", "slow", "model"]) test("tool phase isolation " + mode, async t => {
  let signal: AbortSignal | undefined;
  let calls = 0;
  const { session, events, messages } = fixture([ask, mode === "model" ? { chunks: ["慢"], delayMs: 300 } : done, done],
    { ...echo, async execute(args, ctx) {
      calls++;
      signal = ctx.signal;
      if (mode === "cancel") session.cancel();
      await delay(mode === "model" ? 0 : 90);
      return args;
    } }, { modelTimeoutMs: 40, runTimeoutMs: mode === "run" ? 25 : 2000, toolTimeoutMs: mode === "timeout" ? 20 : 500 });
  t.after(() => session.dispose());
  const result = await session.run("试");
  assert.equal(calls, 1);
  assert.equal(signal?.aborted, ["cancel", "timeout", "run"].includes(mode));
  if (mode === "timeout" || mode === "slow") {
    assert.equal(result.status, "completed");
    if (mode === "timeout") assert.ok(events.some(e => e.type === "tool.failed" && e.payload.error === "tool_timeout"));
  } else {
    assert.ok(result.status !== "completed");
    assert.equal(result.error.code, mode === "cancel" ? "cancelled" : mode + "_timeout");
    assert.equal(result.usage?.totalTokens, 5);
    assert.equal(messages.length, mode === "model" ? 2 : 1);
  }
  const n = events.length;
  assert.equal((await session.run("恢复")).status, "completed");
  await delay(100);
  assert.ok(events.slice(n).every(e => e.runId !== result.runId));
});

const list = "list_workspace_files", info = "get_document_info", create = "create_template_task";
const tools = (root: string) => createWorkspace(root, 20, s => s);
async function files(registry: ToolRegistry) {
  const result = await registry.execute(list, { extension: ".PDF" }, context());
  assert.ok(result.ok);
  return result.data.files as { fileId: string; name: string; size: number }[];
}

test("stable bounded listing, deleted and replaced references, traversal and empty directory", async t => {
  const { root, input, names, size } = await workspace(t);
  const { registry } = tools(root);
  await mkdir(join(input, "directory.pdf"));
  await writeFile(join(input, "其他.txt"), "1");
  const rows = await files(registry);
  assert.deepEqual(rows.map(f => f.name), names);
  assert.equal(rows[1].size, size);
  const lookup = (fileId: string) => registry.execute(info, { fileId }, context());
  assert.ok((await lookup(rows[1].fileId)).ok);
  for (const id of ["", "abc", "../x", "/etc/passwd", "C:\\secret", "\\\\host\\path", randomUUID()])
    assert.equal((await lookup(id)).ok, false);
  await unlink(join(input, names[0]));
  await rename(join(input, names[1]), join(input, "old"));
  await writeFile(join(input, names[1]), "new");
  for (const f of rows) assert.equal((await lookup(f.fileId)).ok, false);
  assert.equal((await registry.execute(create, { sourceFileId: rows[0].fileId, requestedTableCount: 1 }, context())).ok, false);
  await unlink(join(input, names[1]));
  assert.deepEqual(await files(registry), []);
  for (let i = 52; i >= 0; i--) await writeFile(join(input, i + ".pdf"), "");
  const result = await registry.execute(list, { extension: "pdf" }, context());
  assert.ok(result.ok && result.data.truncated);
  const sorted = (await files(registry)).map(f => f.name);
  assert.equal(sorted.length, 50);
  assert.deepEqual(sorted, [...sorted].sort());
});

test("rejects junctions in input and tasks", async t => {
  const { root, input } = await workspace(t);
  const outside = join(root, "outside");
  await rename(input, outside);
  await symlink(outside, input, "junction");
  assert.equal((await tools(root).registry.execute(list, {}, context())).ok, false);
  const other = await workspace(t);
  await symlink(outside, other.tasks, "junction");
  assert.equal((await tools(other.root).registry.execute(list, {}, context())).ok, false);
});

test("task JSON, quantity, retry, cancellation at publication and no Excel output", async t => {
  const { root, names, tasks } = await workspace(t);
  const workspaceTools = tools(root);
  const { registry } = workspaceTools;
  const sourceFileId = (await files(registry))[1].fileId;
  const args = { sourceFileId, requestedTableCount: 15, standardNumber: "A-1", instructions: "示例" };
  for (const requestedTableCount of [0, -1, 1.1, 21, "15", true])
    assert.equal((await registry.execute(create, { ...args, requestedTableCount }, context())).ok, false);
  const ctx = context();
  const result = await registry.execute(create, args, ctx);
  assert.ok(result.ok);
  assert.deepEqual(await registry.execute(create, args, ctx), result);
  const file = result.data.taskId + ".json";
  assert.deepEqual(await readdir(tasks), [file]);
  const task = JSON.parse(await readFile(join(tasks, file), "utf8"));
  assert.deepEqual(task, { ...args, sourceFileName: names[1], status: "pending", taskId: result.data.taskId, createdAt: result.data.createdAt });
  assert.ok(Number.isFinite(Date.parse(String(task.createdAt))));
  const { session, events } = fixture([{ calls: [call("write", create, args)] }], echo, workspaceTools);
  session.subscribe(e => { if (e.type === "tool.completed") session.cancel(); });
  const run = await session.run("创建");
  assert.equal(run.status, "cancelled");
  assert.equal(run.committedIds.length, 1);
  assert.ok(run.error.message.includes(run.committedIds[0]));
  assert.equal(events.at(-1)?.type, "run.cancelled");
  assert.equal((await readdir(tasks)).length, 2);
  assert.deepEqual(await readdir(join(root, "output")), []);
  await session.dispose();
});



test("Pi snapshot survives directory reorder and failed refresh but never another session or reset", async t => {
  const { root, input, names, size, tasks } = await workspace(t);
  const query = call("info", info, { fileId: "" });
  const write = call("task", create, { sourceFileId: "", requestedTableCount: 15 });
  const scan = { calls: [call("scan", list, { extension: "pdf" })] };
  const { session, messages } = fixture([scan, done, scan, { error: "failed" }, { calls: [query] }, done,
    { calls: [write] }, done, { calls: [query] }, done], echo, tools(root));
  t.after(() => session.dispose());
  function reply(index: number) {
    const last = messages[index].at(-1);
    assert.ok(last?.role === "toolResult" && last.content[0].type === "text");
    return JSON.parse(last.content[0].text);
  }
  await session.run("列出 PDF");
  const second = reply(1).data.files[1];
  assert.equal(second.name, names[1]);
  await writeFile(join(input, "0.pdf"), "new");
  assert.equal((await session.run("刷新")).status, "failed");
  query.arguments.fileId = second.fileId;
  write.arguments.sourceFileId = second.fileId;
  await session.run("第二份多大");
  assert.ok(String(messages[4][0].content).includes(second.fileId));
  assert.equal(reply(5).data.size, size);
  assert.equal(reply(5).data.readable, true);
  await session.run("用这个文件创建15张表的任务");
  assert.ok(String(messages[6][0].content).includes('"selected":"' + second.fileId + '"'));
  assert.equal(reply(7).data.sourceFileName, names[1]);
  assert.equal((await readdir(tasks)).length, 1);
  assert.ok(!JSON.stringify(session.history()).includes(second.fileId));
  const other = fixture([{ calls: [query] }, done], echo, tools(root));
  t.after(() => other.session.dispose());
  await other.session.run("查询");
  assert.ok(other.events.some(e => e.type === "tool.failed" && e.payload.error === "stale_reference"));
  await session.reset();
  await session.run("查询");
  assert.equal(reply(9).error, "stale_reference");
  assert.ok(!JSON.stringify(messages[8]).includes(second.fileId));
});

test("cancel before task publication leaves no task", async t => {
  const { root, tasks } = await workspace(t);
  const { registry } = tools(root);
  const controller = new AbortController();
  const sourceFileId = (await files(registry))[0].fileId;
  const pending = registry.execute(create, { sourceFileId, requestedTableCount: 2 }, { ...context(), signal: controller.signal });
  controller.abort();
  assert.deepEqual(await pending, { ok: false, error: "cancelled" });
  assert.deepEqual(await readdir(tasks), []);
});

test("unknown token counts remain unknown for one of two model requests", async () => {
  const { session } = fixture([ask, { chunks: ["好"] }]);
  await session.run("试");
  const { usage } = session.snapshot();
  assert.equal(usage.tokens.totalTokens, 5);
  assert.equal(usage.coverage.totalTokens, 1);
  assert.equal(usage.modelRequests, 2);
  assert.equal(usage.requests, 1);
  await session.dispose();
});



test("CLI separates tool progress, local /tools and final text", async () => {
  const { session, messages } = fixture([ask, done]);
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  const ready = Promise.withResolvers<void>();
  output.on("data", chunk => {
    text += String(chunk);
    if (text.includes("EDAgent > 完成") && text.endsWith("你 > ")) ready.resolve();
  });
  const closed = runCli({ session, provider: "mock", model: "mock" }, input, output);
  input.write("/tools\n执行\n");
  await ready.promise;
  input.end("/exit\n");
  await closed;
  assert.match(text, /echo  echo/);
  assert.match(text, /\[工具\] 正在 echo[\s\S]*\[工具\] 已完成 echo[\s\S]*EDAgent > 完成/);
  assert.equal(messages.length, 2);
  assert.doesNotMatch(text, /toolCallId|"n":/);
});

test("task survives a timeout after publication, model usage survives provider failure", async t => {
  const { root, tasks } = await workspace(t);
  const ws = tools(root);
  const sourceFileId = (await files(ws.registry))[0].fileId;
  const request = { calls: [call("write", create, { sourceFileId, requestedTableCount: 2 })], tokens: 7 };
  const { session } = fixture([request, { chunks: ["慢"], delayMs: 500 }, ask, { error: "failed", tokens: 4 }], echo,
    { ...ws, modelTimeoutMs: 50 });
  t.after(() => session.dispose());
  const result = await session.run("创建");
  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "model_timeout");
  assert.equal(result.committedIds.length, 1);
  assert.deepEqual(await readdir(tasks), [result.committedIds[0] + ".json"]);
  assert.equal(result.usage?.totalTokens, 7);
  const failed = await session.run("再试");
  assert.equal(failed.status, "failed");
  assert.equal(failed.usage?.totalTokens, 9);
});
