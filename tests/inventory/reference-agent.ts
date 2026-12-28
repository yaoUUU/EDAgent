import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AgentEvent, AgentRunResult, ToolData, ToolResult } from "#contracts";
import { createAgentRuntime, createAgentSession } from "#harness";
import { createMockModelProvider, createPiAdapter, type MockModelStep } from "#pi-adapter";
import { createWorkspace, skills, systemPrompt, type Proposal } from "#template-config";

type Args = Extract<MockModelStep, { calls: unknown }>["calls"][number]["arguments"];
type Script = Generator<{ name: string; arguments: Args }, string, ToolData>;
type Cell = { cellId: string; text: string };
type Heading = { titlePage: number; tableNumber: string; title: string };
const skillName = "engineering-form-inventory";
const skillInfo = skills.find(s => s.name === skillName)!;

// A deterministic provider fixture. Only ToolResult data goes into the suggestions.
// Keep a small set of notes per sample across turns, separate from Pi's chat history.
function sample(scope: number[]) {
  const pages: Proposal["pages"] = [], tables: Proposal["tables"] = [], headings: Heading[] = [];
  const links: NonNullable<Proposal["links"]> = [];
  let scanArtifactId: string;
  let draft: ToolData | undefined;

  function* outline(physicalPage: number): Script {
    const skill = yield { name: "load_skill", arguments: { name: skillName } };
    assert.equal(skill.name, skillName);
    assert.equal(skill.version, skillInfo.version);
    assert.equal(skill.sourceHash, skillInfo.sourceHash);
    assert.equal(skill.alreadyLoaded, false);
    assert.match(String(skill.instructions), /submit_inventory_draft/);
    if (!scanArtifactId) {
      const { files } = yield { name: "list_workspace_files", arguments: { extension: "pdf" } };
      assert.ok(Array.isArray(files) && files.length === 1);
      const scan = yield { name: "scan_pdf", arguments: {
        fileId: files[0].fileId, startPage: scope[0], endPage: scope.at(-1)!,
      } };
      assert.equal(scan.status, "completed");
      assert.ok(typeof scan.artifactId === "string");
      scanArtifactId = scan.artifactId;
    }
    const page = yield { name: "get_pdf_page", arguments: { artifactId: scanArtifactId, page: physicalPage, mode: "all" } };
    assert.equal(page.physicalPage, physicalPage);
    assert.ok(typeof page.text === "string" && !page.truncated && !page.candidatesTruncated);
    const lines = page.text.split("\n");
    const footer = lines.at(-1)!;
    pages.push({ physicalPage, ...(/^\d+$/.test(footer) ? { printedPage: footer } : {}) });
    for (const line of lines) {
      const heading = /^表(\S+)\s+(.+)$/.exec(line);
      if (heading) headings.push({ titlePage: physicalPage, tableNumber: heading[1], title: heading[2] });
    }
    assert.ok(Array.isArray(page.candidateTables));
    for (const { candidateId } of page.candidateTables) {
      const grid = yield { name: "extract_pdf_grid", arguments: { artifactId: scanArtifactId, physicalPage, candidateId } };
      assert.equal(grid.candidateId, candidateId);
      const { gridArtifactId } = grid;
      assert.ok(typeof gridArtifactId === "string");
      const head = yield { name: "get_pdf_grid", arguments: { gridArtifactId, mode: "cells", limit: Math.min(8, Number(grid.cellCount) - 1) } };
      assert.ok(Array.isArray(head.cells) && head.cells.length < Number(grid.cellCount));
      const cells: Cell[] = head.cells;
      const signature = cells.find(c => c.text.includes("项目专业质量检查员"));
      const previous = tables.at(-1);
      const last = previous?.fragments.at(-1);
      const signer = last?.additionalCells?.find(c => c.quote.includes("专业工长"));
      if (signature && previous && last && signer && cells.some(c => c.text.includes("监理单位"))) {
        previous.fragments.push({ candidateId, gridArtifactId, cellId: signature.cellId, quote: signature.text });
        previous.continuationType = "untitled";
        links.push({ from: last.candidateId, to: candidateId, outcome: "merge",
          support: { reason: "前页末行工长签署，页首质量检查员签署后接监理单位",
            refs: [last.candidateId + ":" + signer.cellId, candidateId + ":" + signature.cellId] } });
        continue;
      }
      const form = cells.find(c => c.text.includes("施工单位"));
      const standard = cells.find(c => c.text.includes("检查方法"));
      const category = form ? "engineering_record" : standard ? "parameter_standard" : "unknown";
      const heading = (form || standard) && headings.slice().reverse().find(h => h.titlePage >= physicalPage - 1 &&
        (form ? h.title.includes("验收") : h.title.includes("标准")));
      const code = form && lines.find(s => s.startsWith("编号"));
      let cell = form ?? standard ?? cells.find(c => /[\u4e00-\u9fff]/.test(c.text));
      const notes: Pick<Proposal["tables"][number], "continuationType" | "reviewReason" | "context"> = {};
      if (!heading) {
        notes.continuationType = "untitled";
        notes.reviewReason = "缺少可配对的独立题名，可能为无题续页，请核对前页列义和序号。";
      }
      if (grid.validationStatus === "needs_review") {
        const tail = yield { name: "get_pdf_grid", arguments: {
          gridArtifactId, mode: "cells", offset: Number(grid.cellCount) - 1, limit: 1,
        } };
        assert.ok(Array.isArray(tail.cells) && tail.cells.length === 1);
        cell = tail.cells[0];
        const quote = lines.find(s => cell?.text && s.includes(cell.text));
        if (quote) notes.context = { physicalPage, quote };
        notes.reviewReason = quote?.includes("应按表") ?
          "异常网格末格与页内填写指引重合，可能属于表外条文。请复核首字及下边界，保留原格。" :
          "结构异常，请对照原稿核实末行与表体边界。";
      }
      assert.ok(cell?.text);
      const supportingCell = form ?? standard;
      let additionalCells = supportingCell && supportingCell.cellId !== cell.cellId
        ? [{ cellId: supportingCell.cellId, quote: supportingCell.text }] : undefined;
      if (form && lines.at(-2)?.includes("专业工长")) {
        const end = yield { name: "get_pdf_grid", arguments: { gridArtifactId, mode: "cells",
          offset: Number(grid.cellCount) - 1, limit: 1 } };
        assert.ok(Array.isArray(end.cells));
        additionalCells = [{ cellId: end.cells[0].cellId, quote: end.cells[0].text }];
      }
      const refs = [candidateId + ":" + (supportingCell ?? cell).cellId];
      tables.push({ classificationBasis: { reason: form ? "施工信息及验收题名" : standard ? "检验方法与标准题名" : "缺题", refs },
        templateBasis: { reason: form ? "需填写施工主体" : standard ? "查阅检测方法" : "用途不明", refs },
        category, shouldCreateTemplate: form ? "yes" : standard ? "no" : "undecided",
        fragments: [{ candidateId, gridArtifactId, cellId: cell.cellId, quote: cell.text,
          ...(additionalCells && { additionalCells }) }],
        ...heading, ...(code ? { fillingCode: code, codePlaceholder: lines.find(s => /^□+$/.test(s)) } : {}), ...notes });
    }
    if (physicalPage !== scope.at(-1)) return "已查验物理页 " + physicalPage + "，尚未提交草稿。";
    draft = yield { name: "submit_inventory_draft", arguments: { scanArtifactId, pages, tables, links } };
    assert.equal(draft.status, "draft");
    assert.deepEqual(draft.scope, scope);
    return "物理页 " + scope.join("、") + " 的局部草稿已保存，待复核 " + draft.reviewCount + " 项。";
  }
  return { outline, result: () => draft };
}

