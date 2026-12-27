import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { AgentEvent, ToolData } from "#contracts";
import { ToolRegistry } from "#harness";
import { PythonRunner } from "#python-runner";
import { createTemplateSession } from "#template-config";
import { workspace } from "../fixtures/workspace.js";
import { formPdf } from "../grid/fixtures.js";
import { pdf } from "../pdf/fixtures.js";

test("DeepSeek selects a scanned candidate, extracts it and follows the grid cursor", async t => {
  const { root, input, names } = await workspace(t);
  const source = formPdf();
  await writeFile(join(input, names[0]), source);
  await writeFile(join(input, names[1]), pdf({ text: "Other form", grids: 2 }));
  const sourceSha256 = createHash("sha256").update(source).digest("hex");
  const { session } = createTemplateSession("deepseek", { ...process.env, EDAGENT_WORKSPACE_DIR: root });
  t.after(() => session.dispose());
  const events: AgentEvent[] = [];
  session.subscribe(event => { events.push(event); });
  // Both spies forward to the actual registry and subprocess runner.
  const registry = t.mock.method(ToolRegistry.prototype, "execute");
  const python = t.mock.method(PythonRunner.prototype, "run");
  let requests = 0, calls = 0, tokens = 0, recovered = 0;

  async function turn(input: string, expected: string[]) {
    events.length = 0;
    const run = await session.run(input);
    const starts = events.filter(e => e.type === "tool.started");
    const ends = events.filter(e => e.type === "tool.completed");
    const tools = starts.map(e => e.payload.toolName);
    const local = expected[0] === "get_pdf_grid" && run.modelRequests === 1;
    t.diagnostic(JSON.stringify({ tools, requests: run.modelRequests, tokens: run.usage?.totalTokens,
      localRecovery: local, status: run.status }));
    if (run.status !== "completed") assert.fail(run.error.code);
    assert.equal(run.provider, "deepseek");
    assert.ok(events.every(e => e.runId === run.runId));
    assert.equal(events.at(-1)?.type, "run.completed");
    assert.deepEqual(ends.map(e => e.payload.toolCallId), starts.map(e => e.payload.toolCallId));
    assert.equal(run.toolCalls, starts.length);
    assert.deepEqual(run.committedIds, ends.flatMap(e => e.payload.committedId ? [e.payload.committedId] : []));
    assert.equal(run.coverage.totalTokens, run.modelRequests);
    assert.ok(run.usage?.totalTokens);
    calls += run.toolCalls;
    requests += run.modelRequests;
    tokens += run.usage.totalTokens;
    if (local) recovered++;
    // A lookup can be recovered. Scanning and extraction must be model-dispatched
    // after the model receives the actual file and candidate IDs.
    if (expected[0] === "get_pdf_grid") {
      assert.ok(tools.length && tools.every(name => name === "get_pdf_grid"));
      if (local) assert.equal(tools.length, 1);
    } else {
      assert.ok(run.modelRequests >= 3);
      assert.deepEqual(tools.filter(name => name !== "get_document_info" && name !== "inspect_pdf"), expected);
    }
    const executions = registry.mock.calls.filter(c => c.arguments[2].runId === run.runId);
    assert.deepEqual(executions.map(c => c.arguments[2].toolCallId), starts.map(e => e.payload.toolCallId));
    const results: ToolData[] = [];
    for (const call of executions) {
      assert.equal(call.arguments[2].sessionId, session.snapshot().sessionId);
      const reply = await call.result;
      assert.ok(reply?.ok);
      if (expected.includes(call.arguments[0])) results.push(reply.data);
    }
    if (expected[0] === "get_pdf_grid") {
      for (const result of results) assert.deepEqual(result, results[0]);
    }
    return { run, results };
  }

  const scan = await turn("列出工作空间的 PDF 并完整扫描第一份。", ["list_workspace_files", "scan_pdf"]);
  const [{ files }, scanned] = scan.results;
  assert.ok(Array.isArray(files));
  assert.deepEqual(files.map(file => file.name), names);
  const { artifactId } = scanned;
  assert.ok(typeof artifactId === "string");
  assert.deepEqual(scan.run.committedIds, [artifactId]);
  assert.partialDeepStrictEqual(scanned, { fileId: files[0].fileId, sourceSha256, status: "completed",
    pageCount: 1, summary: { scannedPages: 1, failedPages: 0, candidateTableCount: 1 } });
  const before = python.mock.calls.length;
  assert.ok(before > 0);

  const extract = await turn("提取第1页第一个表格的单元格结构。", ["get_pdf_page", "extract_pdf_grid"]);
  const [page, summary] = extract.results;
  assert.partialDeepStrictEqual(page, { artifactId, physicalPage: 1, mode: "tables", candidateTableCount: 1 });
  assert.ok(!("text" in page) && Array.isArray(page.candidateTables));
  assert.equal(page.candidateTables[0].candidateId, "p1-t0");
  assert.equal(python.mock.calls.length, before + 1);
  assert.deepEqual(python.mock.calls.at(-1)?.arguments[1].candidate, page.candidateTables[0]);
  const { gridArtifactId } = summary;
  assert.ok(typeof gridArtifactId === "string" && gridArtifactId !== artifactId);
  assert.deepEqual(extract.run.committedIds, [gridArtifactId]);
  assert.partialDeepStrictEqual(summary, { sourceSha256, scanArtifactId: artifactId, physicalPage: 1,
    candidateId: "p1-t0", rowCount: 6, columnCount: 6, cellCount: 30, mergedCellCount: 4,
    emptyCellCount: 13, validationStatus: "valid" });
  assert.ok(!("cells" in summary) && !("glyphs" in summary));
  const dir = join(root, "artifacts", gridArtifactId);
  assert.deepEqual(summary, JSON.parse(await readFile(join(dir, "summary.json"), "utf8")));
  const saved: { cells: ToolData[] } = JSON.parse(await readFile(join(dir, "grid.json"), "utf8"));
  assert.equal(saved.cells.length, 30);

  const merged = await turn("这张表有多少个单元格？有哪些合并区域？", ["get_pdf_grid"]);
  const [structure] = merged.results;
  assert.partialDeepStrictEqual(structure, { gridArtifactId, mode: "structure", cellCount: 30,
    mergedCellCount: 4, returned: 4, truncated: false });
  assert.ok(Array.isArray(structure.cells) && structure.cells.every(c => !("text" in c)));
  assert.deepEqual(structure.cells.map(c => [c.cellId, c.row, c.column, c.rowSpan, c.columnSpan]),
    [["c1", 0, 0, 2, 2], ["c2", 0, 2, 1, 2], ["c3", 0, 4, 2, 1], ["c4", 0, 5, 2, 1]]);
  assert.match(merged.run.message.text, /30\s*个.*单元格/);

  for (const [question, offset] of [["前10个单元格的文字是什么？", 0], ["继续看后面的10个。", 10]] as const) {
    const { run, results: [data] } = await turn(question, ["get_pdf_grid"]);
    assert.partialDeepStrictEqual(data, { gridArtifactId, mode: "cells", offset, limit: 10,
      returned: 10, nextOffset: offset + 10, truncated: true });
    assert.ok(Array.isArray(data.cells));
    const fields = (c: ToolData) => [c.cellId, c.text, c.isEmpty];
    assert.deepEqual(data.cells.map(fields), saved.cells.slice(offset, offset + 10).map(fields));
    assert.match(run.message.text, offset ? /合格/ : /检查项目/);
    assert.doesNotMatch(run.message.text, offset ? /检查项目|Outside/ : /合格|Outside/);
  }
  assert.equal(python.mock.calls.length, before + 1);
  const { usage } = session.snapshot();
  assert.deepEqual([usage.requests, usage.modelRequests, usage.toolCalls, usage.tokens.totalTokens],
    [5, requests, calls, tokens]);
  t.diagnostic(JSON.stringify({ requests, calls, tokens, recovered }));
});
