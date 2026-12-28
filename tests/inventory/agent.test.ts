import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AgentEvent, ToolData, ToolResult } from "#contracts";
import { createAgentRuntime, createAgentSession } from "#harness";
import { createMockModelProvider, createPiAdapter, type MockModelStep } from "#pi-adapter";
import { createWorkspace, skills, systemPrompt, type InventoryDraft } from "#template-config";
import { workspace } from "../fixtures/workspace.js";
import { name, sample, submit, suggestion } from "./fixture.js";
import { assertBusinessSuggestion, examples, inventoryAcceptancePrompt, seededCell } from "./acceptance.js";

const input = "给第一份 PDF 的物理第1页做工程表格编目并保存草稿。";
const invention = "整份规范已经人工确认并完成编目。";
const finish = { chunks: [invention], tokens: 1 };
const step = (name: string, args: object): MockModelStep =>
  ({ calls: [{ name, id: randomUUID(), arguments: JSON.parse(JSON.stringify(args)) }], tokens: 1 });

async function scenario(t: TestContext, maxToolCalls = 8, acceptanceSource?: Buffer) {
  const { root, input: dir, names } = await workspace(t);
  if (acceptanceSource) {
    await writeFile(join(dir, names[0]), acceptanceSource);
    await unlink(join(dir, names[1]));
  } else {
    for (const file of names) await writeFile(join(dir, file), sample());
  }
  const ws = createWorkspace(root, 20, s => s);
  const writes: ToolResult[] = [];
  const execute = ws.registry.execute.bind(ws.registry);
  t.mock.method(ws.registry, "execute", async (...args: Parameters<typeof execute>) => {
    const result = await execute(...args);
    if (args[0] === submit && result.ok) writes.push(result);
    return result;
  });
  const events: AgentEvent[] = [];
  const steps: MockModelStep[] = [];
  const mock = createMockModelProvider(steps);
  const replies: ToolResult[] = [];
  const prompts: string[] = [];
  let next: ((data: ToolData) => MockModelStep) | undefined;
  let failure: unknown;
  const adapter = createPiAdapter({ systemPrompt }, { ...mock, streamFn(model, ctx, options) {
    try {
      prompts.push(String(ctx.messages[0].content));
      const prev = ctx.messages.at(-1);
      let data: ToolData = {};
      if (prev?.role === "toolResult") {
        assert.equal(prev.content[0].type, "text");
        const result: ToolResult = JSON.parse(prev.content[0].text);
        replies.push(result);
        if (result.ok) data = result.data;
      }
      if (next) steps.push(next(data));
    } catch (e) { failure = e; steps.push({ error: "fixture" }); }
    return mock.streamFn(model, ctx, options);
  } });
  const session = createAgentSession(createAgentRuntime(adapter, { ...ws, maxToolCalls }));
  t.after(() => session.dispose());
  session.subscribe(event => { events.push(event); });
  async function run(text: string, choose?: (data: ToolData) => MockModelStep) {
    next = choose;
    const result = await session.run(text);
    if (failure) throw failure;
    assert.equal(events.filter(e => e.runId === result.runId && /^run\.(completed|failed|cancelled)$/.test(e.type)).length, 1);
    return result;
  }
  let artifactId: string, candidateId: string, gridArtifactId: string;
  const plan = [
    () => step("load_skill", { name }),
    (d: ToolData) => {
      assert.equal(d.sourceHash, skills[0].sourceHash);
      assert.ok(String(d.instructions).includes("get_pdf_grid"));
      assert.ok(!prompts[0].includes(String(d.instructions)));
      return step("list_workspace_files", { extension: "pdf" });
    },
    (d: ToolData) => {
      assert.ok(Array.isArray(d.files));
      return step("scan_pdf", { fileId: d.files[0].fileId });
    },
    (d: ToolData) => {
      artifactId = String(d.artifactId);
      return step("get_pdf_page", { artifactId, page: 1, mode: "all" });
    },
    (d: ToolData) => {
      assert.match(String(d.text), /Quality Record/);
      assert.ok(Array.isArray(d.candidateTables));
      candidateId = d.candidateTables[0].candidateId;
      return step("extract_pdf_grid", { artifactId, candidateId, physicalPage: d.physicalPage });
    },
    (d: ToolData) => {
      gridArtifactId = String(d.gridArtifactId);
      return step("get_pdf_grid", { gridArtifactId, mode: "cells", limit: 2 });
    },
    (d: ToolData) => {
      assert.ok(Array.isArray(d.cells));
      const [a, b] = d.cells;
      const args = suggestion(artifactId, gridArtifactId);
      Object.assign(args.tables[0], { classificationBasis: { reason: "项目记录", refs: [candidateId + ":" + a.cellId] },
        templateBasis: { reason: "填写日期", refs: [candidateId + ":" + b.cellId] } });
      Object.assign(args.tables[0].fragments[0], { candidateId, cellId: a.cellId, quote: a.text,
        additionalCells: [{ cellId: b.cellId, quote: b.text }] });
      return step(submit, args);
    },
  ];
  return { session, events, steps, prompts, replies, writes, root, run, plan, registry: ws.registry,
    cycle: (prompt = input) => run(prompt, d => plan.shift()?.(d) ?? finish) };
}

