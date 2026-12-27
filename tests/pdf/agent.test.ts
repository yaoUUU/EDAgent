import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fstatSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentEvent, ToolResult } from "#contracts";
import { createAgentRuntime, createAgentSession, ToolRegistry } from "#harness";
import { createMockModelProvider, createPiAdapter, type MockModelStep, type PiModelProvider } from "#pi-adapter";
import { PythonRunner } from "#python-runner";
import { runCli } from "#template-cli";
import { createTemplateSession, createWorkspace } from "#template-config";
import { workspace } from "../fixtures/workspace.js";
import { heavyPdf, pdf } from "./fixtures.js";

test("CLI /tools lists the seven Template Agent tools without a model request", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let log = "";
  output.setEncoding("utf8").on("data", chunk => { log += chunk; });
  const cli = createTemplateSession("mock", {});
  const closed = runCli(cli, input, output);
  input.end("/tools\n/exit\n");
  await closed;
  const tools = ["list_workspace_files", "get_document_info", "create_template_task",
    "inspect_document", "inspect_pdf", "scan_pdf", "get_pdf_page"];
  assert.deepEqual(log.match(/^[a-z_]+(?=  )/gm)?.sort(), tools.sort());
  assert.equal(cli.session.snapshot().usage.modelRequests, 0);
});

function agent(t: TestContext, root: string) {
  const steps: MockModelStep[] = [];
  const mock = createMockModelProvider(steps);
  const messages: Parameters<PiModelProvider["streamFn"]>[1]["messages"][] = [];
  const adapter = createPiAdapter({ systemPrompt: "test" }, { ...mock, streamFn(model, ctx, options) {
    messages.push(structuredClone(ctx.messages));
    return mock.streamFn(model, ctx, options);
  } });
  const session = createAgentSession(createAgentRuntime(adapter, createWorkspace(root, 20, s => s)));
  t.after(() => session.dispose());
  const events: AgentEvent[] = [];
  session.subscribe(event => { events.push(event); });

  async function turn(input: string, name: string, args: Record<string, string | number>,
    answer: string, expected: "completed" | "denied" | "model_failure" = "completed") {
    const id = randomUUID();
    const call = { id, name, arguments: args };
    steps.push({ calls: [call], tokens: 2 }, expected === "model_failure" ?
      { error: "failed", tokens: 3 } : { chunks: [answer], tokens: 3 });
    const run = await session.run(input);
    const trace = events.filter(e => e.runId === run.runId);
    assert.equal(trace[0].type, "run.started");
    assert.equal(trace.at(-1)?.type, expected === "model_failure" ? "run.failed" : "run.completed");
    const toolEvents = trace.flatMap(e => "toolName" in e.payload ?
      [[e.type, e.payload.toolName, e.payload.toolCallId]] : []);
    assert.deepEqual(toolEvents, [["tool.started", name, id],
      [expected === "denied" ? "tool.failed" : "tool.completed", name, id]]);
    assert.equal(run.modelRequests, 2);
    assert.equal(run.toolCalls, 1);
    assert.equal(run.usage?.totalTokens, 5);
    assert.equal(run.coverage.totalTokens, 2);
    if (expected === "model_failure") assert.equal(run.status, "failed");
    else {
      assert.equal(run.status, "completed");
      assert.equal(run.message.text, answer);
    }
    const request = messages.at(-2)!;
    const prompt = String(request[0].content);
    assert.ok(request.every(message => message.role !== "toolResult"));
    const sent = messages.at(-1)!;
    const assistant = sent.at(-2);
    assert.ok(assistant?.role === "assistant");
    assert.deepEqual(assistant.content[0], { type: "toolCall", ...call });
    const last = sent.at(-1);
    assert.ok(last?.role === "toolResult" && last.toolCallId === id && last.content[0].type === "text");
    const reply: ToolResult = JSON.parse(last.content[0].text);
    if (expected === "denied") assert.deepEqual(reply, { ok: false, error: "stale_reference" });
    else assert.ok(reply.ok, JSON.stringify(reply));
    return { run, prompt, data: reply.ok ? reply.data : {} };
  }
  return { session, turn, events, messages, steps };
}

