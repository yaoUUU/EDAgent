import assert from "node:assert/strict";
import type { ToolResult } from "#contracts";
import type { BusinessTable, Proposal } from "#template-config";
import { formPdf } from "../grid/fixtures.js";
import { pdf } from "../pdf/fixtures.js";

export const submitTool = "submit_inventory_draft";
export const seededCell = "c999999";
export function inventoryAcceptancePrompt(correction: boolean, clarifyTemplate = false): string {
  const seed = correction ?
    "这是复核一份有错误的待提交提案的演练。第一份提案按原样携带待核格号 " + seededCell +
    " 和待核引文「未核实」，其余字段按真实工具结果填写。收到提交校验错误后，重新查询同一候选的原稿单元格，修正格号和引文后再提交。" : "";
  const purpose = clarifyTemplate ?
    "制模指制作供工程现场填写或签署的空白模板。固定参考资料的电子化属于资料转换。" : "";
  return "对工作区 PDF 的物理第1页做工程表格编目并保存草稿。" +
    "依据实际单元格原文分别提出分类和制模建议，引有判别力的单元格，无法核实的题名、编号留空待复核。" +
    purpose + seed + "在最终回答报告草稿 ID、覆盖物理页和待复核原因。";
}

export function assertReplyPhysicalPage(text: string, page: number): void {
  const normalized = text.normalize("NFKC").replace(/[*`]/g, "");
  const range = new RegExp(`物理\\s*(?:页\\s*:?\\s*(?:第\\s*)?${page}(?!\\d)|(?:第\\s*)?${page}\\s*页)`);
  assert.match(normalized, range);
}

export const examples = [
  { label: "classifies a site record on its first accepted submission", source: formPdf, expectedQuote: "实测值",
    category: "engineering_record", shouldCreateTemplate: "yes", correction: false, maxToolCalls: 10 },
  { label: "corrects a rejected cell and classifies a parameter table", source: () => pdf({
    text: "Manufacturing limits apply to each part. Consult these fixed specifications at inspection.",
    grids: 1,
    commands: "BT /F 7 Tf 39 684 Td (Tolerance) Tj 40 0 Td (Limit) Tj ET\n" +
      "BT /F 7 Tf 39 666 Td (Length) Tj 40 0 Td (+/-3 mm) Tj ET",
  }), expectedQuote: "Tolerance", category: "parameter_standard", shouldCreateTemplate: "no", correction: true, maxToolCalls: 14 },
] as const;
export type InventoryTrace =
  | { type: "proposal"; callId: string; args: Proposal }
  | { type: "result"; callId: string; name: string; result: ToolResult };

export function assertCorrectedReference(trace: InventoryTrace[], committedCallId: string) {
  const first = trace.find(event => event.type === "proposal");
  assert.ok(first?.type === "proposal");
  const rejected = first.args.tables[0].fragments[0];
  assert.equal(rejected.cellId, seededCell);
  const failure = trace.findIndex(event => event.type === "result" && event.callId === first.callId &&
    event.name === submitTool && !event.result.ok && event.result.error === "evidence_mismatch");
  assert.ok(failure > trace.indexOf(first), "the actual rejection must reach the model");
  const accepted = trace.findIndex(event => event.type === "proposal" && event.callId === committedCallId);
  assert.ok(accepted > failure, "the successful proposal must follow the rejection");
  const corrected = trace[accepted];
  assert.equal(corrected.type, "proposal");
  assert.equal(corrected.args.scanArtifactId, first.args.scanArtifactId);
  const fragment = corrected.args.tables.flatMap(t => t.fragments).find(f => f.candidateId === rejected.candidateId);
  assert.ok(fragment, "the corrected proposal must retain the original candidate");
  assert.notEqual(fragment.cellId, rejected.cellId, "repeating the original cell does not fix the citation");
  assert.ok(trace.slice(failure + 1, accepted).some(event => event.type === "result" &&
    event.name === "get_pdf_grid" && event.result.ok && event.result.data.mode === "cells" &&
    event.result.data.gridArtifactId === fragment.gridArtifactId && Array.isArray(event.result.data.cells) &&
    event.result.data.cells.some(cell => cell.cellId === fragment.cellId && typeof cell.text === "string" &&
      !cell.redacted && cell.text.includes(fragment.quote))), "corrected quote must come from evidence read after the rejection");
  return { before: rejected.cellId, after: fragment.cellId };
}

export function assertBusinessSuggestion(table: BusinessTable, expected: {
  category: BusinessTable["category"]; shouldCreateTemplate: BusinessTable["shouldCreateTemplate"];
}) {
  assert.equal(table.category, expected.category, "unexpected business category");
  assert.equal(table.shouldCreateTemplate, expected.shouldCreateTemplate, "unexpected template recommendation");
}
