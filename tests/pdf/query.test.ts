import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ToolResult } from "#contracts";
import { runCli } from "#template-cli";
import { workspace } from "../fixtures/workspace.js";
import { agent } from "./agent-fixture.js";
import { pdf } from "./fixtures.js";

const body = "PRIVATE-BODY";
const invention = "编造的 99 个网格";

async function scanned(t: TestContext, maxToolCalls?: number) {
  const { root, input, names } = await workspace(t);
  await writeFile(join(input, names[0]), pdf({ text: body, grids: 2 }, "A".repeat(4000) + "tail", "third", "fourth"));
  const state = agent(t, root, maxToolCalls);
  const { data } = await state.turn("列出 PDF", "list_workspace_files", {}, "已列举");
  assert.ok(Array.isArray(data.files));
  const scan = await state.turn("扫描第一份", "scan_pdf", { fileId: data.files[0].fileId }, "已扫描");
  const artifactId = scan.data.artifactId;
  assert.ok(typeof artifactId === "string");
  state.events.length = 0;
  return { ...state, artifactId };
}

for (const [query, mode] of [
  ["只看第1页网格，不要返回正文。", "tables"],
  ["第1页只查网格，别查正文。", "tables"],
  ["只看第1页文字，忽略表格。", "text"],
  ["只查询第1页有多少个网格", "summary"],
  ["第1页的原文和候选网格都要看", "all"],
] as const) test("Pi ToolResult and visible reply respect " + query, async t => {
  const { session, messages, events, steps, artifactId } = await scanned(t);
  steps.push({ calls: [{ name: "get_pdf_page", id: "read", arguments: { artifactId, page: 1 } }], tokens: 2 },
    { chunks: [body, invention], tokens: 3 });
  const run = await session.run(query);
  assert.equal(run.status, "completed");
  const sent = messages.at(-1)?.at(-1);
  assert.ok(sent?.role === "toolResult" && !sent.isError && sent.content[0].type === "text");
  const reply: ToolResult = JSON.parse(sent.content[0].text);
  assert.ok(reply.ok);
  const text = mode === "text" || mode === "all";
  const grids = mode === "tables" || mode === "all";
  assert.equal("text" in reply.data, text);
  assert.equal("candidateTables" in reply.data, grids);
  assert.equal("candidateTableCount" in reply.data, mode !== "text");
  assert.equal(reply.data.mode, mode);
  assert.equal(run.message.text.includes(body), text);
  assert.equal(run.message.text.includes("边界框"), grids);
  assert.equal(run.message.text.includes("2 个候选网格片段"), mode !== "text");
  assert.deepEqual([run.modelRequests, run.toolCalls, run.usage?.totalTokens, run.coverage.totalTokens], [2, 1, 5, 2]);
  assert.deepEqual(events.flatMap(e => "text" in e.payload ? [e.payload.text] : []), Array(3).fill(run.message.text));
  assert.ok(!JSON.stringify(events).includes(invention));
  assert.equal(session.history().at(-1)?.content, run.message.text);
});

test("missed offset=4000 reads only tail from the second page", async t => {
  const { session, registry, steps, artifactId } = await scanned(t);
  steps.push({ chunks: [invention] }, { chunks: [invention], tokens: 7 });
  const first = await session.run("只看第2页文字");
  assert.equal(first.status, "completed");
  assert.match(first.message.text, /截断.*4000/);
  const calls = t.mock.method(registry, "execute");
  const run = await session.run("第2页的文字从 offset=4000 继续读取");
  assert.equal(run.status, "completed");
  assert.equal(calls.mock.calls.length, 1);
  const lookup = calls.mock.calls[0];
  const result = await lookup.result;
  assert.ok(result?.ok);
  assert.equal(result.data.text, "tail");
  assert.deepEqual([result.data.artifactId, result.data.physicalPage, result.data.mode, result.data.offset,
    result.data.nextOffset], [artifactId, 2, "text", 4000, null]);
  assert.match(run.message.text, /tail/);
  assert.doesNotMatch(run.message.text, /AAAA|编造/);
  assert.deepEqual([run.modelRequests, run.toolCalls, run.usage?.totalTokens], [1, 1, 7]);
});