test("real Pi executes the seven-call workflow, publishes only verified facts and rejects a wrong source or unauthorized retry", async t => {
  const s = await scenario(t);
  const result = await s.cycle();
  assert.equal(result.status, "completed");
  assert.equal(result.message.text.includes(invention), false);
  assert.ok(!JSON.stringify(s.events).includes(invention));
  assert.match(s.prompts[0], /engineering-form-inventory/);
  assert.deepEqual([result.modelRequests, result.toolCalls, result.usage?.totalTokens], [7, 7, 7]);
  const actions = s.events.filter(e => e.type === "tool.completed");
  assert.deepEqual(actions.map(e => e.payload.toolName), ["load_skill", "list_workspace_files", "scan_pdf",
    "get_pdf_page", "extract_pdf_grid", "get_pdf_grid", submit]);
  assert.equal(actions[0].payload.metadata?.sourceHash, skills[0].sourceHash);
  const [scan, grid, draftId] = result.committedIds;
  assert.ok(result.message.text.includes(draftId));
  const read = async (id: string, file: string) =>
    JSON.parse(await readFile(join(s.root, "artifacts", id, file + ".json"), "utf8"));
  const draft: InventoryDraft = await read(draftId, "inventory");
  assert.partialDeepStrictEqual(draft, { status: "draft", requestedScope: [1], scope: [1], missingPages: [] });
  assert.equal(draft.source.scanArtifactId, scan);
  assert.deepEqual((await read(scan, "manifest")).requestedRange, { startPage: 1, endPage: 1 });
  assert.equal((await read(grid, "grid")).candidateId, draft.fragments[0].candidateId);
  assert.deepEqual(draft.evidence.filter(e => e.cellId).map(e => e.quote), ["Project", "Date"]);
  assert.equal(draft.fragments[0].gridArtifactId, grid);
  assert.equal(draft.tables[0].decisionStatus, "agent_suggested");
  assert.ok((await read(draftId, "review-items")).length);
  const args = suggestion(scan, grid);
  const history = s.session.history();
  s.steps.push(step(submit, args), finish);
  const missed = await s.run(input);
  assert.equal(missed.status, "failed");
  assert.equal(missed.error.code, "skill_required");
  assert.deepEqual(s.session.history(), history);
  for (const question of ["先做第1页工程表格编目，暂不提交草稿。", "第1页编目，不需要保存草稿。", "你好", "请提交编目草稿",
    "给第二份 PDF 的第1页编目并保存草稿", "请对第2页编目并保存草稿"]) {
    s.steps.push(step("load_skill", { name }), step(submit, args), finish);
    const run = await s.run(question);
    assert.deepEqual(run.committedIds, []);
    assert.equal(s.replies.at(-1)?.ok, false);
  }
  assert.equal((await readdir(join(s.root, "artifacts"))).length, 3);
});

