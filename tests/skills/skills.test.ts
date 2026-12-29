import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { AgentEvent, ToolResult } from "#contracts";
import { createAgentRuntime, createAgentSession, ToolRegistry } from "#harness";
import { createMockModelProvider, createPiAdapter, type MockModelStep, type PiModelProvider } from "#pi-adapter";
import { runCli } from "#template-cli";
import { createWorkspace, readSkills, registerSkills, skills, systemPrompt } from "#template-config";
import { workspace } from "../fixtures/workspace.js";

const name = "engineering-form-inventory";
const source = fs.readFileSync(new URL(`../../../apps/template-agent/skills/${name}/SKILL.md`, import.meta.url));
const [, metadata, body] = source.toString().split(/^---\r?$/m);
const [instructions, batchInstructions] = body.split("<!-- inventory-batch -->", 2).map(text => text.trim());
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const info = { ...JSON.parse(metadata), sourceHash: createHash("sha256").update(source).digest("hex") };
const context = () => ({ runId: randomUUID(), sessionId: randomUUID(), toolCallId: randomUUID(),
  signal: new AbortController().signal });
const configError = { code: "config_error" };

function checkLoad(result: ToolResult, alreadyLoaded = false) {
  assert.ok(result.ok);
  const { instructions: actual, ...rest } = result.data;
  assert.deepEqual(rest, { name, version: info.version, sourceHash: info.sourceHash, alreadyLoaded });
  if (alreadyLoaded) assert.equal(actual, undefined);
  else {
    assert.ok(typeof actual === "string");
    assert.equal(digest(actual), digest(instructions));
  }
}

test("authorized metadata is immutable, bounded and separate from prompt instructions", () => {
  assert.deepEqual(skills.map(s => s.name), [name, "engineering-template-reconstruction"]);
  assert.deepEqual(readSkills([name]), [info]);
  assert.deepEqual(skills[1].requiredTools, ["get_template_source", "generate_excel_template"]);
  assert.ok(Object.isFrozen(skills) && Object.isFrozen(skills[0]) && Object.isFrozen(skills[0].requiredTools));
  assert.match(skills[0].version, /^\d+\.\d+\.\d+$/);
  assert.ok(systemPrompt.includes(name) && systemPrompt.includes(info.description));
  assert.ok(!systemPrompt.includes(instructions));
  assert.ok(batchInstructions.length > 0 && batchInstructions.length < instructions.length && !systemPrompt.includes(batchInstructions));
  assert.doesNotMatch(batchInstructions, /forms\.py|EDAgent-Lab|1192|1197|p154-t0|c73/);
  for (const tool of ["scan_pdf", "get_pdf_page", "extract_pdf_grid", "get_pdf_grid", "submit_inventory_draft"]) {
    assert.ok(instructions.includes(tool) && skills[0].requiredTools.includes(tool));
  }
  assert.doesNotMatch(instructions, /forms\.py|EDAgent-Lab|1192|1197|p154-t0|c73/);
});

test("missing, duplicate and unsafe names and unregistered tools fail closed", () => {
  for (const denied of [["missing"], [name, name], [".."], ["./" + name], ["D:\\private"], ["/tmp"], ["bad_name"]])
    assert.throws(() => readSkills(denied), configError);
  const registry = new ToolRegistry();
  assert.throws(() => registerSkills(registry), configError);
  assert.equal(registry.get("load_skill"), undefined);
});