test("missed equivalent page facts share one target and distinguish candidate fragments from business tables", async t => {
  const { session, registry, steps, events, artifactId } = await scanned(t);
  const calls = t.mock.method(registry, "execute");
  for (const [input, mode] of [
    ["第1页有几个候选网格？", "summary"],
    ["第1页的表格有多少个？", "summary"],
    ["看看第1页有哪些表格。", "tables"],
    ["只告诉我第1页的表格数量。", "summary"],
    ["第1页有没有网格？", "summary"],
    ["第1页网格片段数量", "summary"],
    ["第1页只看统计", "summary"],
    ["第1页只看网格，不需要文字", "tables"],
    ["只看第1页网格；不要正文", "tables"],
    ["只看第1页网格即可", "tables"],
    ["第1页的内容，只看网格", "tables"],
    ["第1页有表格吗？", "summary"],
    ["第1页只看网格数量，不要表格明细。", "summary"],
    ["第1页只看网格数量，不需要文字和候选详情。", "summary"],
    ["只看第1页原文，不要返回表格", "text"],
    ["第1页只看文字和网格", "all"],
    ["第1页不要正文，只告诉我数量", "summary"],
  ]) {
    steps.push({ chunks: [invention] });
    const run = await session.run(input);
    assert.equal(run.status, "completed");
    assert.equal(run.toolCalls, 1, input);
    const call = calls.mock.calls.at(-1)!;
    assert.equal(call.arguments[2].runId, run.runId);
    const reply = await call.result;
    assert.ok(reply?.ok);
    assert.deepEqual([reply.data.mode, reply.data.artifactId, reply.data.physicalPage], [mode, artifactId, 1], input);
    assert.equal("text" in reply.data, mode === "text" || mode === "all", input);
    assert.equal("candidateTables" in reply.data, mode === "tables" || mode === "all", input);
    if (mode !== "text") assert.match(run.message.text, /2 个候选网格片段.*工程业务表格/s);
  }
  assert.ok(!JSON.stringify(events).includes(invention));
});

test("ambiguous scope, conflicting parameters and invalid pagination cannot expand the read", async t => {
  const { session, steps, messages, artifactId } = await scanned(t);
  const history = session.history();
  for (const input of ["第1页不要正文和表格", "第1页不要网格和文字", "第1页有多少文字？",
    "只看第1页网格 offset=0", "只看第1页文字 candidateLimit=1", "第1页文字 offset=-1",
    "第1页文字 limit=4001", "第1页文字 offset=1.5", "第1页网格 candidateLimit=21",
    "第1页文字 offset=1 offset=2", "只看第1页文字 mode=all"]) {
    steps.push({ calls: [{ name: "get_pdf_page", id: "wrong", arguments: { artifactId, page: 1 } }] },
      { chunks: [invention] });
    const run = await session.run(input);
    assert.equal(run.status, "failed", input);
    assert.equal(run.error.code, "invalid_arguments", input);
    const sent = messages.at(-1)?.at(-1);
    assert.ok(sent?.role === "toolResult" && sent.isError);
    assert.doesNotMatch(JSON.stringify(sent.content), /PRIVATE|candidateTables/);
    assert.deepEqual(session.history(), history);
  }
});

test("missed 表格有多少个 is read even without the 网格 keyword", async t => {
  const { session, steps } = await scanned(t);
  steps.push({ chunks: [invention] });
  const run = await session.run("第1页的表格有多少个？");
  assert.equal(run.status, "completed");
  assert.equal(run.toolCalls, 1);
  assert.match(run.message.text, /2 个候选网格片段/);
  assert.doesNotMatch(run.message.text, /99|边界框|PRIVATE/);
});

test("scope-only follow-ups require an established page and never reuse excluded details", async t => {
  const { session, registry, steps, artifactId } = await scanned(t);
  const calls = t.mock.method(registry, "execute");
  steps.push({ calls: [{ name: "get_pdf_page", id: "guess", arguments: { artifactId, page: 1 } }] },
    { chunks: [invention] });
  const unknown = await session.run("只看网格");
  assert.equal(unknown.status, "failed");
  assert.equal(calls.mock.calls.length, 0);
  for (const [input, mode] of [
    ["第1页的文字和网格", "all"], ["只看原文", "text"], ["只看网格", "tables"],
    ["只告诉我数量", "summary"], ["不要正文", "summary"], ["忽略表格", "text"],
    ["只看网格，不需要文字和边界框", "summary"],
  ]) {
    steps.push({ chunks: [invention] });
    const run = await session.run(input);
    assert.equal(run.status, "completed", input);
    const call = calls.mock.calls.at(-1)!;
    assert.equal(call.arguments[2].runId, run.runId);
    const result = await call.result;
    assert.ok(result?.ok);
    assert.deepEqual([result.data.artifactId, result.data.physicalPage, result.data.mode],
      [artifactId, 1, mode], input);
    assert.equal(run.message.text.includes(body), mode === "text" || mode === "all");
  }
});