// Let Pi issue each request and run its own sequential tool loop. The mock supplies
// one response per request and receives no disk handles or historical answers.
export async function runSample(root: string, scope: number[]) {
  const scenario = sample(scope);
  const steps: MockModelStep[] = [];
  const mock = createMockModelProvider(steps);
  const events: AgentEvent[] = [], runs: AgentRunResult[] = [];
  let script: Script, failure: unknown;
  const adapter = createPiAdapter({ systemPrompt }, { ...mock, streamFn(model, ctx, opts) {
    try {
      const last = ctx.messages.at(-1);
      let data: ToolData = {};
      if (last?.role === "toolResult") {
        assert.ok(last.content[0].type === "text");
        const result: ToolResult = JSON.parse(last.content[0].text);
        assert.ok(result.ok, last.toolName + ": " + (!result.ok && result.error));
        data = result.data;
      } else {
        assert.equal(last?.role, "user");
        assert.ok(String(ctx.messages[0].content).includes(skillName));
        assert.ok(!ctx.messages.some(m => m.role === "toolResult"));
      }
      const next = script.next(data);
      steps.push(next.done ? { chunks: [next.value] } : { calls: [{ id: randomUUID(), ...next.value }] });
    } catch (e) {
      failure = e;
      steps.push({ error: "参考样本的工具返回值不符合预期。" });
    }
    return mock.streamFn(model, ctx, opts);
  } });
  const local = createWorkspace(root, 20, s => s);
  const execute = local.registry.execute.bind(local.registry);
  local.registry.execute = async (...args) => {
    const result = await execute(...args);
    if (args[0] === "submit_inventory_draft" && result.ok) assert.equal(script.next(result.data).done, true);
    return result;
  };
  const session = createAgentSession(createAgentRuntime(adapter, local));
  session.subscribe(e => { events.push(e); });
  try {
    for (const page of scope) {
      script = scenario.outline(page);
      const run = await session.run("给工作区 PDF 的物理页 " + scope.join("、") + " 做工程表格编目，" +
        "本轮查验物理页 " + page + (page === scope.at(-1) ? "，汇总并提交局部草稿。" : "，暂不提交。"));
      if (failure) throw failure;
      runs.push(run);
      const trace = events.filter(e => e.runId === run.runId);
      const completed = trace.filter(e => e.type === "tool.completed");
      assert.equal(run.status, "completed", JSON.stringify(run));
      assert.equal(trace.at(-1)?.type, "run.completed");
      assert.equal(completed.length, run.toolCalls);
      assert.ok(run.toolCalls <= 8);
      assert.equal(run.modelRequests, run.toolCalls + (page === scope.at(-1) ? 0 : 1));
      assert.deepEqual(run.committedIds, completed.flatMap(e => e.payload.committedId ?? []));
      const loads = completed.filter(e => e.payload.toolName === "load_skill");
      assert.equal(loads.length, 1);
      assert.equal(loads[0].payload.sessionId, session.snapshot().sessionId);
      assert.partialDeepStrictEqual(loads[0].payload.metadata, { skillName, skillVersion: skillInfo.version,
        sourceHash: skillInfo.sourceHash, alreadyLoaded: false });
    }
    const result = scenario.result();
    assert.ok(result && typeof result.inventoryArtifactId === "string");
    assert.ok(runs.at(-1)?.committedIds.includes(result.inventoryArtifactId));
    const tools = events.filter(e => e.type === "tool.completed").map(e => e.payload.toolName);
    const count = (name: string) => tools.filter(t => t === name).length;
    assert.equal(count("scan_pdf"), 1);
    assert.equal(count("get_pdf_page"), scope.length);
    assert.equal(count("extract_pdf_grid"), result.fragmentCount);
    assert.equal(count("submit_inventory_draft"), 1);
    const usage = session.snapshot().usage;
    return { inventoryArtifactId: result.inventoryArtifactId, scope, result, tools,
      metrics: { turns: usage.requests, modelRequests: usage.modelRequests, toolCalls: usage.toolCalls,
        skillLoads: count("load_skill"), totalTokens: usage.tokens.totalTokens ?? null,
        durationMs: runs.reduce((sum, r) => sum + r.metrics.durationMs, 0) },
      runs: runs.map(({ runId, modelRequests, toolCalls, committedIds, metrics }) =>
        ({ runId, modelRequests, toolCalls, committedIds, durationMs: metrics.durationMs })) };
  } finally { await session.dispose(); }
}
