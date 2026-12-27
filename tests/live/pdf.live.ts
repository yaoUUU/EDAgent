import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { AgentEvent } from "#contracts";
import { ToolRegistry } from "#harness";
import { PythonRunner } from "#python-runner";
import { createTemplateSession } from "#template-config";
import { workspace } from "../fixtures/workspace.js";
import { pdf } from "../pdf/fixtures.js";

test("DeepSeek opens and scans a synthetic PDF, then reads two pages from one artifact", async t => {
  const { root, input, names } = await workspace(t);
  const codes = [1, 2, 3].map(() => randomBytes(8).toString("hex").toUpperCase());
  const source = pdf(codes[0], { text: codes[1], grids: 2 }, codes[2]);
  await writeFile(join(input, names[0]), pdf("ONE"));
  await writeFile(join(input, names[1]), source);
  const sha = createHash("sha256").update(source).digest("hex");
  const { session } = createTemplateSession("deepseek", { ...process.env, EDAGENT_WORKSPACE_DIR: root });
  t.after(() => session.dispose());
  const events: AgentEvent[] = [];
  session.subscribe(event => { events.push(event); });
  // Both spies call the original implementations. No responses are substituted.
  const registry = t.mock.method(ToolRegistry.prototype, "execute");
  const python = t.mock.method(PythonRunner.prototype, "run");
  let requests = 0, calls = 0, tokens = 0;

  async function turn(input: string, expected: string[]) {
    events.length = 0;
    const run = await session.run(input);
    if (run.status !== "completed") assert.fail(run.error.code);
    assert.equal(run.provider, "deepseek");
    assert.ok(events.every(e => e.runId === run.runId));
    assert.equal(events.at(-1)?.type, "run.completed");
    const starts = events.filter(e => e.type === "tool.started");
    const ends = events.filter(e => e.type === "tool.completed");
    const tools = starts.map(e => e.payload.toolName);
    t.diagnostic(JSON.stringify({ tools, requests: run.modelRequests, tokens: run.usage?.totalTokens }));
    assert.deepEqual(tools.filter(name => name !== "get_document_info"), expected);
    assert.deepEqual(ends.map(e => e.payload.toolCallId), starts.map(e => e.payload.toolCallId));
    assert.equal(run.toolCalls, tools.length);
    // A single model request is sufficient only if the runtime recovered a skipped read.
    const recovered = expected.at(-1) === "get_pdf_page" && run.modelRequests === 1;
    if (recovered) t.diagnostic("本轮由应用补读，模型未主动调用查页工具。");
    assert.ok((recovered || run.modelRequests >= 2) && run.usage?.totalTokens);
    assert.equal(run.coverage.totalTokens, run.modelRequests);
    calls += run.toolCalls;
    requests += run.modelRequests;
    tokens += run.usage.totalTokens;
    const call = registry.mock.calls.find(c => c.arguments[2].runId === run.runId &&
      c.arguments[0] === expected.at(-1));
    assert.ok(call);
    assert.equal(call.arguments[2].sessionId, session.snapshot().sessionId);
    const reply = await call.result;
    assert.ok(reply?.ok);
    return { run, data: reply.data };
  }

  const info = await turn("按顺序列出工作空间里的 PDF。用解析器打开第二份，核实能否读取页面信息，并用“共 N 页”报告物理页数，N 用阿拉伯数字。暂不扫描正文。",
    ["list_workspace_files", "inspect_pdf"]);
  assert.equal(info.data.fileName, names[1]);
  assert.equal(info.data.sourceSha256, sha);
  assert.equal(info.data.canOpen, true);
  assert.equal(info.data.pageCount, codes.length);
  assert.equal(info.data.parserName, "pdfplumber");
  assert.match(info.run.message.text.replace(/[\s*_]/g, ""), /共3页/);
  const before = python.mock.calls.length;
  assert.ok(before > 0);

  const scan = await turn("完整扫描刚才确认的第二份 PDF，保留解析结果，只报告成功页数和候选网格片段总数。", ["scan_pdf"]);
  assert.ok(python.mock.calls.length > before);
  assert.equal(scan.data.status, "completed");
  assert.equal(scan.data.sourceSha256, sha);
  const artifactId = scan.data.artifactId;
  assert.ok(typeof artifactId === "string");
  assert.deepEqual(scan.run.committedIds, [artifactId]);
  const dir = join(root, "artifacts", artifactId);
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  assert.equal(manifest.artifactId, artifactId);
  assert.equal(manifest.sourceFileId, info.data.fileId);
  assert.equal(manifest.sourceSha256, sha);
  assert.equal(manifest.status, "completed");
  const summary = JSON.parse(await readFile(join(dir, "summary.json"), "utf8"));
  assert.equal(summary.scannedPages, codes.length);
  assert.equal(summary.candidateTableCount, 2);
  const after = python.mock.calls.length;
  for (const page of [2, 3]) {
    const query = await turn(page === 2 ? "看看第2页有什么内容，每个候选网格有多少个单元格？" :
      "那第3页呢？只查看这一页的文字。", ["get_pdf_page"]);
    assert.equal(query.data.artifactId, artifactId);
    assert.equal(query.data.physicalPage, page);
    const saved = JSON.parse(await readFile(join(dir, "pages", String(page).padStart(4, "0") + ".json"), "utf8"));
    assert.equal(saved.text, codes[page - 1]);
    assert.equal(query.data.text, saved.text);
    assert.ok(query.run.message.text.includes(codes[page - 1]));
    if (page === 2) {
      assert.equal(query.data.mode, "all");
      assert.equal(query.run.message.text.match(/4 格/g)?.length, 2);
    } else {
      assert.equal(query.data.mode, "text");
      assert.ok(!("candidateTables" in query.data) && !("candidateTableCount" in query.data));
      assert.equal(query.run.message.text, saved.text);
      assert.equal(session.history().at(-1)?.content, saved.text);
      assert.deepEqual(events.flatMap(e => e.type === "message.delta" ? [e.payload.text] : []), [saved.text]);
    }
  }
  const count = await turn("只告诉我第2页的表格数量。", ["get_pdf_page"]);
  assert.equal(count.data.mode, "summary");
  assert.ok(!("text" in count.data) && !("candidateTables" in count.data));
  assert.match(count.run.message.text, /2 个候选网格片段.*工程业务表格/);
  const grids = await turn("只看第2页网格，不要返回正文，candidateLimit=1", ["get_pdf_page"]);
  assert.equal(grids.data.mode, "tables");
  assert.ok(!("text" in grids.data));
  assert.equal(grids.data.nextCandidateOffset, 1);
  const next = await turn("继续查看剩余候选网格", ["get_pdf_page"]);
  assert.equal(next.data.mode, "tables");
  assert.equal(next.data.candidateOffset, 1);
  assert.equal(next.data.nextCandidateOffset, null);
  assert.ok(!("text" in next.data));
  assert.ok(Array.isArray(grids.data.candidateTables) && Array.isArray(next.data.candidateTables));
  assert.deepEqual([...grids.data.candidateTables, ...next.data.candidateTables].map(c => c.candidateIndex), [0, 1]);
  assert.equal(python.mock.calls.length, after);
  const { usage } = session.snapshot();
  assert.deepEqual([usage.requests, usage.modelRequests, usage.toolCalls, usage.tokens.totalTokens],
    [7, requests, calls, tokens]);
});