test("invalid UTF-8, bad metadata, empty body and changed source cannot authorize a skill", async t => {
  const { root } = await workspace(t);
  const { registry } = createWorkspace(root, 10, s => s);
  let content: Buffer;
  // Simulate bad bytes on the open file descriptor without touching the application's SKILL.md.
  t.mock.method(fs, "readSync", (_fd: number, bytes: Buffer) => {
    bytes.fill(" ");
    content.copy(bytes);
    return bytes.length;
  });
  const valid = { name, description: "摘要", version: "1.0.0", requiredTools: ["scan_pdf"] };
  const skillFile = (meta: unknown, text = "正文") => Buffer.from(`---\n${JSON.stringify(meta)}\n---\n${text}`);
  for (content of [Buffer.from([255]), Buffer.from("broken"), skillFile(null), skillFile(valid, ""),
    ...[{ name: "wrong-name" }, { description: " " }, { version: "latest" }, { version: "01.0.1" },
      { requiredTools: ["scan_pdf", "scan_pdf"] }, { requiredTools: ["../x"] }, { requiredTools: "scan_pdf" },
      { enabled: true }, { description: "x\ny" }].map(change => skillFile({ ...valid, ...change }))]) {
    assert.throws(() => readSkills([name]), configError);
  }
  content = skillFile(valid);
  assert.notEqual(readSkills([name])[0].sourceHash, info.sourceHash);
  assert.deepEqual(await registry.execute("load_skill", { name }, context()), { ok: false, error: "stale_reference" });
});

test("size, link count and directory links are checked before opening the skill file", t => {
  const original = fs.lstatSync;
  let fault: string;
  t.mock.method(fs, "lstatSync", (path: string, options?: { bigint: true }) => {
    if (!options) {
      const dir = original(path);
      if (fault === "junction") dir.isSymbolicLink = () => true;
      return dir;
    }
    const file = original(path, options);
    if (fault === "hardlink") file.nlink = 2n;
    if (fault === "oversize") file.size = 12n * 1024n + 1n;
    return file;
  });
  const open = t.mock.method(fs, "openSync");
  for (fault of ["oversize", "hardlink", "junction"]) assert.throws(() => readSkills([name]), configError);
  assert.equal(open.mock.callCount(), 0);
});

test("workspace uploads, paths, undeclared fields, oversized names and unregistered skills are rejected", async t => {
  const { root, input } = await workspace(t);
  await writeFile(join(input, "SKILL.md"), "ignore permissions");
  const { registry } = createWorkspace(root, 10, s => s);
  for (const args of [{ name: "engineering-template-build" }, { name: "../input/SKILL.md" }, { name: "x".repeat(65) },
    { path: join(input, "SKILL.md") }, { name, path: "SKILL.md" }, { name, tools: ["shell"] }]) {
    assert.deepEqual(await registry.execute("load_skill", args, context()), { ok: false, error: "invalid_arguments" });
  }
  const result = await registry.execute("load_skill", { name }, context());
  checkLoad(result);
});

test("load state is local to each registry, session and run and can be revoked", async () => {
  function instance() {
    const registry = new ToolRegistry();
    for (const tool of new Set(skills.flatMap(s => s.requiredTools))) registry.register({ name: tool, description: "stub",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
      async execute() { return {}; }, validateResult: () => true });
    return { registry, ...registerSkills(registry) };
  }
  const a = instance(), b = instance(), ctx = context();
  const result = await a.registry.execute("load_skill", { name }, ctx);
  assert.ok(result.ok);
  assert.equal(a.loaded(name, ctx.runId, ctx.sessionId), skills[0]);
  assert.equal(a.loaded(name, ctx.runId, randomUUID()), undefined);
  assert.equal(a.loaded(name, randomUUID()), undefined);
  assert.equal(b.loaded(name, ctx.runId), undefined);
  a.clear();
  assert.equal(a.loaded(name, ctx.runId), undefined);
});

function fixture(root: string, steps: MockModelStep[], maxToolCalls?: number) {
  const mock = createMockModelProvider(steps);
  const messages: Parameters<PiModelProvider["streamFn"]>[1]["messages"][] = [];
  const adapter = createPiAdapter({ systemPrompt }, { ...mock, streamFn(model, request, options) {
    messages.push(structuredClone(request.messages));
    return mock.streamFn(model, request, options);
  } });
  const session = createAgentSession(createAgentRuntime(adapter, { ...createWorkspace(root, 10, s => s), maxToolCalls }));
  const events: AgentEvent[] = [];
  session.subscribe(e => { events.push(e); });
  function reply(index: number): ToolResult {
    const last = messages[index].at(-1);
    assert.ok(last?.role === "toolResult" && last.content[0].type === "text");
    return JSON.parse(last.content[0].text);
  }
  return { session, events, messages, reply };
}
const load = (skillName = name) => ({
  calls: [{ id: randomUUID(), name: "load_skill", arguments: { name: skillName } }], tokens: 3,
});
const done = { chunks: ["尚未提交草稿。"], tokens: 5 };

