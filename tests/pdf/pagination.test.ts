import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolData, ToolResult } from "#contracts";
import { workspace } from "../fixtures/workspace.js";
import { agent } from "./agent-fixture.js";
import { pdf, unicodePdf } from "./fixtures.js";

async function open(t: TestContext, root: string) {
  const state = agent(t, root);
  const { session, turn, registry, steps, messages, events } = state;
  const listed = await turn("列出 PDF", "list_workspace_files", { extension: "pdf" }, "列表");
  assert.ok(Array.isArray(listed.data.files));
  const fileId: string = listed.data.files[0].fileId;
  const otherId: string = listed.data.files[1].fileId;
  const { data: { artifactId } } = await turn("扫描第一份", "scan_pdf", { fileId }, "已扫描");
  assert.ok(typeof artifactId === "string");
  const execute = t.mock.method(registry, "execute");

  async function query(input: string, modelArgs?: Record<string, string | number>) {
    if (modelArgs) steps.push({ calls: [{ id: "page", name: "get_pdf_page", arguments: modelArgs }], tokens: 2 });
    steps.push({ chunks: ["虚构的下一段"], tokens: 3 });
    const run = await session.run(input);
    assert.equal(run.status, "completed", input);
    const trace = events.filter(e => e.runId === run.runId);
    assert.doesNotMatch(JSON.stringify(trace), /虚构的下一段/);
    assert.equal(session.history().at(-1)?.content, run.message.text);
    const calls = execute.mock.calls.filter(c => c.arguments[2].runId === run.runId);
    assert.equal(calls.length, 1, input);
    assert.equal(calls[0].arguments[0], "get_pdf_page");
    const result = await calls[0].result;
    assert.ok(result?.ok);
    if (modelArgs) {
      // Reject before execution or correct the bad parameters before the model sees any data.
      const last = messages.at(-1)?.at(-1);
      assert.ok(last?.role === "toolResult" && last.content[0].type === "text");
      const sent: ToolResult = JSON.parse(last.content[0].text);
      if (sent.ok) assert.deepEqual(sent.data, result.data);
      else assert.deepEqual(sent, { ok: false, error: "invalid_arguments" });
      assert.deepEqual([run.toolCalls, run.modelRequests, run.usage?.totalTokens], [sent.ok ? 1 : 2, 2, 5]);
    } else {
      assert.deepEqual([run.toolCalls, run.modelRequests, run.usage?.totalTokens], [1, 1, 3]);
    }
    return { args: calls[0].arguments[1], data: result.data, answer: run.message.text };
  }

  async function finished(input: string) {
    steps.push({ chunks: ["虚构的下一段"] });
    const run = await session.run(input);
    assert.equal(run.status, "completed");
    assert.match(run.message.text, /读完|已完|没有更多|无更多|已结束|已全部|已到.*末尾/);
    assert.doesNotMatch(run.message.text, /虚构的下一段/);
    for (const call of execute.mock.calls.filter(c => c.arguments[2].runId === run.runId)) {
      const result = await call.result;
      assert.ok(result?.ok);
      assert.ok(!result.data.text);
      assert.deepEqual(result.data.candidateTables ?? [], []);
    }
  }
  return { ...state, fileId, otherId, artifactId, query, finished };
}

async function scanned(t: TestContext, bytes: Buffer) {
  const { input, names, root } = await workspace(t);
  await writeFile(join(input, names[0]), bytes);
  return { ...await open(t, root), root, path: join(input, names[0]) };
}

test("a continuation never replays the finished branch or trusts a replaced file at EOF", async t => {
  const { session, query, path, steps } = await scanned(t, pdf({ text: "abc", grids: 22 }));
  const first = await query("第1页的文字和网格");
  assert.equal(first.data.nextOffset, null);
  assert.equal(first.data.nextCandidateOffset, 20);
  const rest = await query("继续读取");
  assert.equal(rest.data.mode, "tables");
  assert.deepEqual(indices(rest.data), [20, 21]);
  assert.ok(!("text" in rest.data));
  const history = session.history();
  await writeFile(path, pdf("replacement"));
  steps.push({ chunks: ["编造"] });
  const end = await session.run("还有吗");
  assert.equal(end.status, "failed");
  assert.equal(end.error.code, "stale_reference");
  assert.deepEqual(session.history(), history);
});

test("an explicit slice overrides a stale model offset and an excessive limit, even mid-page", async t => {
  const { query, artifactId, finished } = await scanned(t, pdf("before", "beginMIDend", "after"));
  const slice = await query("第2页的文字从 offset=5 limit=3 继续读取",
    { artifactId, page: 2, mode: "text", offset: 0, limit: 4000 });
  assert.partialDeepStrictEqual(slice.args, { artifactId, page: 2, mode: "text", offset: 5, limit: 3 });
  assert.equal(slice.data.text, "MID");
  assert.doesNotMatch(slice.answer, /before|begin|end|after/);
  assert.equal((await query("继续读取")).data.text, "end");
  await finished("继续读取");
  await finished("还有吗");
});