for (const clarifyTemplate of [false, true]) for (const example of examples)
test("the " + (clarifyTemplate ? "clarified" : "original") + " live inventory prompt permits all required tools for " + example.category, async t => {
  const s = await scenario(t, example.maxToolCalls, example.source());
  let artifactId: string, candidateId: string, gridArtifactId: string;
  const cellRead = () => step("get_pdf_grid", { gridArtifactId, mode: "cells", limit: 8 });
  const submitCell = (cellId: string, quote: string) => step(submit, {
    scanArtifactId: artifactId, pages: [{ physicalPage: 1 }],
    tables: [{ category: example.category, shouldCreateTemplate: example.shouldCreateTemplate,
      fragments: [{ candidateId, gridArtifactId, cellId, quote }] }],
  });
  const correctedSubmit = (data: ToolData) => {
    assert.ok(Array.isArray(data.cells));
    const cell = data.cells.find(cell => cell.text === example.expectedQuote);
    assert.ok(cell);
    return submitCell(cell.cellId, cell.text);
  };
  const plan = [
    ...s.plan.slice(0, 4),
    (data: ToolData) => {
      assert.equal(data.mode, "all");
      assert.ok(typeof data.artifactId === "string" && Array.isArray(data.candidateTables));
      artifactId = data.artifactId;
      candidateId = data.candidateTables[0].candidateId;
      return step("extract_pdf_grid", { artifactId, physicalPage: 1, candidateId });
    },
    (data: ToolData) => {
      assert.ok(typeof data.gridArtifactId === "string");
      gridArtifactId = data.gridArtifactId;
      return cellRead();
    },
    example.correction ? () => submitCell(seededCell, "未核实") : correctedSubmit,
  ];
  if (example.correction) plan.push(() => {
    assert.deepEqual(s.replies.at(-1), { ok: false, error: "evidence_mismatch" });
    return cellRead();
  }, correctedSubmit);
  const run = await s.run(inventoryAcceptancePrompt(example.correction, clarifyTemplate), data => plan.shift()?.(data) ?? finish);
  assert.equal(run.status, "completed");
  assert.equal(run.toolCalls, example.correction ? 9 : 7);
  assert.equal(run.committedIds.length, 3);
  const path = join(s.root, "artifacts", run.committedIds[2], "inventory.json");
  const draft: InventoryDraft = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(draft.scope, [1]);
  assertBusinessSuggestion(draft.tables[0], example);
  assert.equal(draft.evidence.find(ref => ref.evidenceType === "cell")?.quote, example.expectedQuote);
});

test("a narrower submission records requested and missing pages without treating unrequested pages as missing", async t => {
  const s = await scenario(t);
  const run = await s.cycle("给第一份 PDF 的物理第1页和第3页做工程表格编目并保存草稿。");
  assert.equal(run.status, "completed");
  const draftId = run.committedIds[2];
  assert.ok(run.message.text.includes(draftId));
  assert.match(run.message.text, /部分完成，未提交的请求物理页 3。/);
  assert.doesNotMatch(run.message.text, /整份规范/);
  const last = s.writes.at(-1);
  assert.ok(last?.ok);
  assert.partialDeepStrictEqual(last.data, { status: "partial", scope: [1], missingPages: [3] });
  const dir = join(s.root, "artifacts", draftId);
  for (const file of ["manifest.json", "inventory.json"]) {
    const saved = JSON.parse(await readFile(join(dir, file), "utf8"));
    assert.partialDeepStrictEqual(saved, { schemaVersion: 3, status: "partial", requestedScope: [1, 3],
      scope: [1], missingPages: [3] });
  }
});

test("missing dispatch never recovers a write or publishes a guessed completion", async t => {
  const s = await scenario(t);
  s.steps.push(step("load_skill", { name }), finish);
  const run = await s.run(input);
  assert.equal(run.status, "failed");
  assert.equal(run.toolCalls, 1);
  assert.deepEqual(run.committedIds, []);
  assert.ok(!JSON.stringify(s.events).includes(invention));
  assert.deepEqual(s.session.history(), []);
});