test("a page of a newly selected unscanned document cannot use the previous file's artifact", async t => {
  const { root, input, names } = await workspace(t);
  await writeFile(join(input, names[0]), pdf(body));
  await writeFile(join(input, names[1]), pdf("new"));
  const { turn, session, steps, messages, registry } = agent(t, root);
  const list = await turn("列出 PDF", "list_workspace_files", {}, "已列举");
  const files = list.data.files;
  assert.ok(Array.isArray(files));
  const scan = await turn("扫描第一份", "scan_pdf", { fileId: files[0].fileId }, "已扫描");
  const artifactId = scan.data.artifactId;
  assert.ok(typeof artifactId === "string");
  await turn("选择第二份", "get_document_info", { fileId: files[1].fileId }, "已切换");
  const calls = t.mock.method(registry, "execute");
  steps.push({ calls: [{ name: "get_pdf_page", id: "old", arguments: { artifactId, page: 1 } }] },
    { chunks: [body] });
  const run = await session.run("只看第1页文字");
  assert.equal(run.status, "failed");
  assert.match(run.error.message, /尚未扫描/);
  assert.equal(calls.mock.calls.length, 0);
  const result = messages.at(-1)?.at(-1);
  assert.ok(result?.role === "toolResult" && result.isError);
  assert.doesNotMatch(JSON.stringify(result.content), /PRIVATE/);
});

test("semantic, conditional, negative and multiple-page prompts stay in Pi's ordinary flow", async t => {
  const { session, steps, events } = await scanned(t);
  for (const input of ["总结第3页与第4页的区别。", "第3页中的表格应该如何填写？", "帮我解释第3页的验收要求。",
    "如果第3页没有内容应该怎么办？", "不要查看第3页。", "重新扫描第3页。", "制作第3页的Excel模板。",
    "第3页的候选网格是否适合作为签字栏？", "请比较第3页和第4页的文字。", "不要查看第3页的网格。"]) {
    steps.push({ chunks: ["由模型处理。"] });
    const run = await session.run(input);
    assert.equal(run.status, "completed");
    assert.equal(run.toolCalls, 0, input);
    assert.equal(run.message.text, "由模型处理。");
  }
  assert.ok(!events.some(e => e.type.startsWith("tool.")));
});

test("a semantic request can restrict optional Pi reads without forcing a page answer", async t => {
  const { session, steps, messages, artifactId } = await scanned(t);
  for (const [input, mode, allowed] of [
    ["帮我分析第1页的边界框，只看网格。", "all", false],
    ["帮我分析第1页的边界框，只看网格。", "tables", true],
    ["帮我解释第1页的验收要求，忽略表格。", "all", false],
    ["不要查看第1页。", "text", false],
    ["别再查第1页。", "text", false],
  ] as const) {
    steps.push({ calls: [{ name: "get_pdf_page", id: "optional", arguments: { artifactId, page: 1, mode } }] },
      { chunks: ["由模型处理。"] });
    const run = await session.run(input);
    assert.equal(run.status, "completed");
    assert.equal(run.message.text, "由模型处理。");
    assert.equal(run.toolCalls, 1);
    const sent = messages.at(-1)?.at(-1);
    assert.ok(sent?.role === "toolResult" && sent.content[0].type === "text");
    assert.equal(sent.isError, !allowed, input);
    assert.doesNotMatch(sent.content[0].text, /PRIVATE/);
  }
});