test("Pi follows the selected PDF and published artifact across turns, rollback, isolation and reset", async t => {
  const { root, input, names } = await workspace(t);
  const second = "SECOND" + randomUUID();
  const third = "THIRD" + randomUUID();
  const hidden = "LOCAL" + randomUUID();
  const file = pdf({ text: hidden, grids: 2 }, second, third);
  await writeFile(join(input, names[0]), pdf("first"));
  await writeFile(join(input, names[1]), file);
  const sha = createHash("sha256").update(file).digest("hex");
  const { session, turn, events, messages } = agent(t, root);
  const python = t.mock.method(PythonRunner.prototype, "run");
  const listed = await turn("按顺序列出 PDF", "list_workspace_files", { extension: "pdf" }, names.join("、"));
  const files = listed.data.files;
  assert.ok(Array.isArray(files));
  assert.deepEqual(files.map(file => file.name), names);
  const fileId: string = files[1].fileId;
  const info = await turn("第二份能打开吗？有几页？", "inspect_pdf", { fileId }, "可以打开，共 3 页。");
  assert.ok(info.prompt.includes(fileId));
  assert.equal(info.data.fileName, names[1]);
  assert.equal(info.data.sourceSha256, sha);
  assert.equal(info.data.pageCount, 3);
  assert.equal(info.data.allPagesParsed, false);
  const scan = await turn("完整扫描这个文件", "scan_pdf", { fileId }, "已扫描，发现 2 个候选网格片段。");
  assert.ok(scan.prompt.includes('"selected":"' + fileId + '"'));
  assert.equal(scan.data.sourceSha256, sha);
  assert.equal(scan.data.status, "completed");
  assert.equal((scan.data.summary as Record<string, unknown>).candidateTableCount, 2);
  const artifactId = scan.data.artifactId;
  assert.ok(typeof artifactId === "string");
  assert.deepEqual(scan.run.committedIds, [artifactId]);
  assert.ok(python.mock.calls.length >= 2);
  for (const invocation of python.mock.calls.slice(-2)) {
    const [, payload, options] = invocation.arguments;
    assert.ok(Number.isInteger(options?.readFd));
    assert.equal(options?.timeoutMs, "parent");
    assert.ok(options?.signal instanceof AbortSignal);
    assert.ok(!JSON.stringify(payload).includes(names[1]));
  }
  assert.ok(Number.isInteger(python.mock.calls.at(-1)?.arguments[2]?.writeFd));
  const calls = python.mock.calls.length;
  const page = await turn("看看第 2 页", "get_pdf_page", { artifactId, page: 2 }, second);
  assert.ok(page.prompt.includes(artifactId) && page.prompt.includes(fileId));
  assert.equal(page.data.artifactId, artifactId);
  assert.equal(page.data.physicalPage, 2);
  assert.equal(page.data.text, second);
  assert.ok(!JSON.stringify(messages).includes(third));
  const next = await turn("那第 3 页呢？", "get_pdf_page", { artifactId, page: 3 }, third);
  assert.equal(next.data.text, third);
  assert.equal(python.mock.calls.length, calls);
  assert.deepEqual(events.filter(e => e.type === "tool.completed").map(e => e.payload.toolName),
    ["list_workspace_files", "inspect_pdf", "scan_pdf", "get_pdf_page", "get_pdf_page"]);
  const { usage } = session.snapshot();
  assert.deepEqual([usage.requests, usage.modelRequests, usage.toolCalls, usage.tokens.totalTokens], [5, 10, 5, 25]);
  assert.ok(!JSON.stringify(messages).includes(hidden));
  assert.ok(!JSON.stringify(messages).includes(JSON.stringify(root).slice(1, -1)));
  assert.ok(!JSON.stringify(session.history()).includes(artifactId));
  assert.ok(!JSON.stringify(session.history()).includes(fileId));

  const failed = await turn("重新扫描第 1 页", "scan_pdf", { fileId, endPage: 1 }, "", "model_failure");
  const failedId = failed.data.artifactId;
  assert.ok(typeof failedId === "string" && failedId !== artifactId);
  assert.deepEqual(failed.run.committedIds, [failedId]);
  const again = await turn("再看第 2 页", "get_pdf_page", { artifactId, page: 2 }, second);
  assert.ok(again.prompt.includes(artifactId) && !again.prompt.includes(failedId));
  assert.equal(again.data.text, second);
  await turn("读失败轮次的产物", "get_pdf_page", { artifactId: failedId, page: 1 }, "无权访问", "denied");
  const other = agent(t, root);
  const denied = await other.turn("看第 2 页", "get_pdf_page", { artifactId, page: 2 }, "无权访问", "denied");
  assert.ok(!denied.prompt.includes(artifactId));
  await session.reset();
  assert.deepEqual(session.history(), []);
  const reset = await turn("看第 2 页", "get_pdf_page", { artifactId, page: 2 }, "无权访问", "denied");
  assert.ok(!reset.prompt.includes(artifactId) && !reset.prompt.includes(fileId));
  await turn("打开 PDF", "inspect_pdf", { fileId }, "需要重新列举", "denied");
  const saved = JSON.parse(await readFile(join(root, "artifacts", artifactId, "pages", "0002.json"), "utf8"));
  assert.equal(saved.text, second);
});

