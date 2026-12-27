import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { link, readFile, readdir, rename, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createWorkspace } from "#template-config";
import { PythonRunner } from "#python-runner";
import { workspace } from "../fixtures/workspace.js";
import type { AgentEvent, ToolData } from "#contracts";
import { createAgentRuntime, createAgentSession } from "#harness";
import { createMockModelProvider, createPiAdapter } from "#pi-adapter";

const inspect = "inspect_document";
const list = "list_workspace_files";
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
async function setup(root: string, executable?: string) {
  const { registry } = createWorkspace(root, 20, s => s, executable);
  const ctx = { sessionId: randomUUID(), runId: randomUUID(), signal: new AbortController().signal };
  const run = (name: string, args: ToolData) => registry.execute(name, args, { ...ctx, toolCallId: randomUUID() });
  const result = await run(list, {});
  assert.ok(result.ok);
  const ids = (result.data.files as { fileId: string }[]).map(f => f.fileId);
  return { ids, run, check: (fileId: string) => run(inspect, { fileId }) };
}

for (const kind of ["header", "text", "empty"]) test("real Python inspection " + kind, async t => {
  const { root, input, names } = await workspace(t);
  const bytes = kind === "header" ? Buffer.concat([Buffer.from("%PDF-1.7"), randomBytes(300000)]) :
    Buffer.from(kind === "text" ? "测试 %PDF-" : "");
  await writeFile(join(input, names[0]), bytes);
  const { ids, check } = await setup(root);
  const result = await check(ids[0]);
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.data, { fileId: ids[0], fileName: names[0], extension: "pdf", sizeBytes: bytes.length,
    sha256: digest(bytes), hasPdfHeader: kind === "header", detectedType: kind === "header" ? "pdf" : "unknown" });
  assert.deepEqual(await readdir(join(root, "temp")), []);
});

test("authorization, max size, stale ID and replaced input junction", async t => {
  const { root, input, names } = await workspace(t);
  await truncate(join(input, names[0]), 256 * 1024 * 1024 + 1);
  const { ids, check, run } = await setup(root);
  assert.deepEqual(await check(ids[0]), { ok: false, error: "file_too_large" });
  assert.deepEqual(await check(randomUUID()), { ok: false, error: "stale_reference" });
  assert.deepEqual(await run(inspect, { fileId: ids[1], path: input }), { ok: false, error: "invalid_arguments" });
  const other = await setup(root);
  assert.deepEqual(await other.check(ids[1]), { ok: false, error: "stale_reference" });
  await rename(input, join(root, "outside"));
  await symlink(join(root, "outside"), input, "junction");
  assert.deepEqual(await check(ids[1]), { ok: false, error: "stale_reference" });
});