test("natural follow-ups traverse over 8000 code points once, despite a wrong model offset", async t => {
  const text = "A".repeat(4000) + "B".repeat(4000) + "last";
  const { query, artifactId, finished } = await scanned(t, pdf(text));
  const first = await query("查看第1页文字");
  const second = await query("继续下一段", { artifactId, page: 1, offset: 0 });
  const third = await query("从上次截断的位置继续");
  assert.deepEqual([first.data.offset, second.data.offset, third.data.offset], [0, 4000, 8000]);
  assert.equal([first, second, third].map(r => r.data.text).join(""), text);
  assert.doesNotMatch(second.answer, /AAA|last/);
  await finished("还有吗");
});

test("text offset and limit count Unicode code points including a combining mark", async t => {
  const { query, artifactId } = await scanned(t, unicodePdf());
  const first = await query("只看第1页文字 offset=1 limit=2");
  assert.partialDeepStrictEqual(first.args, { artifactId, page: 1, mode: "text", offset: 1, limit: 2 });
  assert.partialDeepStrictEqual(first.data, { textLength: 5, text: "😀e", nextOffset: 3 });
  assert.doesNotMatch(first.answer, /甲|乙|�/);
  const next = await query("还有吗");
  assert.equal(next.data.offset, 3);
  assert.equal(next.data.text, "\u0301乙");
  assert.equal(next.data.nextOffset, null);
});

function indices(data: ToolData) {
  assert.ok(Array.isArray(data.candidateTables));
  return data.candidateTables.map(c => c.candidateIndex);
}

test("relative pages inherit the requested mode, reset offsets and honor an explicit change", async t => {
  const { query, artifactId, messages } = await scanned(t, pdf(
    { text: "FIRST-PRIVATE", grids: 22 }, { text: "SECOND-PRIVATE", grids: 23 }));
  const first = await query("只看第1页网格，不要返回正文。");
  assert.equal(first.data.nextCandidateOffset, 20);
  const second = await query("下一页。", { artifactId, page: 2, mode: "all", offset: 1, candidateOffset: 20 });
  assert.deepEqual(second.args, { artifactId, page: 2, mode: "tables", candidateOffset: 0, candidateLimit: 20 });
  assert.equal(indices(second.data)[0], 0);
  assert.doesNotMatch(JSON.stringify(messages.at(-1)?.at(-1)), /PRIVATE|textLength|hasText/);
  const rest = await query("继续读取", { artifactId, page: 2 });
  assert.deepEqual(indices(rest.data), [20, 21, 22]);
  const back = await query("继续看上一页，candidateLimit=2", { artifactId, page: 1, mode: "text" });
  assert.deepEqual(indices(back.data), [0, 1]);
  assert.equal((await query("下一页只告诉我网格数量")).data.mode, "summary");
  assert.equal((await query("上一页", { artifactId, page: 1 })).data.mode, "summary");
  const text = await query("下一页只看文字，limit=3");
  assert.equal(text.data.text, "SEC");
  const previous = await query("上一页", { artifactId, page: 1, mode: "all", offset: 3 });
  assert.partialDeepStrictEqual(previous.data, { mode: "text", offset: 0, text: "FIRST-PRIVATE" });
  assert.ok(!("candidateTableCount" in previous.data));
});

test("finishing one branch of an all-mode read does not narrow the next page", async t => {
  const { query } = await scanned(t, pdf({ text: "one", grids: 21 }, { text: "two", grids: 1 }));
  await query("第1页的文字和网格");
  assert.equal((await query("继续读取")).data.mode, "tables");
  const next = await query("继续看下一页");
  assert.partialDeepStrictEqual(next.data, { mode: "all", offset: 0, text: "two", candidateOffset: 0 });
  assert.deepEqual(indices(next.data), [0]);
});

test("remaining grids include each candidate once and never expose the text", async t => {
  const { query, artifactId, finished } = await scanned(t, pdf({ text: "SECRET", grids: 43 }));
  const first = await query("只看第1页网格");
  assert.equal(first.data.nextCandidateOffset, 20);
  const second = await query("继续查看剩余候选网格", { artifactId, page: 1, mode: "tables", candidateOffset: 19 });
  assert.equal(second.data.candidateOffset, 20);
  assert.equal(second.data.nextCandidateOffset, 40);
  const last = await query("还有吗");
  assert.equal(last.data.nextCandidateOffset, null);
  const pages = [first, second, last];
  assert.deepEqual(pages.flatMap(r => indices(r.data)), Array.from({ length: 43 }, (_, i) => i));
  for (const { data, answer } of pages) {
    assert.ok(!("text" in data));
    assert.doesNotMatch(answer, /SECRET/);
  }
  await finished("继续查看剩余候选网格");
});