async function waitFor(condition: () => boolean, description: string) {
  const deadline = Date.now() + 10000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, description);
    await delay(15);
  }
}

const nextPage = "那第3页呢？只查看这一页的文字。";

async function afterSecondPage(t: TestContext, third: Parameters<typeof pdf>[number]) {
  const { root, input, names } = await workspace(t);
  const source = join(input, names[1]);
  await writeFile(source, pdf("封面", { text: "检查记录", grids: 2 }, third));
  const state = agent(t, root);
  const listed = await state.turn("帮我查看工作空间中有哪些PDF文件", "list_workspace_files", { extension: "pdf" }, names.join("、"));
  assert.ok(Array.isArray(listed.data.files));
  const fileId: string = listed.data.files[1].fileId;
  const info = await state.turn("用解析器打开第二份PDF，告诉我它有多少个物理页。", "inspect_pdf", { fileId }, "3 页。");
  assert.equal(info.data.pageCount, 3);
  const scan = await state.turn("完整扫描第二份PDF，告诉我成功解析了多少页，发现多少个候选网格片段。",
    "scan_pdf", { fileId }, "已扫描。");
  const artifactId = scan.data.artifactId;
  assert.ok(typeof artifactId === "string");
  state.steps.push({ calls: [{ id: "second", name: "get_pdf_page", arguments: { artifactId, page: 2 } }] },
    { chunks: ["错误的网格数，每个候选有 99 格。"] });
  const second = await state.session.run("看看第2页有什么内容，每个候选网格有多少个单元格？");
  assert.equal(second.status, "completed");
  assert.match(second.message.text, /检查记录/);
  assert.equal(second.message.text.match(/4 格/g)?.length, 2);
  assert.doesNotMatch(second.message.text, /99 格/);
  state.events.length = 0;
  return { ...state, source, artifactId };
}

