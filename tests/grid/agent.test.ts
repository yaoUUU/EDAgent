import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolResult } from "#contracts";
import { PythonRunner } from "#python-runner";
import { workspace } from "../fixtures/workspace.js";
import { agent } from "../pdf/agent-fixture.js";
import { pdf } from "../pdf/fixtures.js";
import { formPdf } from "./fixtures.js";

const extractPrompt = "提取第1页第一个表格的单元格结构。";
const facts = "这张表有多少个单元格？有哪些合并区域？";
const first = "前10个单元格的文字是什么？";
const next = "继续看后面的10个。";
const draft = "共 999 个单元格，全是填写区。";

async function scanned(t: TestContext, bytes = formPdf(), cellCount = 30) {
  const { root, input, names } = await workspace(t);
  await writeFile(join(input, names[0]), bytes);
  const state = agent(t, root);
  const { data: { files } } = await state.turn("列出 PDF", "list_workspace_files", {}, "完成");
  assert.ok(Array.isArray(files));
  const { data: { artifactId } } = await state.turn("扫描第一份", "scan_pdf", { fileId: files[0].fileId }, "完成");
  assert.ok(typeof artifactId === "string");
  const page = { id: "locate", name: "get_pdf_page", arguments: { artifactId, page: 1, mode: "tables", candidateLimit: 1 } };
  const extract = { id: "extract", name: "extract_pdf_grid", arguments: { artifactId, physicalPage: 1, candidateId: "p1-t0" } };
  const reply = () => {
    const last = state.messages.at(-1)?.at(-1);
    assert.ok(last?.role === "toolResult" && last.content[0].type === "text");
    const result: ToolResult = JSON.parse(last.content[0].text);
    assert.ok(result.ok);
    return result.data;
  };
  async function publish() {
    state.steps.push({ calls: [page], tokens: 2 }, { calls: [extract], tokens: 3 }, { chunks: [draft], tokens: 5 });
    const run = await state.session.run(extractPrompt);
    assert.equal(run.status, "completed");
    assert.ok(run.message.text.includes("，" + cellCount + " 个实际单元格"));
    assert.deepEqual([run.modelRequests, run.toolCalls, run.usage?.totalTokens, run.coverage.totalTokens], [3, 2, 10, 3]);
    const data = reply();
    assert.ok(typeof data.gridArtifactId === "string");
    assert.deepEqual(run.committedIds, [data.gridArtifactId]);
    return data.gridArtifactId;
  }
  return { ...state, files, artifactId, page, extract, publish, reply };
}

async function longCells(t: TestContext) {
  const bytes = pdf({ grids: 2, commands: [
    "BT /F 0.02 Tf 38 685 Td (" + "A".repeat(2000) + "X".repeat(50) + ") Tj ET",
    "BT /F 0.01 Tf 78 685 Td (" + "B".repeat(4000) + "Y".repeat(50) + ") Tj ET",
    "BT /F 6 Tf 38 665 Td (later) Tj ET",
  ].join("\n") });
  const state = await scanned(t, bytes, 4);
  const gridArtifactId = await state.publish();
  // Pi deliberately requests a different scope. Inspect what the provider actually received.
  const call = { id: "read", name: "get_pdf_grid", arguments: { gridArtifactId, mode: "structure", limit: 100 } };
  async function read(input: string) {
    state.steps.push({ calls: [call] }, { chunks: [draft] });
    const result = await state.session.run(input);
    assert.equal(result.status, "completed");
    const data = state.reply();
    assert.equal(data.mode, "cells");
    assert.ok(Array.isArray(data.cells));
    return { data, cells: data.cells, text: result.message.text };
  }
  return { ...state, read, call, gridArtifactId };
}

test("a 2050-character real cell continues past the list end, including after model failure and cancellation", async t => {
  const { read, steps, session, call } = await longCells(t);
  const start = await read("只看c1单元格的文字。");
  assert.equal(start.data.nextOffset, null);
  assert.equal(start.cells[0].text, "A".repeat(2000));
  assert.match(start.text, /textOffset=2000/);
  const history = session.history();
  steps.push({ calls: [call] }, { error: "failure" });
  assert.equal((await session.run("继续读取。")).status, "failed");
  const stop = session.subscribe(event => { if (event.type === "tool.completed") session.cancel(); });
  steps.push({ calls: [call] });
  assert.equal((await session.run("继续读取。")).status, "cancelled");
  stop();
  assert.deepEqual(session.history(), history);
  const end = await read("继续读取。");
  assert.equal(end.cells.length, 1);
  assert.partialDeepStrictEqual(end.cells[0], { cellId: "c1", textOffset: 2000, text: "X".repeat(50), nextTextOffset: null });
  assert.ok(end.text.includes("X".repeat(50)));
  assert.doesNotMatch(end.text, /AAA|没有更多单元格|999/);
  assert.match((await read("继续读取。")).text, /文字已读完/);
});

