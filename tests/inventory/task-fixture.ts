import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createMockModelProvider, type MockModelStep, type PiModelProvider } from "#pi-adapter";
import type { ToolData, ToolResult } from "#contracts";
import type { Proposal } from "#template-config";

type Call = Extract<MockModelStep, { calls: unknown }>["calls"][number];
interface BatchInput { scanArtifactId: string; pages: number[]; candidateIds: string[]; primaryPages: number[];
  boundary?: (ToolData & { physicalPage: number; grids: ToolData[] })[] }
interface Cell { cellId: string; text: string; redacted?: boolean }
interface FixtureOptions {
  fail?: (batch: BatchInput) => boolean;
  onRequest?: (batch: BatchInput) => void;
  propose?: (draft: Proposal, input: BatchInput, pages: ToolData[]) => void;
  expectedToolError?: string;
  tokens?: number;
}

export function taskModel(options: FixtureOptions = {}): PiModelProvider {
  const mock = createMockModelProvider();
  const streamFn: PiModelProvider["streamFn"] = (model, context, settings) => {
    const user = context.messages.find(m => m.role === "user");
    assert.ok(user);
    assert.equal(context.messages.filter(m => m.role === "user").length, 1);
    const input: BatchInput = JSON.parse(String(user.content));
    const system = String(context.messages.find(m => m.role === "system")?.content);
    if (input.boundary?.length || !input.candidateIds.length) {
      assert.match(system, /# 工程表格编目批次/);
      assert.doesNotMatch(system, /## 地区经验的适用范围/);
    } else assert.match(system, /## 地区经验的适用范围/);
    if (options.expectedToolError && context.messages.some(m => m.role === "toolResult" &&
        m.content.some(c => c.type === "text" && JSON.parse(c.text).error === options.expectedToolError)))
      return createMockModelProvider([{ chunks: ["证据未通过校验。"] }]).streamFn(model, context, settings);
    const results = context.messages.flatMap(m => {
      if (m.role !== "toolResult") return [];
      const content = m.content[0];
      if (content.type !== "text") return [];
      const result: ToolResult = JSON.parse(content.text);
      assert.ok(result.ok, m.toolName + " " + JSON.stringify(result));
      return [{ name: m.toolName, data: result.data }];
    });
    const of = (name: string) => results.filter(r => r.name === name).map(r => r.data);
    const call = (name: string, args: Call["arguments"]): Call => ({ name, arguments: args, id: randomUUID() });
    const invoke = (calls: Call[]) => createMockModelProvider([{ calls, tokens: options.tokens }]).streamFn(model, context, settings);
    options.onRequest?.(input);
    if (options.fail?.(input)) return createMockModelProvider([{ error: "test_failure" }]).streamFn(model, context, settings);
    const fresh = of("get_pdf_page");
    const boundary = input.boundary ?? [];
    const pages = [...fresh, ...boundary];
    const unread = input.pages.filter(page => !pages.some(p => p.physicalPage === page));
    if (unread.length) return invoke(unread.map(page => {
      const ids = input.candidateIds.filter(id => id.startsWith("p" + page + "-t"));
      const offset = ids.length ? Number(ids[0].split("-t")[1]) : 0;
      return call("get_pdf_page", { artifactId: input.scanArtifactId, page, mode: "all", candidateOffset: offset });
    }));
    const remainingText = fresh.filter(p => Array.isArray(p.candidateTables) && p.candidateTables.length === 0 &&
      p.truncated && !fresh.some(other => other.physicalPage === p.physicalPage && other.offset === p.nextOffset));
    if (remainingText.length) return invoke(remainingText.map(p => call("get_pdf_page", { artifactId: input.scanArtifactId,
      page: Number(p.physicalPage), offset: Number(p.nextOffset), mode: "all" })));
    const reused = boundary.flatMap(page => page.grids);
    if (boundary.length && !reused.length) {
      for (const result of of("get_pdf_grid")) {
        if (!(result.cells as Cell[]).length) continue;
        assert.ok(input.candidateIds.includes(String(result.candidateId)));
        assert.ok(input.pages.includes(Number(result.physicalPage)));
      }
    }
    const grids = [...reused, ...of("extract_pdf_grid")].sort((a, b) =>
      input.candidateIds.indexOf(String(a.candidateId)) - input.candidateIds.indexOf(String(b.candidateId)));
    const unextracted = input.candidateIds.filter(id => !grids.some(grid => grid.candidateId === id));
    if (unextracted.length)
      return invoke(unextracted.map(candidateId => {
        const page = pages.find(p => (p.candidateTables as { candidateId: string }[]).some(c => c.candidateId === candidateId));
        assert.ok(page, candidateId);
        return call("extract_pdf_grid", { artifactId: input.scanArtifactId, candidateId, physicalPage: Number(page.physicalPage) });
      }));
    const cells = [...reused, ...of("get_pdf_grid")];
    const requests = grids.flatMap(grid => {
      const windows = cells.filter(c => c.gridArtifactId === grid.gridArtifactId);
      if (windows.some(w => (w.cells as Cell[]).some(cell => cell.text.trim() && !cell.redacted))) return [];
      const last = windows.at(-1);
      if (last && last.nextOffset === null) return [];
      return [call("get_pdf_grid", { gridArtifactId: String(grid.gridArtifactId), mode: "cells",
        ...(last && { offset: Number(last.nextOffset) }), limit: 12 })];
    });
    if (requests.length) return invoke(requests);
    const tables = grids.flatMap(grid => {
      const cell = cells.filter(c => c.gridArtifactId === grid.gridArtifactId).flatMap(c => c.cells as Cell[])
        .find(c => c.text.trim() && !c.redacted);
      if (!cell) return [];
      const fragment = { candidateId: String(grid.candidateId), gridArtifactId: String(grid.gridArtifactId),
        cellId: cell.cellId, quote: Array.from(cell.text.trim()).slice(0, 120).join("") };
      const refs = [fragment.candidateId + ":" + fragment.cellId];
      return [{ category: "unknown" as const, shouldCreateTemplate: "undecided" as const, fragments: [fragment],
        classificationBasis: { reason: "离线夹具引用实际单元格，类别留待人工核对。", refs },
        templateBasis: { reason: "离线夹具引用实际单元格，制模建议留待核对。", refs } }];
    });
    const draft: Proposal = { scanArtifactId: input.scanArtifactId, pages: input.pages.map(physicalPage => ({ physicalPage })), tables };
    options.propose?.(draft, input, pages);
    const args: Call["arguments"] = JSON.parse(JSON.stringify(draft));
    return invoke([call("submit_inventory_draft", args)]);
  };
  return { ...mock, streamFn(...args) {
    try { return streamFn(...args); }
    catch (error) {
      console.error(error);
      throw error;
    }
  } };
}