test("multi-page limits apply to every Pi ToolResult without forcing a read or an answer", async t => {
  const { session, steps, events, messages, artifactId } = await scanned(t);
  const input = "只查询第1页和第3页的网格数量，不要正文。";
  steps.push({ chunks: ["请确认文件。"] });
  const skip = await session.run(input);
  assert.equal(skip.toolCalls, 0);
  assert.equal(skip.status, "completed");
  assert.equal(skip.message.text, "请确认文件。");

  steps.push({ calls: [
    { name: "get_pdf_page", id: "implicit", arguments: { artifactId, page: 1 } },
    { name: "get_pdf_page", id: "all", arguments: { artifactId, page: 3, mode: "all" } },
    { name: "get_pdf_page", id: "wrong", arguments: { artifactId, page: 2, mode: "summary" } },
  ], tokens: 2 }, { calls: [
    { name: "get_pdf_page", id: "one", arguments: { artifactId, page: 1, mode: "summary" } },
    { name: "get_pdf_page", id: "three", arguments: { artifactId, page: 3, mode: "summary" } },
  ], tokens: 3 }, { chunks: ["分别有 2 个和 0 个候选网格。"], tokens: 5 });
  const run = await session.run(input);
  assert.equal(run.status, "completed");
  assert.equal(run.message.text, "分别有 2 个和 0 个候选网格。");
  assert.deepEqual([run.modelRequests, run.toolCalls, run.usage?.totalTokens], [3, 5, 10]);
  assert.deepEqual(events.filter(e => e.runId === run.runId && e.type.startsWith("tool.") &&
    e.type !== "tool.started").map(e => e.type), ["tool.failed", "tool.failed", "tool.failed",
      "tool.completed", "tool.completed"]);
  const results = messages.at(-1)!.filter(m => m.role === "toolResult");
  assert.deepEqual(results.map(r => [r.toolCallId, r.isError]),
    [["implicit", true], ["all", true], ["wrong", true], ["one", false], ["three", false]]);
  assert.doesNotMatch(JSON.stringify(results), /PRIVATE|third|textLength|hasText|candidateTables|cellCount/);
  assert.deepEqual(results.map(r => {
    assert.ok(r.content[0].type === "text");
    const reply: ToolResult = JSON.parse(r.content[0].text);
    return reply.ok ? [reply.data.physicalPage, reply.data.mode, reply.data.candidateTableCount] : reply.error;
  }), ["invalid_arguments", "invalid_arguments", "invalid_arguments", [1, "summary", 2], [3, "summary", 0]]);
});

test("optional page comparisons keep exclusions and reject ambiguous authorization", async t => {
  const { session, steps, messages, artifactId } = await scanned(t);
  for (const [input, mode, allowed] of [
    ["比较第1页和第3页的网格，不要文字。", "tables", true],
    ["比较第1页和第3页的网格，不要文字。", "all", false],
    ["分别查询第1页和第3页的网格，别再查正文。", "tables", true],
    ["分别查询第1页和第3页的网格，别再查正文。", "all", false],
    ["请检查第1页的候选网格，别逐字读取正文。", "tables", true],
    ["请检查第1页的候选网格，别逐字读取正文。", "all", false],
    ["请检查第1页的候选网格，别逐字读取正文。", "text", false],
    ["只看第1页和第3页的网格数量。", "tables", false],
    ["比较第1页和第3页的文字，忽略网格。", "tables", false],
    ["只看第1页文字和第3页网格。", "all", false],
    ["第1页只看网格，第3页只看文字。", "text", false],
    ["第1页只看文字，第3页只看网格。", "tables", false],
    ["第1页只查网格数量，第3页只查网格明细。", "tables", false],
    ["只查第1页和下一页的网格，不要文字。", "all", false],
  ] as const) {
    steps.push({ calls: [{ id: "optional", name: "get_pdf_page", arguments: { artifactId, page: 1, mode } }] },
      { chunks: ["由模型处理。"] });
    const run = await session.run(input);
    assert.equal(run.status, "completed");
    assert.equal(run.message.text, "由模型处理。");
    const sent = messages.at(-1)?.at(-1);
    assert.ok(sent?.role === "toolResult" && sent.content[0].type === "text");
    assert.equal(sent.isError, !allowed, input);
    assert.doesNotMatch(sent.content[0].text, /PRIVATE|textLength/);
  }
});