test("two truncated cells require clarification, preserve separate text positions and resume the original list", async t => {
  const { read, steps, session, call, messages } = await longCells(t);
  const firstTwo = await read("前2个单元格的文字");
  assert.equal(firstTwo.data.nextOffset, 2);
  assert.deepEqual(firstTwo.cells.map(c => c.nextTextOffset), [2000, 2000]);
  steps.push({ calls: [call] }, { chunks: [draft] });
  const unclear = await session.run("继续读取。");
  assert.equal(unclear.status, "completed");
  assert.match(unclear.message.text, /请指定.*c1.*c2/);
  const rejected = messages.at(-1)?.at(-1);
  assert.ok(rejected?.role === "toolResult" && rejected.isError);
  assert.doesNotMatch(JSON.stringify(rejected), /AAA|BBB|later/);
  const middle = await read("C2。");
  assert.partialDeepStrictEqual(middle.cells[0], { cellId: "c2", textOffset: 2000, nextTextOffset: 4000 });
  assert.equal((await read("继续读取")).cells[0].text, "Y".repeat(50));
  assert.equal((await read("继续读取 c1 单元格的文字。")).cells[0].text, "X".repeat(50));
  const list = await read("继续看后面的2个单元格");
  assert.equal(list.data.offset, 2);
  assert.deepEqual(list.cells.map(c => c.cellId), ["c3", "c4"]);
  assert.match(list.text, /later/);
  await read("前2个单元格的文字");
  steps.push({ chunks: [draft] });
  const skipped = await session.run("继续看后面的2个。");
  assert.equal(skipped.status, "completed");
  assert.equal(skipped.toolCalls, 1);
  assert.match(skipped.message.text, /later/);
  assert.doesNotMatch(skipped.message.text, /请指定|AAA|BBB|999/);
});

test("cell, grid and file switches plus reset discard the previous text continuation", async t => {
  const { read, turn, session, steps, files, artifactId, gridArtifactId } = await longCells(t);
  await read("只看 c1 单元格的文字");
  assert.equal((await read("只看 c3 单元格的文字")).cells[0].text, "later");
  assert.deepEqual((await read("继续读取")).cells, []);
  await read("只看 c1 单元格的文字");
  const second = await turn("提取另一个候选", "extract_pdf_grid", { artifactId, physicalPage: 1, candidateId: "p1-t1" }, "完成");
  assert.notEqual(second.data.gridArtifactId, gridArtifactId);
  steps.push({ chunks: [draft] });
  const retry = await session.run("继续 c1");
  assert.equal(retry.status, "completed");
  assert.match(retry.message.text, /没有该单元格的文字续读位置/);
  assert.equal(retry.toolCalls, 0);
  await turn("回到第一个候选", "get_pdf_grid", { gridArtifactId, mode: "cells", cellId: "c1" }, "完成");
  for (const index of [1, 0]) await turn("切换文档", "get_document_info", { fileId: files[index].fileId }, "完成");
  steps.push({ chunks: [draft] });
  assert.equal((await session.run("继续读取")).toolCalls, 0);
  await turn("重新选取", "get_pdf_grid", { gridArtifactId, mode: "cells", cellId: "c1" }, "完成");
  await session.reset();
  await turn("继续读取", "get_pdf_grid", { gridArtifactId, mode: "cells", cellId: "c1", textOffset: 2000 }, "已失效", "denied");
});

test("Pi receives a real candidate, a verified summary and only requested grid data across turns", async t => {
  const { artifactId, publish, messages, steps, events, session, registry, reply } = await scanned(t);
  const python = t.mock.method(PythonRunner.prototype, "run");
  const calls = t.mock.method(registry, "execute");
  const gridArtifactId = await publish();
  const received = messages.at(-1)!.filter(m => m.role === "toolResult");
  assert.deepEqual(received.map(r => r.toolCallId), ["locate", "extract"]);
  // UUIDs, timestamps and raw coordinates may legitimately contain the digits 999.
  assert.doesNotMatch(JSON.stringify(received), /检查项目|Outside|glyphs|999 个单元格/);
  const part = received[0].content[0];
  assert.ok(part.type === "text");
  const selected = JSON.parse(part.text).data.candidateTables[0];
  assert.deepEqual(python.mock.calls[0].arguments[1].candidate, selected);
  assert.deepEqual(calls.mock.calls[1].arguments[1], { artifactId, physicalPage: 1, candidateId: selected.candidateId });
  assert.equal(reply().cellCount, 30);
  assert.equal(reply().emptyCellCount, 13);

  for (const [input, mode, offset, count] of [[facts, "structure", 0, 4], [first, "cells", 0, 10],
    [next, "cells", 10, 10]] as const) {
    steps.push({ calls: [{ id: "wrong-scope", name: "get_pdf_grid",
      arguments: { gridArtifactId, mode: "evidence", offset: 0, limit: 100 } }], tokens: 2 },
      { chunks: [draft], tokens: 3 });
    const run = await session.run(input);
    assert.equal(run.status, "completed");
    assert.deepEqual([run.modelRequests, run.toolCalls, run.usage?.totalTokens], [2, 1, 5]);
    const data = reply();
    assert.partialDeepStrictEqual(data, { gridArtifactId, mode, offset, returned: count });
    assert.ok(Array.isArray(data.cells));
    if (mode === "structure") {
      assert.ok(data.cells.every(c => !("text" in c) && (c.columnSpan > 1 || c.rowSpan > 1)));
      assert.match(run.message.text, /30 个实际单元格.*4 个合并格/);
    } else {
      assert.deepEqual(data.cells.map(c => c.cellId), Array.from({ length: count }, (_, i) => "c" + (offset + i + 1)));
      assert.equal(data.nextOffset, offset + count);
      assert.match(run.message.text, offset ? /合格/ : /检查项目/);
      assert.doesNotMatch(JSON.stringify(data), offset ? /检查项目|Outside|glyphs/ : /合格|Outside|glyphs/);
    }
    assert.equal(session.history().at(-1)?.content, run.message.text);
  }
  assert.deepEqual(calls.mock.calls.map(c => c.arguments[0]), ["get_pdf_page", "extract_pdf_grid",
    "get_pdf_grid", "get_pdf_grid", "get_pdf_grid"]);
  assert.equal(python.mock.calls.length, 1);
  assert.doesNotMatch(JSON.stringify(events), /999 个单元格|填写区|Outside/);
  for (const e of events) if ("text" in e.payload) assert.doesNotMatch(e.payload.text, /999/);
  const usage = session.snapshot().usage;
  assert.deepEqual([usage.requests, usage.toolCalls, usage.modelRequests, usage.tokens.totalTokens], [6, 7, 13, 35]);
});