test("CLI recovers a skipped page lookup without streaming or saving the invented text", async t => {
  const { session, steps, events, artifactId } = await afterSecondPage(t, "验收意见");
  const before = session.snapshot().usage;
  const registry = t.mock.method(ToolRegistry.prototype, "execute");
  const python = t.mock.method(PythonRunner.prototype, "run");
  steps.push({ chunks: ["无警告，检查", "记录\n第三页", "正文内容"], tokens: 7 });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let log = "";
  stdout.setEncoding("utf8").on("data", chunk => { log += chunk; });
  const closed = runCli({ session, provider: "mock", model: "mock" }, stdin, stdout);
  try {
    stdin.write(nextPage + "\n");
    await waitFor(() => events.some(e => e.type.startsWith("run.") && e.type !== "run.started") &&
      log.endsWith("你 > "), "CLI did not finish the page query");
    assert.equal(registry.mock.calls.length, 1);
    const call = registry.mock.calls[0];
    assert.equal(call.arguments[0], "get_pdf_page");
    const { runId, toolCallId, sessionId } = call.arguments[2];
    assert.equal(sessionId, session.snapshot().sessionId);
    assert.ok(events.every(e => e.runId === runId));
    assert.deepEqual(events.flatMap(e => "toolName" in e.payload ? [[e.type, e.payload.toolCallId]] : []),
      [["tool.started", toolCallId], ["tool.completed", toolCallId]]);
    const reply = await call.result;
    assert.ok(reply?.ok);
    assert.deepEqual([reply.data.artifactId, reply.data.physicalPage, reply.data.text], [artifactId, 3, "验收意见"]);
    assert.equal(python.mock.calls.length, 0);
    const { usage } = session.snapshot();
    assert.deepEqual([usage.requests, usage.toolCalls, usage.completed], [5, 5, 5]);
    assert.deepEqual([usage.requests - before.requests, usage.modelRequests - before.modelRequests,
      usage.toolCalls - before.toolCalls, usage.tokens.totalTokens! - before.tokens.totalTokens!], [1, 1, 1, 7]);
    const final = events.at(-1);
    assert.ok(final?.type === "run.completed");
    assert.ok(final.payload.text.includes("验收意见"));
    assert.deepEqual(session.history().slice(-2).map(m => m.content), [nextPage, final.payload.text]);
    assert.equal(log.split("验收意见").length, 2);
    assert.doesNotMatch(log, /无警告|检查记录|第三页正文内容/);
    const visible = events.flatMap(e => "text" in e.payload ? [e.payload.text] : []).join("");
    assert.doesNotMatch(visible, /无警告|检查记录|第三页正文内容/);
  } finally {
    stdin.end("/exit\n");
    await closed;
  }
});

test("a valid page call supplies the text even when the model adds an invented line", async t => {
  const third = randomUUID();
  const { session, steps, events, artifactId } = await afterSecondPage(t, third);
  steps.push({ calls: [{ id: "third", name: "get_pdf_page", arguments: { artifactId, page: 3 } }], tokens: 2 },
    { chunks: [third, "\n虚构内容"], tokens: 3 });
  const result = await session.run(nextPage);
  assert.equal(result.status, "completed");
  assert.deepEqual([result.modelRequests, result.toolCalls, result.usage?.totalTokens], [2, 1, 5]);
  assert.ok(result.message.text.includes(third));
  assert.doesNotMatch(JSON.stringify(events), /虚构内容/);
  assert.doesNotMatch(result.message.text, /虚构内容/);
  assert.equal(session.history().at(-1)?.content, result.message.text);
  for (const prompt of ["那第 3 页呢？也只查这一页。", "只显示第３页", "第三页写了什么？"]) {
    steps.push({ chunks: ["省略了工具调用"] });
    const repeated = await session.run(prompt);
    assert.equal(repeated.status, "completed");
    assert.equal(repeated.toolCalls, 1);
    assert.equal(repeated.message.text, third);
  }
});

test("a different page or artifact is rejected before dispatch and cannot satisfy a follow-up", async t => {
  const third = randomUUID();
  const { session, steps, events, messages, artifactId } = await afterSecondPage(t, third);
  const registry = t.mock.method(ToolRegistry.prototype, "execute");
  for (const args of [{ artifactId, page: 2 }, { artifactId: randomUUID(), page: 3 }]) {
    events.length = 0;
    steps.push({ calls: [{ id: "wrong", name: "get_pdf_page", arguments: args }] }, { chunks: ["检查记录"] });
    const run = await session.run("那第三页呢？只看原文。");
    assert.equal(run.status, "completed");
    assert.equal(run.message.text, third);
    assert.equal(run.toolCalls, 2);
    assert.deepEqual(events.filter(e => e.type.startsWith("tool.")).map(e => e.type),
      ["tool.started", "tool.failed", "tool.started", "tool.completed"]);
    const sent = messages.at(-1)?.at(-1);
    assert.ok(sent?.role === "toolResult" && sent.isError);
    assert.doesNotMatch(JSON.stringify(sent.content), /检查记录/);
  }
  assert.deepEqual(registry.mock.calls.map(c => c.arguments[1]), [{ artifactId, page: 3 }, { artifactId, page: 3 }]);
});