test("a deferred draft cannot be published even after the model loads the skill and has evidence", async t => {
  const s = await scenario(t);
  const prepared = await s.cycle();
  assert.equal(prepared.status, "completed");
  const [scan, grid] = prepared.committedIds;
  const parent = join(s.root, "artifacts");
  const before = (await readdir(parent)).sort();

  for (const prompt of [
    "给第一份 PDF 的物理第1页做工程表格编目，暂缓保存草稿。",
    "给第一份 PDF 的物理第1页做工程表格编目，等我确认后再提交草稿。",
    "给第一份 PDF 的物理第1页做工程表格编目，等我确认后才可以保存草稿。",
    "给第一份 PDF 的物理第1页做工程表格编目，请勿写入草稿。",
    "给第一份 PDF 的物理第1页做工程表格编目，暂缓把草稿保存到磁盘。",
    "给第一份 PDF 的物理第1页做工程表格编目，等我确认，再把草稿保存下来。",
  ]) {
    s.steps.push(step("load_skill", { name }), step(submit, suggestion(scan, grid)),
      { chunks: ["等你确认后再保存。"] });
    const run = await s.run(prompt);
    assert.equal(run.status, "completed");
    assert.deepEqual(run.committedIds, []);
    assert.deepEqual(s.replies.at(-1), { ok: false, error: "invalid_arguments" });
    assert.deepEqual((await readdir(parent)).sort(), before);
  }
});

