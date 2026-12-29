import { ToolFailure, ToolRegistry, type ToolDefinition } from "@edagent/harness";
import { logicalId } from "./admission.js";
import type { ReconstructionPlan } from "./model.js";
import type { TemplateService } from "./service.js";

type Field = ToolDefinition["parameters"]["properties"][string];
const text = (maxLength: number): Field => ({ type: "string", maxLength });
const integer = (minimum: number, maximum: number): Field => ({ type: "integer", minimum, maximum });
const obj = (properties: Record<string, Field>, ...required: string[]): ToolDefinition["parameters"] =>
  ({ type: "object", properties, required, additionalProperties: false });
const array = (maxItems: number, items: Field): Field => ({ type: "array", maxItems, items });
const ref = { fragmentId: text(80), cellId: text(20) };
const cell = obj(ref, "fragmentId", "cellId");
const reason = text(380);
const proposal = obj({
  cells: array(160, obj({ ...ref, reason, role: { type: "string", enum: ["header", "body", "signature", "date", "note"] },
    kind: { type: "string", enum: ["fixed", "input", "structural_blank", "unclassified_blank"] } },
  "fragmentId", "cellId", "reason")),
  joins: array(60, obj({ upper: cell, lower: cell, reason }, "upper", "lower", "reason")),
  repeatedHeaders: array(18, obj({ originalFragmentId: text(80), repeatedFragmentId: text(80),
    originalRow: integer(0, 100000), rowCount: integer(1, 1000), reason },
  "originalFragmentId", "repeatedFragmentId", "originalRow", "rowCount", "reason")),
  notes: array(35, obj({ physicalPage: integer(1, 100000), lineIndex: integer(0, 100000), reason },
    "physicalPage", "lineIndex", "reason")),
  reviews: array(80, obj({ ...ref, reason }, "fragmentId", "cellId", "reason")),
});

export function registerTemplateTools(registry: ToolRegistry, access: {
  service?: TemplateService; requested: () => string | undefined;
  loaded: (runId: string, sessionId: string) => unknown;
  sanitize: (s: string) => string;
}) {
  function service(id: unknown, runId: string, sessionId: string, write: boolean) {
    if (!access.loaded(runId, sessionId)) throw new ToolFailure("skill_required");
    const request = access.requested();
    if (typeof id !== "string" || !logicalId.test(id) || !request || !request.split(/[^a-z0-9-]+/u).includes(id) ||
        (write && (!/(?:生成|制作|写出)[^。；！？\n]{0,120}(?:Excel|xlsx|模板)|(?:Excel|xlsx|模板)[^。；！？\n]{0,120}(?:生成|制作|写出)/iu.test(request) ||
          /(?:请勿|不要|不必|不需要|无需|禁止|待确认|如何|怎么|只分析|仅分析|暂不|不生成|不制作|不写出)/u.test(request)))) {
      throw new ToolFailure("invalid_arguments");
    }
    if (!access.service) throw new ToolFailure("stale_reference");
    return access.service;
  }
  registry.register({
    name: "get_template_source",
    description: "读取本轮指定逻辑表的人工准入与原稿证据。未指定 fragmentId 返回摘要。指定后分段返回单元格及格外原文。",
    parameters: obj({ logicalTableId: text(80), fragmentId: text(80), offset: integer(0, 50000),
      limit: integer(1, 24), view: { type: "string", enum: ["cells", "lines"] } }, "logicalTableId"),
    async execute(args, { runId, sessionId, signal }) {
      const target = service(args.logicalTableId, runId, sessionId, false);
      const result = await target.read(String(args.logicalTableId), signal);
      const fragment = result.fragments.find(f => f.fragmentId === args.fragmentId);
      if (!args.fragmentId) return { logicalTableId: args.logicalTableId, title: result.table.title ?? null,
        tableNumber: result.table.tableNumber ?? null, approved: true, physicalPages: result.item.physicalPages,
        fragments: result.fragments.map(f => ({ fragmentId: f.fragmentId, physicalPage: f.physicalPage,
          boundingBox: f.boundingBox, rows: f.grid.rowCount, columns: f.grid.columnCount, cells: f.grid.cells.length })) };
      if (!fragment) throw new ToolFailure("invalid_arguments");
      const offset = Number(args.offset ?? 0);
      const limit = Number(args.limit ?? 16);
      const top = fragment.boundingBox[1], bottom = fragment.boundingBox[3];
      const items = args.view === "lines" ?
        fragment.lines.filter(line => {
          const y = line.boundingBox[1];
          return line.physicalPage !== fragment.physicalPage || (top - 60 <= y && y < top) ||
            (bottom - 1 <= y && y <= bottom + 90);
        }) : fragment.grid.cells;
      return { logicalTableId: args.logicalTableId, fragmentId: fragment.fragmentId, physicalPage: fragment.physicalPage,
        items: items.slice(offset, offset + limit).map(i => ({ ...i, text: access.sanitize(i.text.slice(0, 500)),
          textTruncated: i.text.length > 500 })),
        nextOffset: offset + limit < items.length ? offset + limit : null };
    },
    validateResult(data, args) { return data.logicalTableId === args.logicalTableId; },
  });
  registry.register({
    name: "generate_excel_template",
    description: "提交证据绑定的结构还原方案并生成可编辑 Excel。只在用户明确要求生成已准入的指定逻辑表时调用。",
    parameters: obj({ logicalTableId: text(80), plan: proposal }, "logicalTableId", "plan"),
    timeoutMs: 90000,
    async execute(args, { runId, sessionId, signal }) {
      const target = service(args.logicalTableId, runId, sessionId, true);
      JSON.stringify(args.plan, (_, value: unknown) => {
        if (typeof value === "string" && (!value.trim() || value !== access.sanitize(value) ||
            /[\u0000-\u001f\u007f]/u.test(value))) throw new ToolFailure("invalid_arguments");
        return value;
      });
      const result = await target.generate(String(args.logicalTableId), args.plan as ReconstructionPlan, signal);
      const { runId: templateRunId, logicalTableId, status, errors, files, counts } = result.report;
      return { templateRunId, logicalTableId, status, errors: errors.slice(0, 10).map(access.sanitize), files, counts };
    },
    committedId: data => String(data.templateRunId),
    validateResult(data, args) {
      return data.logicalTableId === args.logicalTableId && ["passed", "failed", "cancelled"].includes(String(data.status));
    },
  });
}

export function validatePlan(raw: string): ReconstructionPlan {
  const parsed: unknown = JSON.parse(raw);
  const registry = new ToolRegistry();
  registerTemplateTools(registry, { requested: () => undefined, loaded: () => undefined, sanitize: s => s });
  if (!registry.accepts("generate_excel_template", { logicalTableId: "plan-check", plan: parsed }))
    throw new Error("template_plan_invalid");
  return parsed as ReconstructionPlan;
}