test("text and candidate continuations honor all four explicit parameters and keep separate offsets", async t => {
  const { query, artifactId, finished } = await scanned(t, pdf({ text: "abcdef", grids: 24 }));
  const both = await query("看第1页的文字和网格 offset=1 limit=2 candidateOffset=18 candidateLimit=4");
  assert.partialDeepStrictEqual(both.args,
    { artifactId, page: 1, mode: "all", offset: 1, limit: 2, candidateOffset: 18, candidateLimit: 4 });
  assert.partialDeepStrictEqual(both.data, { text: "bc", nextOffset: 3, nextCandidateOffset: 22 });
  assert.deepEqual(indices(both.data), [18, 19, 20, 21]);
  const grids = await query("继续查看剩余候选网格");
  assert.deepEqual(indices(grids.data), [22, 23]);
  assert.ok(!("text" in grids.data));
  await finished("继续查看剩余候选网格");
  const text = await query("继续读取文字 limit=3");
  assert.equal(text.data.text, "def");
  assert.ok(!("candidateTables" in text.data));
  await finished("继续读取");
});

test("a failed query, a model failure and cancellation after a real read roll back the cursor", async t => {
  const { query, session, steps, artifactId, events } = await scanned(t, pdf("beginTAIL", "unrelated"));
  assert.equal((await query("只看第1页文字 limit=5")).data.text, "begin");
  const history = session.history();
  steps.push({ chunks: ["越界"] });
  const invalid = await session.run("第1页文字 offset=999");
  assert.equal(invalid.status, "failed");
  assert.equal(invalid.error.code, "invalid_arguments");
  steps.push({ calls: [{ id: "valid", name: "get_pdf_page", arguments: { artifactId, page: 2, mode: "text" } }] },
    { error: "model failure" });
  const failure = await session.run("只看第2页文字");
  assert.equal(failure.status, "failed");
  assert.ok(events.some(e => e.runId === failure.runId && e.type === "tool.completed"));
  const unsubscribe = session.subscribe(e => { if (e.type === "tool.completed") session.cancel(); });
  steps.push({ chunks: ["取消"] });
  const cancelled = await session.run("继续读取");
  unsubscribe();
  assert.equal(cancelled.status, "cancelled");
  assert.equal(events.at(-1)?.type, "run.cancelled");
  assert.deepEqual(session.history(), history);
  const retry = await query("继续读取");
  assert.partialDeepStrictEqual(retry.data, { physicalPage: 1, offset: 5, text: "TAIL" });
});

test("page and file changes, rescan, listing refresh and reset invalidate prior continuation targets", async t => {
  const { query, session, turn, steps, otherId, fileId, artifactId } = await scanned(t, pdf("beginTAIL", "nextEND"));
  const start = "只看第1页文字 limit=5";
  async function cleared() {
    steps.push({ chunks: ["请指定页码。"] });
    const run = await session.run("继续读取");
    assert.equal(run.toolCalls, 0);
    assert.doesNotMatch(JSON.stringify(run), /TAIL|nextEND/);
  }
  await query(start);
  await query("只看第2页文字 limit=4");
  assert.partialDeepStrictEqual((await query("继续读取")).data, { physicalPage: 2, offset: 4, text: "END" });
  await query(start);
  await turn("换成第二份文件", "get_document_info", { fileId: otherId }, "已切换");
  await cleared();
  await turn("切回第一份文件", "get_document_info", { fileId }, "已切换");
  await cleared();
  await query(start);
  const scan = await turn("重新扫描第一份文件", "scan_pdf", { fileId }, "已重新扫描");
  assert.notEqual(scan.data.artifactId, artifactId);
  await cleared();
  assert.equal((await query(start)).data.artifactId, scan.data.artifactId);
  const refreshed = await turn("刷新文件列表", "list_workspace_files", {}, "列表已刷新");
  await cleared();
  await turn("查询旧引用", "get_pdf_page", { artifactId, page: 1 }, "引用失效", "denied");
  assert.ok(Array.isArray(refreshed.data.files));
  await turn("扫描第一份", "scan_pdf", { fileId: refreshed.data.files[0].fileId }, "已扫描");
  await query(start);
  await session.reset();
  assert.deepEqual(session.history(), []);
  await cleared();
});

test("two sessions on the same file do not share text offsets or artifact references", async t => {
  const a = await scanned(t, pdf("12345678"));
  const b = await open(t, a.root);
  assert.notEqual(a.artifactId, b.artifactId);
  await a.query("第1页文字 limit=2");
  await b.query("第1页文字 limit=6");
  const [first, second] = await Promise.all([a.query("继续读取 limit=2"), b.query("继续读取 limit=2")]);
  assert.partialDeepStrictEqual(first.data, { artifactId: a.artifactId, offset: 2, text: "34" });
  assert.partialDeepStrictEqual(second.data, { artifactId: b.artifactId, offset: 6, text: "78" });
});
