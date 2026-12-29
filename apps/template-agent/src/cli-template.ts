import { join, resolve } from "node:path";
import { checkedBytes } from "./template/admission.js";
import type { TemplateService } from "./template/service.js";
import { validatePlan } from "./template/tools.js";

export const templateHelp = [
  "/template list 查看已获得制模准入的逻辑表",
  "/template source <逻辑表ID> 查看已核验的组成片段和来源",
  "/template generate <逻辑表ID> [--plan 方案JSON路径] 生成 Excel",
  "/template show <运行ID> 查看生成结果与自动校验报告",
  "/template structure <运行ID> 查看结构模型路径、尺寸和待人工复核事项",
].join("\n");

export async function runTemplate(templates: TemplateService, text: string, signal: AbortSignal) {
  if (text === "/template") return templateHelp;
  if (text === "/template list") {
    const items = await templates.list(signal);
    return items.map(item => [item.logicalTableId, item.tableNumber, item.title,
      "物理页 " + item.physicalPages.join("、"), item.error ?? "准入核验通过"].filter(Boolean).join(" "))
      .join("\n") || "暂无获得制模准入的逻辑表。";
  }
  const match = /^\/template\s+(source|generate|show|structure)\s+([a-z0-9-]+)(?:\s+--plan\s+(.+))?$/u.exec(text);
  if (!match || (match[3] && match[1] !== "generate")) throw new Error("invalid_template_command");
  const [, action, id, planPath] = match;
  if (action === "source") {
    const result = await templates.read(id, signal);
    return [id + " " + (result.table.title ?? ""), "原稿 " + result.pdfPath,
      ...result.fragments.map(f => f.fragmentId + " 物理页 " + f.physicalPage + " " + f.candidateId + " " +
        f.grid.rowCount + " 行 × " + f.grid.columnCount + " 列")].join("\n");
  }
  const result = action === "generate" ? await templates.generate(id, planPath ?
    validatePlan((await checkedBytes(resolve(planPath.replace(/^"(.*)"$/u, "$1")), 256 * 1024, signal)).toString("utf8")) :
    undefined, signal) : await templates.show(id, action === "structure");
  const { report, folder, structure } = result;
  return ["制模 " + report.runId + " " + report.status, "物理页 " + report.physicalPages.join("、"),
    ...Object.values(report.files).map(file => join(folder, file)), join(folder, "validation.json"),
    ...report.errors, ...structure ? [
      structure.table.rowHeightsPt.length + " 行 × " + structure.table.columnWidthsPt.length + " 列",
      ...structure.table.reviews.map(r => r.code + " " + r.detail),
    ] : []].join("\n");
}