test("relative pages use the last committed read; failed, cancelled and unrelated turns never trigger a recovery", async t => {
  const { session, steps, events } = await afterSecondPage(t, "验收意见");
  const history = session.history();
  steps.push({ error: "model failed" });
  const failed = await session.run("下一页呢？");
  assert.equal(failed.status, "failed");
  assert.equal(failed.toolCalls, 0);
  steps.push({ chunks: ["编造"] });
  const unsubscribe = session.subscribe(event => {
    if (event.type === "tool.started") session.cancel();
  });
  const cancelled = await session.run("下一页呢？");
  unsubscribe();
  assert.equal(cancelled.status, "cancelled");
  assert.equal(events.at(-1)?.type, "run.cancelled");
  assert.deepEqual(session.history(), history);
  for (const question of ["不要读取第3页。", "如果第3页有表格，该怎么排版？", "比较第2至3页。", "换成第一份文件第3页。"]) {
    steps.push({ chunks: ["请确认需求。"] });
    const other = await session.run(question);
    assert.equal(other.status, "completed");
    assert.equal(other.toolCalls, 0);
    assert.equal(other.message.text, "请确认需求。");
  }
  steps.push({ chunks: ["编造"] }, { chunks: ["编造"] });
  const next = await session.run("下一页呢？");
  assert.equal(next.status, "completed");
  assert.equal(next.message.text, "验收意见");
  const pastEnd = await session.run("再看下一页");
  assert.equal(pastEnd.status, "failed");
  assert.equal(pastEnd.toolCalls, 0);
  assert.doesNotMatch(JSON.stringify(events), /编造/);
});

test("a follow-up without coverage needs a scan of that page before its text can be shown", async t => {
  const { root, input, names } = await workspace(t);
  await writeFile(join(input, names[0]), pdf("first", "real second"));
  const { session, turn, events, steps } = agent(t, root);
  const listed = await turn("列出 PDF", "list_workspace_files", {}, names.join("、"));
  assert.ok(Array.isArray(listed.data.files));
  const fileId: string = listed.data.files[0].fileId;
  await turn("只扫描第 1 页", "scan_pdf", { fileId, endPage: 1 }, "已扫描第一页。");
  steps.push({ chunks: ["编造"] });
  const missing = await session.run("那第 2 页呢？");
  assert.equal(missing.status, "failed");
  assert.equal(missing.toolCalls, 0);
  steps.push({ calls: [{ id: "narrow", name: "scan_pdf", arguments: { fileId, startPage: 2, endPage: 2 } }] },
    { chunks: ["编造"] });
  const scanned = await session.run("那第 2 页呢？");
  assert.equal(scanned.status, "completed");
  assert.equal(scanned.message.text, "real second");
  assert.deepEqual(events.filter(e => e.runId === scanned.runId && e.type === "tool.completed")
    .flatMap(e => "toolName" in e.payload ? [e.payload.toolName] : []), ["scan_pdf", "get_pdf_page"]);
  assert.doesNotMatch(JSON.stringify(events), /编造/);
  steps.push({ chunks: ["编造"] });
  const previous = await session.run("上一页呢？");
  assert.equal(previous.status, "completed");
  assert.equal(previous.message.text, "first");
});

test("blank and long pages cannot be presented as invented or unmarked partial text", async t => {
  const blank = await afterSecondPage(t, "");
  blank.steps.push({ chunks: ["编造"] });
  const empty = await blank.session.run(nextPage);
  assert.equal(empty.status, "completed");
  assert.match(empty.message.text, /no_text/);
  const { session, steps, artifactId } = await afterSecondPage(t, "A".repeat(4000) + "tail");
  steps.push({ calls: [{ id: "first", name: "get_pdf_page", arguments: { artifactId, page: 3 } }] },
    { calls: [{ id: "last", name: "get_pdf_page", arguments: { artifactId, page: 3, offset: 4000 } }] },
    { chunks: ["编造"] });
  const long = await session.run(nextPage);
  assert.equal(long.status, "completed");
  assert.ok(long.message.text.startsWith("A".repeat(4000)));
  assert.match(long.message.text, /截断.*4000/);
  assert.doesNotMatch(long.message.text, /编造/);
});