test("relisting with a filter cannot change the file selected by the previous list's ordinal", async t => {
  const s = await scenario(t);
  await writeFile(join(s.root, "input", "0-not-a-pdf.txt"), "synthetic fixture");
  s.steps.push(step("list_workspace_files", {}), { chunks: ["已按名称列出文件。"] });
  assert.equal((await s.run("列出工作空间文件")).status, "completed");
  const original = s.replies.at(-1);
  assert.ok(original?.ok && Array.isArray(original.data.files));
  const [, selected, other] = original.data.files;
  assert.ok(selected.name.startsWith("A") && other.name.startsWith("B"));

  let newFileId: string;
  const plan = [
    () => step("list_workspace_files", { extension: "pdf" }),
    (data: ToolData) => {
      assert.ok(Array.isArray(data.files));
      const [first, second] = data.files;
      assert.equal(first.name, selected.name);
      assert.equal(second.name, other.name);
      assert.notEqual(first.fileId, selected.fileId);
      newFileId = first.fileId;
      return step("scan_pdf", { fileId: second.fileId });
    },
    () => {
      assert.deepEqual(s.replies.at(-1), { ok: false, error: "stale_reference" });
      return step("scan_pdf", { fileId: newFileId });
    },
  ];
  const run = await s.run("给上一轮列表第二份的物理第1页做工程表格编目，暂不提交草稿。",
    data => plan.shift()?.(data) ?? { chunks: ["已扫描原列表第二份文件。"] });
  assert.equal(run.status, "completed");
  assert.equal(run.committedIds.length, 1);
  const path = join(s.root, "artifacts", run.committedIds[0], "manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  assert.equal(manifest.sourceFileName, selected.name);
});

test("a new list cannot stand in for a missing previous list referenced by ordinal", async t => {
  for (const reference of ["上一轮文件列表", "上一轮列出的", "原列表"]) {
    const s = await scenario(t);
    const plan = [
      () => step("list_workspace_files", { extension: "pdf" }),
      (data: ToolData) => {
        assert.ok(Array.isArray(data.files));
        const [, second] = data.files;
        assert.ok(second.name.startsWith("B"));
        return step("scan_pdf", { fileId: second.fileId });
      },
    ];
    const run = await s.run(`给${reference}第二份 PDF 的物理第1页做工程表格编目并保存草稿。`,
      data => plan.shift()?.(data) ?? { chunks: ["请重新选择文件。"] });
    assert.deepEqual(s.replies.at(-1), { ok: false, error: "stale_reference" }, reference);
    assert.deepEqual(run.committedIds, [], reference);
  }
});

test("the call budget aborts before submission, keeps published parents and rolls back session references", async t => {
  const s = await scenario(t, 6);
  const run = await s.cycle();
  assert.equal(run.status, "failed");
  assert.equal(run.error.code, "tool_limit");
  assert.equal(run.toolCalls, 6);
  assert.equal(run.committedIds.length, 2);
  assert.deepEqual((await readdir(join(s.root, "artifacts"))).sort(), [...run.committedIds].sort());
  assert.deepEqual(s.session.history(), []);
  s.steps.push(finish);
  await s.run("你好");
  assert.ok(!s.prompts.at(-1)?.includes(run.committedIds[0]));
});

test("delivers the committed inventory at the budget boundary and skips tools after the write in the same batch", async t => {
  const s = await scenario(t, 7);
  const run = await s.run(input, data => {
    const action = s.plan.shift()?.(data);
    assert.ok(action && "calls" in action, "no further model request after submission");
    if (action.calls[0].name === submit) {
      action.calls.push({ id: randomUUID(), name: "get_pdf_grid", arguments: {
        gridArtifactId: String(data.gridArtifactId), mode: "cells",
      } });
    }
    return action;
  });
  assert.equal(run.status, "completed");
  assert.equal(run.modelRequests, 7);
  assert.equal(run.toolCalls, 7);
  const tools = s.events.filter(e => e.type === "tool.started" || e.type === "tool.completed");
  assert.equal(tools.length, 14);
  assert.equal(tools.at(-1)?.payload.toolName, submit);
  assert.equal(s.events.at(-1)?.type, "run.completed");
  assert.equal(s.writes.length, 1);
  assert.equal(run.committedIds.length, 3);
  assert.ok(run.message.text.includes(run.committedIds[2]));
  assert.equal(s.session.history().at(-1)?.content, run.message.text);
});

for (const followUp of ["。保存后再列出工作区文件。", "，然后列出工作区文件。"]) {
  test("publishes the draft and then executes the requested follow-up " + followUp, async t => {
    const s = await scenario(t);
    let draftId: string | undefined;
    let reply: string | undefined;
    const run = await s.run(input.slice(0, -1) + followUp, data => {
      const action = s.plan.shift()?.(data);
      if (action) return action;
      if (!draftId) {
        assert.equal(typeof data.inventoryArtifactId, "string");
        draftId = String(data.inventoryArtifactId);
        return step("list_workspace_files", {});
      }
      assert.ok(Array.isArray(data.files) && data.files.length > 0);
      reply = "工作区文件包括 " + data.files[0].name + "。";
      return { chunks: [reply] };
    });
    assert.equal(run.status, "completed");
    assert.equal(run.toolCalls, 8);
    assert.equal(run.modelRequests, 9);
    assert.ok(draftId && run.committedIds.includes(draftId));
    assert.equal(s.writes.length, 1);
    const toolEnds = s.events.filter(e => e.type === "tool.completed").map(e => e.payload.toolName);
    assert.deepEqual(toolEnds.slice(-2), [submit, "list_workspace_files"]);
    assert.ok(run.message.text.includes("已保存局部编目草稿 " + draftId));
    assert.ok(reply && run.message.text.includes(reply));
    assert.equal(s.session.history().at(-1)?.content, run.message.text);
  });
}

test("published inventory survives cancellation without committing history", async t => {
  const s = await scenario(t);
  s.session.subscribe(e => {
    if (e.type === "tool.completed" && e.payload.toolName === submit) s.session.cancel();
  });
  const run = await s.run(input, d => s.plan.shift()?.(d) ?? { error: "model failure" });
  assert.equal(run.status, "cancelled");
  assert.equal(run.committedIds.length, 3);
  assert.ok(run.error.message.includes(run.committedIds[2]));
  assert.deepEqual(s.session.history(), []);
  const draft = join(s.root, "artifacts", run.committedIds[2], "inventory.json");
  assert.equal(JSON.parse(await readFile(draft, "utf8")).status, "draft");
});