test("reject file links outside input during lookup and listing", async t => {
  const { root, input, names } = await workspace(t);
  const { ids, check, run } = await setup(root);
  const path = join(input, names[0]);
  const outside = join(root, "outside");
  await rename(path, outside);
  try {
    await symlink(outside, path, "file");
  } catch (e) {
    if (process.platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
    t.diagnostic("Windows denied file symlink creation. Exercising a multi-link file instead.");
    await link(outside, path);
  }
  assert.deepEqual(await check(ids[0]), { ok: false, error: "stale_reference" });
  const result = await run(list, {});
  assert.ok(result.ok && Array.isArray(result.data.files));
  assert.deepEqual(result.data.files.map(f => f.name), [names[1]]);
});

test("reject unapproved fields even on a successful Python response", async t => {
  const { root } = await workspace(t);
  const { ids, check } = await setup(root);
  const original = PythonRunner.prototype.run;
  t.mock.method(PythonRunner.prototype, "run", async function(this: PythonRunner, ...args: Parameters<typeof original>) {
    const reply = await original.apply(this, args);
    reply.data.debug = "private";
    return reply;
  });
  assert.deepEqual(await check(ids[0]), { ok: false, error: "invalid_result" });
});

test("replacement after opening the authorized handle invalidates a real read", async t => {
  const { root, input, names } = await workspace(t);
  const { ids, check } = await setup(root);
  const original = PythonRunner.prototype.run;
  const path = join(input, names[1]);
  t.mock.method(PythonRunner.prototype, "run", async function(this: PythonRunner, ...args: Parameters<typeof original>) {
    await rename(path, join(root, "original"));
    await writeFile(path, "replacement");
    return original.apply(this, args);
  });
  assert.deepEqual(await check(ids[1]), { ok: false, error: "stale_reference" });
  assert.deepEqual(await readdir(join(root, "temp")), []);
});

test("unavailable Python leaves all three TS tools operational", async t => {
  const { root } = await workspace(t);
  const { ids, run, check } = await setup(root, join(root, "missing"));
  assert.deepEqual(await check(ids[1]), { ok: false, error: "python_start_failed" });
  assert.ok((await run("get_document_info", { fileId: ids[1] })).ok);
  assert.ok((await run("create_template_task", { sourceFileId: ids[1], requestedTableCount: 15 })).ok);
});

test("Pi receives actual digest from the selected random file and reuses selection", async t => {
  const { root, input, names, size } = await workspace(t);
  const file = await readFile(join(input, names[1]));
  const args = { fileId: "" };
  const done = { chunks: ["完成"], tokens: 4 };
  const mock = createMockModelProvider([
    { calls: [{ id: "a", name: list, arguments: { extension: "pdf" } }], tokens: 2 }, done,
    { calls: [{ id: "b", name: inspect, arguments: args }], tokens: 3 }, done, done,
  ]);
  const replies: ToolData[] = [];
  const calls: unknown[] = [];
  const prompts: string[] = [];
  const adapter = createPiAdapter({ systemPrompt: "test" }, { ...mock, streamFn(model, context, opts) {
    prompts.push(String(context.messages[0]?.content ?? ""));
    const last = context.messages.at(-1);
    if (last?.role === "toolResult" && last.content[0].type === "text") {
      replies.push(JSON.parse(last.content[0].text).data);
      const previous = context.messages.at(-2);
      if (previous?.role === "assistant") calls.push(previous.content[0]);
    }
    return mock.streamFn(model, context, opts);
  } });
  const session = createAgentSession(createAgentRuntime(adapter, createWorkspace(root, 20, s => s)));
  t.after(() => session.dispose());
  const events: AgentEvent[] = [];
  session.subscribe(event => { events.push(event); });
  await session.run("列出 PDF");
  args.fileId = (replies[0].files as {fileId: string}[])[1].fileId;
  const result = await session.run("检查第二份");
  assert.equal(result.status, "completed");
  assert.equal(result.message.text, "完成");
  assert.deepEqual(calls[1], { type: "toolCall", name: inspect, arguments: args, id: "b" });
  assert.equal(result.modelRequests, 2);
  assert.equal(result.toolCalls, 1);
  assert.equal(result.usage?.totalTokens, 7);
  assert.equal(session.snapshot().usage.tokens.totalTokens, 13);
  assert.deepEqual(replies[1], { fileId: args.fileId, fileName: names[1], extension: "pdf", sizeBytes: size,
    sha256: digest(file), hasPdfHeader: file.subarray(0, 5).equals(Buffer.from("%PDF-")),
    detectedType: file.subarray(0, 5).equals(Buffer.from("%PDF-")) ? "pdf" : "unknown" });
  assert.deepEqual(events.filter(e => e.runId === result.runId && "toolName" in e.payload &&
    e.payload.toolName === inspect && e.payload.toolCallId === "b").map(e => e.type), ["tool.started", "tool.completed"]);
  await session.run("这个文件");
  assert.ok(prompts[4].includes('"selected":"' + args.fileId + '"'));
});