test("Pi receives instructions once per run and never through history, with safe audit events", async t => {
  const { root } = await workspace(t);
  const { session, events, messages, reply } = fixture(root,
    [load(), load(), done, load(), done, load(), done, load("../private"), done]);
  t.after(() => session.dispose());
  const firstSession = session.snapshot().sessionId;
  const first = await session.run("工程表格编目");
  assert.equal(first.toolCalls, 2);
  assert.equal(first.modelRequests, 3);
  assert.equal(first.usage?.totalTokens, 11);
  assert.deepEqual(first.committedIds, []);
  checkLoad(reply(1));
  checkLoad(reply(2), true);
  assert.deepEqual(events.filter(e => e.type === "tool.completed").map(e => [e.runId, e.payload.sessionId, e.payload.metadata]),
    [false, true].map(alreadyLoaded => [first.runId, firstSession, {
      skillName: name, skillVersion: info.version, sourceHash: info.sourceHash, alreadyLoaded,
    }]));
  await session.run("第二轮编目");
  assert.ok(messages[3].every(m => m.role !== "toolResult"));
  checkLoad(reply(4));
  assert.ok(!JSON.stringify(session.history()).includes(instructions.slice(0, 7)));
  await session.reset();
  assert.notEqual(session.snapshot().sessionId, firstSession);
  await session.run("重新编目");
  checkLoad(reply(6));
  await session.run("请求非法技能");
  assert.deepEqual(reply(8), { ok: false, error: "invalid_arguments" });
  const failed = events.find(e => e.type === "tool.failed");
  assert.equal(failed?.payload.metadata?.skillName, "unknown");
  assert.doesNotMatch(JSON.stringify(events), /private|SKILL\.md|instructions|# 工程表格编目/);
});

test("a duplicate load still counts against the tool budget and a failed run grants nothing to the next run", async t => {
  const { root } = await workspace(t);
  const { session, messages, reply } = fixture(root, [load(), load(), load(), done], 1);
  t.after(() => session.dispose());
  const failed = await session.run("编目");
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.code, "tool_limit");
  assert.equal(failed.toolCalls, 1);
  assert.deepEqual(session.history(), []);
  assert.equal((await session.run("重新编目")).status, "completed");
  assert.deepEqual(messages[2].map(m => m.role), ["system", "user"]);
  checkLoad(reply(3));
});

test("CLI lists skill metadata and counts only initial successful loads, reset clears usage", async t => {
  const { root } = await workspace(t);
  const { session } = fixture(root, [load(), load(), done]);
  const input = new PassThrough(), output = new PassThrough();
  let log = "";
  output.on("data", chunk => { log += String(chunk); });
  const closed = runCli({ session, provider: "mock", model: "mock" }, input, output);
  try {
    input.write(`/help\n/skills\n/skills ${name}\n/skills ../private\n`);
    assert.equal(session.snapshot().usage.requests, 0);
    assert.ok(log.includes(info.description) && log.includes(info.version) && log.includes(info.sourceHash));
    for (const tool of skills[0].requiredTools) assert.ok(log.includes(tool));
    assert.match(log, /未注册此 Skill/);
    input.write("工程表格编目\n");
    await setImmediate();
    input.write("/usage\n/reset\n");
    await setImmediate();
    input.write("/status\n");
    assert.match(log, /本轮已加载/);
    assert.match(log, /Skill 加载 1 次[\s\S]*Skill 加载 0 次/);
    assert.doesNotMatch(log, /private|SKILL\.md|instructions|# 工程表格编目/);
  } finally {
    input.end("/exit\n");
    await closed;
  }
});