test("page recovery reports failed parsing and stale sources without committing invented answers", async t => {
  const { session, source, steps, events } = await afterSecondPage(t, { text: "bad", broken: true });
  async function failedLookup() {
    events.length = 0;
    const history = session.history();
    steps.push({ chunks: ["虚构内容"] });
    const run = await session.run(nextPage);
    assert.equal(run.status, "failed");
    assert.equal(run.toolCalls, 1);
    assert.equal(events.at(-1)?.type, "run.failed");
    assert.doesNotMatch(JSON.stringify(events), /虚构内容/);
    assert.deepEqual(session.history(), history);
  }
  await failedLookup();
  assert.ok(events.some(e => e.type === "tool.completed" && e.payload.toolName === "get_pdf_page"));
  steps.push({ chunks: ["虚构内容"] });
  const retry = await session.run("查看第1页的文字。");
  assert.equal(retry.status, "completed");
  assert.ok(retry.message.text.includes("封面"));
  await writeFile(source, pdf("替换后的文件"));
  await failedLookup();
  assert.ok(events.some(e => e.type === "tool.failed" && e.payload.error === "stale_reference"));
});

for (const action of ["/cancel", "/reset", "/exit", "SIGINT"]) {
  test("CLI " + action + " stops a real PDF scan after page output begins", async t => {
    const { root, input, names } = await workspace(t);
    await writeFile(join(input, names[1]), heavyPdf());
    const { session, steps, events, turn } = agent(t, root);
    const listed = await turn("列出 PDF", "list_workspace_files", { extension: "pdf" }, names.join("、"));
    assert.ok(Array.isArray(listed.data.files));
    const fileId: string = listed.data.files[1].fileId;
    const sessionId = session.snapshot().sessionId;
    events.length = 0;
    steps.push({ calls: [{ id: "scanning", name: "scan_pdf", arguments: { fileId } }] });
    const runner = t.mock.method(PythonRunner.prototype, "run");
    const kill = t.mock.method(ChildProcess.prototype, "kill");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let log = "";
    stdout.setEncoding("utf8").on("data", chunk => { log += chunk; });
    const closed = runCli({ session, provider: "mock", model: "mock" }, stdin, stdout);
    try {
      stdin.write("完整扫描第二份 PDF\n");
      // Wait for a real write, independent of interpreter startup speed.
      await waitFor(() => {
        const fd = runner.mock.calls.at(-1)?.arguments[2]?.writeFd;
        return fd !== undefined && fstatSync(fd).size > 0;
      }, "PDF scan did not write a page");
      if (action === "SIGINT") process.emit("SIGINT");
      else stdin.write(action + "\n");
      if (action === "/exit") await closed;
      else await waitFor(() => events.some(e => e.type === "run.cancelled") && log.endsWith("你 > "),
        "CLI did not settle the interrupted run");

      const child = kill.mock.calls[0]?.this;
      assert.ok(child instanceof ChildProcess && child.pid);
      const pid = child.pid;
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      assert.ok(runner.mock.calls[0].arguments[2]?.signal?.aborted);
      assert.deepEqual(events.filter(e => e.type.startsWith("tool.")).map(e => e.type),
        ["tool.started", "tool.cancelled"]);
      assert.deepEqual(events.filter(e => e.type.startsWith("run.")).map(e => e.type),
        ["run.started", "run.cancelled"]);
      assert.equal(events.at(-1)?.type, "run.cancelled");
      assert.deepEqual(await readdir(join(root, "artifacts")), []);
      if (action === "/reset") {
        assert.notEqual(session.snapshot().sessionId, sessionId);
        assert.deepEqual(session.history(), []);
        await turn("查询旧文件", "inspect_pdf", { fileId }, "引用失效", "denied");
      }
      if (action === "/cancel") {
        const count = events.length;
        const retry = await turn("只扫描第 1 页", "scan_pdf", { fileId, endPage: 1 }, "完成");
        assert.equal(retry.data.status, "completed");
        assert.ok(events.slice(count).every(e => e.runId === retry.run.runId));
        assert.deepEqual(await readdir(join(root, "artifacts")), [retry.data.artifactId]);
      }
    } finally {
      if (!stdin.destroyed) stdin.end("/exit\n");
      await closed;
    }
  });
}