test("an omitted extraction or a mismatched candidate cannot publish or endorse the draft", async t => {
  const { session, steps, extract, page, messages } = await scanned(t);
  const history = session.history();
  const python = t.mock.method(PythonRunner.prototype, "run");
  for (const change of [undefined, { candidateId: "p1-t1" }, { artifactId: randomUUID() }]) {
    steps.push({ calls: [page] });
    if (change) steps.push({ calls: [{ ...extract, arguments: { ...extract.arguments, ...change } }] });
    steps.push({ chunks: [draft] });
    const run = await session.run(extractPrompt);
    assert.equal(run.status, "failed");
    assert.equal(run.toolCalls, change ? 2 : 1);
    assert.deepEqual(run.committedIds, []);
    assert.deepEqual(session.history(), history);
    const result = messages.at(-1)!.at(-1);
    assert.ok(result?.role === "toolResult" && result.isError === !!change);
  }
  assert.equal(python.mock.calls.length, 0);
});

test("a single-cell evidence request and its continuation cannot be widened to other cells", async t => {
  const { publish, session, steps, reply } = await scanned(t);
  const gridArtifactId = await publish();
  for (const input of ["只看 c1 单元格的字形颜色。", "继续读取"]) {
    steps.push({ calls: [{ name: "get_pdf_grid", id: "wide", arguments: {
      gridArtifactId, mode: "cells", cellId: "c2", limit: 100 } }] }, { chunks: [draft] });
    const run = await session.run(input);
    assert.equal(run.status, "completed");
    const data = reply();
    assert.ok(data.mode === "evidence" && Array.isArray(data.glyphs));
    assert.deepEqual(data.glyphs.map(g => g.text), input === "继续读取" ? [] : [..."检查项目"]);
    assert.ok(!("edges" in data) && !("images" in data) && !("cells" in data));
  }
});

test("a missed read recovers once, failed reads roll back and page restrictions cannot be bypassed via grid tools", async t => {
  const { publish, session, steps, messages, events, extract } = await scanned(t);
  const gridArtifactId = await publish();
  const call = { id: "read", name: "get_pdf_grid", arguments: { gridArtifactId, mode: "cells" } };
  steps.push({ chunks: [draft], tokens: 5 });
  const recovered = await session.run(first);
  assert.equal(recovered.status, "completed");
  assert.deepEqual([recovered.modelRequests, recovered.toolCalls, recovered.usage?.totalTokens], [1, 1, 5]);
  assert.match(recovered.message.text, /检查项目/);
  const history = session.history();
  steps.push({ calls: [call] }, { error: "failure" });
  assert.equal((await session.run(next)).status, "failed");
  assert.deepEqual(session.history(), history);
  steps.push({ chunks: [draft] });
  const retry = await session.run(next);
  assert.equal(retry.status, "completed");
  assert.match(retry.message.text, /c11 .*合格/);
  assert.doesNotMatch(retry.message.text, /检查项目|999/);
  steps.push({ calls: [call, extract] }, { chunks: ["无法查页"] });
  const restricted = await session.run("只查询第1页和第3页的网格数量，不要正文。");
  assert.equal(restricted.toolCalls, 2);
  const results = messages.at(-1)!.filter(m => m.role === "toolResult");
  assert.ok(results.length === 2 && results.every(m => m.isError));
  assert.doesNotMatch(JSON.stringify(results), /检查项目|Outside|candidateId|cells/);
  assert.ok(!events.some(e => e.runId === restricted.runId && e.type === "tool.completed"));
});