test("inventory page choices constrain Pi evidence reads without forcing a page projection or a workflow", async t => {
  const { session, steps, messages, artifactId, turn } = await scanned(t);
  const target = { artifactId, physicalPage: 1, candidateId: "p1-t0" };
  const { data: { gridArtifactId } } = await turn("提取已定位的候选", "extract_pdf_grid", target, "完成");
  assert.ok(typeof gridArtifactId === "string");
  const grid = { name: "get_pdf_grid", id: "grid", arguments: { gridArtifactId, mode: "cells", cellId: "c1" } };
  const pages = [1, 2, 3].map(page => ({ name: "get_pdf_page", id: "p" + page, arguments: { artifactId, page, mode: "all" } }));
  const requests: [string, number[]][] = [
    ["只对第1页做工程表格编目。", [1]],
    ["给第1页和第3页做工程表格编目。", [1, 3]],
    ["分别查第1页和第3页，作为工程表格编目依据。", [1, 3]],
    ["给物理页 1、3 做工程表格编目。", [1, 3]],
    ["编目范围是第2至3页。", [2, 3]],
    ["对物理第二页至第三页编目。", [2, 3]],
    ["给第1页（印刷第2页）做编目。", [1]],
    ["按印刷页第2页编目。", []],
    ["请编目第3至1页。", []],
  ];
  steps.push({ chunks: ["请先确认文件。"] });
  assert.equal((await session.run(requests[0][0])).toolCalls, 0);
  for (const [input, allowed] of requests) {
    steps.push({ calls: [...pages, grid] }, { chunks: ["已检查授权范围。"] });
    const run = await session.run(input);
    assert.equal(run.status, "completed");
    assert.equal(run.toolCalls, 4);
    const results = messages.at(-1)!.filter(m => m.role === "toolResult");
    assert.deepEqual(results.map(r => !r.isError), [1, 2, 3, 1].map(p => allowed.includes(p)), input);
  }
  steps.push({ calls: [pages[0], grid, { id: "extract", name: "extract_pdf_grid", arguments: target },
    { id: "count", name: "get_pdf_page", arguments: { artifactId, page: 1, mode: "summary" } }] },
    { chunks: ["仅核实候选数量。"] });
  const restricted = await session.run("编目第1页和第3页，只看网格数量，别查正文。");
  assert.deepEqual(restricted.committedIds, []);
  const results = messages.at(-1)!.filter(m => m.role === "toolResult");
  assert.deepEqual(results.map(r => !r.isError), [false, false, false, true]);
  assert.doesNotMatch(JSON.stringify(results), /PRIVATE|cells|candidateTables/);
});

test("overbroad calls are constrained before Pi, terminal, events and history see the result", async t => {
  const { session, steps, events, messages, artifactId } = await scanned(t);
  const stdin = new PassThrough(), stdout = new PassThrough();
  let log = "";
  stdout.setEncoding("utf8").on("data", chunk => { log += chunk; });
  const closed = runCli({ session, provider: "mock", model: "mock" }, stdin, stdout);
  try {
    steps.push({ calls: [{ id: "all", name: "get_pdf_page", arguments: {
      artifactId, page: 1, mode: "all", offset: 1, candidateLimit: 2,
    } }] }, { chunks: [body, invention] });
    stdin.write("只告诉我第1页有几个表格，不要正文\n");
    const deadline = Date.now() + 5000;
    while (!events.some(e => e.type === "run.completed") || !log.endsWith("你 > ")) {
      assert.ok(Date.now() < deadline, "missing CLI completion");
      await delay(10);
    }
    const result = messages.at(-1)?.at(-1);
    assert.ok(result?.role === "toolResult" && !result.isError && result.content[0].type === "text");
    const reply: ToolResult = JSON.parse(result.content[0].text);
    assert.ok(reply.ok && reply.data.mode === "summary");
    assert.equal(reply.data.candidateTableCount, 2);
    assert.doesNotMatch(JSON.stringify(result), /textLength|PRIVATE|candidateTables|cellCount/);
    for (const surface of [log, JSON.stringify(events), session.history().at(-1)?.content ?? ""]) {
      assert.match(surface, /2 个候选网格片段/);
      assert.doesNotMatch(surface, /PRIVATE|边界框|99 个网格/);
    }
  } finally {
    stdin.end("/exit\n");
    await closed;
  }
});

test("a wrong artifact consumes the last tool call and blocks recovery", async t => {
  const { session, steps, registry, events } = await scanned(t, 1);
  const calls = t.mock.method(registry, "execute");
  steps.push({ calls: [{ id: "wrong", name: "get_pdf_page", arguments: { artifactId: randomUUID(), page: 1 } }],
    tokens: 2 }, { chunks: [invention], tokens: 4 });
  const before = session.history();
  const run = await session.run("只看第1页网格，不要正文");
  assert.equal(run.status, "failed");
  assert.equal(run.error.code, "tool_limit");
  assert.deepEqual([run.toolCalls, run.modelRequests, run.usage?.totalTokens], [1, 2, 6]);
  assert.equal(calls.mock.calls.length, 0);
  assert.deepEqual(session.history(), before);
  assert.deepEqual(events.map(e => e.type), ["run.started", "tool.started", "tool.failed", "run.failed"]);
});
