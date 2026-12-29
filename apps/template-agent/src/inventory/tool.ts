import { createHash } from "node:crypto";
import { read } from "node:fs";
import { promisify } from "node:util";
import { ToolFailure, type RequiredTool, type ToolDefinition } from "@edagent/harness";
import type { SkillInfo } from "../skills/index.js";
import type { AuthorizedRead } from "../tools/inspect-document.js";
import { artifactReceipt, publishInventory, type Artifact, type ArtifactReceipt } from "../tools/pdf-artifacts.js";
import { draftSchema, type BusinessTable, type Proposal } from "./model.js";
import type { Observations } from "./observations.js";
import { resolveDraft } from "./validate.js";

interface Access {
  loaded(runId: string, sessionId: string): SkillInfo | undefined;
  scan(id: string, sessionId: string): Artifact | undefined;
  observations(): Observations;
  allowed(page: number): boolean;
  expectedPages(): readonly number[] | undefined;
  batchCandidates?(): ReadonlySet<string> | undefined;
  boundarySources?(): readonly { physicalPage: number; draft: ArtifactReceipt }[] | undefined;
  published?(receipt: ArtifactReceipt): void;
  parent(): string;
  sanitize(value: string): string;
  authorizedRead: AuthorizedRead;
  verifySourceIdentity(fileId: string): void;
}

const readChunk = promisify(read);
const toolName = "submit_inventory_draft";
const categories = { engineering_record: "工程填写表", parameter_standard: "参数标准表",
  classification: "分类或索引表", explanatory: "说明表", unknown: "类别待判断" };
const decisions = { yes: "建议制作模板", no: "建议不制模", undecided: "是否制模待判断" };
const reasons: Record<string, string> = {
  placeholder: "编号占位符待核对",
  missing_basis: "判断依据不全", decision_conflict: "分类与制模用途需核对", merge_conflict: "归并存在争议",
  scan_failed: "页面扫描失败", no_grid: "未检出网格", page_warning: "页面解析警告", unassigned: "片段归属未定",
  grid_needs_review: "网格结构异常", agent_question: "模型提出疑问", missing_title: "标题未核实",
  separate_title: "题名或编号与表体分离", number_conflict: "同号冲突", unknown_category: "类别未定",
  template_pending: "制模未定", continuation: "续表关系未确认",
  unverified_field: "引文角色或归属待核实", insufficient_classification_evidence: "分类依据不足",
};
type Summary = Pick<BusinessTable, "fragmentIds" | "category" | "shouldCreateTemplate" | "decisionStatus">;
const draftWriteAction = "提交|保存|生成|形成|创建|写入";
const draftObject = "(?:(?:局部|编目|的)*(?:草稿|结果|清单))";
const postDraftAction = new RegExp(
  "(?:" + draftWriteAction + ")(?:" + draftObject + ")?(?:成功|完成|完毕|好)?" +
  "(?:(?:之后|以后|后)[,，。;；]?(?:然后|随后|接着|再)?|[,，。;；]?(?:然后|随后|接着|再))" +
  "[,，。;；]?[^,，。;；！？!?\\r\\n]",
);

function requestsDraftWrite(input: string): boolean {
  const text = input.normalize("NFKC").replace(/[^\S\r\n]+/g, "");
  if (!text.includes("编目")) return false;
  const action = draftWriteAction;
  const actionWithObject = "(?:(?:把|将)[^，,。；;！？!?\r\n]{1,24})?(?:" + action + ")";
  const refusesWrite = new RegExp(
    "(?:取消|禁止|请勿|勿|不要|不用|不必|不需要|无需|别|不)" +
    "(?:再|直接|立即|现在|自动|替我|帮我)*" + actionWithObject,
  );
  const awaitingApproval = new RegExp(
    "(?:等|待|经)(?:我|用户|人工)[^，,。；;！？!?\r\n]{0,12}(?:确认|同意|批准|授权)" +
    "(?:之后|以后|后)?[，,]?(?:再|才(?:可以|能|可)?|方可|可以)?" + actionWithObject,
  );
  if (refusesWrite.test(text) || awaitingApproval.test(text)) return false;

  // Deferring a write takes precedence over any affirmative clause in the turn.
  const writeVerb = new RegExp(action);
  const writeClauses = text.split(/[，,。；;！？!?\r\n]/).filter(clause => writeVerb.test(clause));
  if (writeClauses.some(clause => /暂缓|推迟|延期|延后|暂停|稍后|晚点|下次/.test(clause))) return false;
  return writeClauses.some(clause => /草稿|结果|清单/.test(clause) && !/如何|怎么|怎样|是否可以|是否需要/.test(clause));
}

// A delivery constraint only. It never selects a skill, schedules a call or retries a write.
export function draftDelivery(input: string): RequiredTool | undefined {
  if (!requestsDraftWrite(input)) return;
  const hasFollowUp = postDraftAction.test(input.normalize("NFKC").replace(/\s+/g, ""));
  return {
    name: toolName, args: {}, recover: false, allowOtherTools: true, completeOnCommit: !hasFollowUp,
    answer(result, modelReply) {
      if (!result?.ok) return { status: "failed", error: { code: result?.error ?? "invalid_result",
        message: "没有取得通过校验的编目草稿，请确认文件、物理页和证据引用。" } };
      const d = result.data;
      const lines = ["已保存局部编目草稿 " + d.inventoryArtifactId + "。仅覆盖物理页 " +
        (d.scope as number[]).join("、") + "，候选片段 " + d.fragmentCount + " 个，逻辑表建议 " +
        d.tableCount + " 项，待复核 " + d.reviewCount + " 项。"];
      if (d.status === "partial") lines.push("状态为部分完成，未提交的请求物理页 " +
        (d.missingPages as number[]).join("、") + "。");
      for (const t of d.tables as Summary[]) {
        lines.push(t.fragmentIds.join("、") + "　" + categories[t.category] + "，" + decisions[t.shouldCreateTemplate] +
          (t.decisionStatus === "needs_review" ? "（待复核）" : "（模型建议）"));
      }
      if (d.reviewCount) lines.push("待复核原因包括" + (d.reviewCodes as string[]).map(code => reasons[code] ?? code).join("、") +
        "。逐项依据见 review-items.json。");
      if (hasFollowUp && modelReply?.text.trim()) lines.push("", "后续操作回复", modelReply.text);
      return { status: "completed", message: { role: "assistant", text: lines.join("\n") } };
    },
  };
}

export function inventoryTool(access: Access): ToolDefinition {
  return {
    name: toolName, parameters: draftSchema, awaitCleanup: true,
    description: "校验并保存指定物理页的局部编目草稿。须在本轮先加载对应技能，引用实际查页及格内原文。" +
      "links 只接受物理页码连续的片段对或同页片段对（同页禁止 merge）；不相邻物理页之间省略 links，分别提交各自的表。" +
      "只提交建议，证据与复核状态由程序核验。",
    async execute(args, { runId, sessionId, signal }) {
      const skill = access.loaded(runId, sessionId);
      if (!skill) throw new ToolFailure("skill_required");
      // Registry checked the closed schema recursively, including nested enum and length constraints.
      const proposal = args as typeof args & Proposal;
      JSON.stringify(proposal, (_, value: unknown) => {
        if (typeof value === "string" && (!value.trim() || access.sanitize(value) !== value ||
            /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(value)))
          throw new ToolFailure("invalid_arguments");
        return value;
      });
      const scan = access.scan(proposal.scanArtifactId, sessionId);
      if (!scan) throw new ToolFailure("stale_reference");
      if (proposal.pages.some(p => !access.allowed(p.physicalPage))) throw new ToolFailure("invalid_arguments");
      const candidateScope = access.batchCandidates?.();
      const boundarySources = access.boundarySources?.();
      const { inventory, grids, reviews } = await resolveDraft(proposal, scan, access.observations(), access.parent, signal,
        access.expectedPages(), candidateScope);
      const { scope, requestedScope, missingPages, status, schemaVersion, fragments, tables } = inventory;
      const manifest = { scope, requestedScope, missingPages, status, schemaVersion, sourceSha256: scan.sourceSha256, scanArtifactId: scan.artifactId,
        sourceFileId: scan.fileId, skillName: skill.name, skillVersion: skill.version,
        ...(candidateScope && { candidateScope: [...candidateScope] }),
        ...(boundarySources?.length && { boundarySources }),
        skillSourceHash: skill.sourceHash, createdAt: new Date().toISOString() };
      const artifact = await publishInventory(access.parent, scan, signal, { inventory, reviews, manifest },
        fileId => access.authorizedRead(fileId, signal, async (fd, size) => {
          const hash = createHash("sha256");
          const bytes = Buffer.alloc(65536);
          for (let offset = 0; offset < size;) {
            signal.throwIfAborted();
            const { bytesRead } = await readChunk(fd, bytes, 0, Math.min(bytes.length, size - offset), offset);
            if (!bytesRead) throw new ToolFailure("stale_reference");
            hash.update(bytes.subarray(0, bytesRead));
            offset += bytesRead;
          }
          if (hash.digest("hex") !== scan.sourceSha256 || access.scan(scan.artifactId, sessionId) !== scan)
            throw new ToolFailure("stale_reference");
          return {};
        }), () => {
          if (access.scan(scan.artifactId, sessionId) !== scan) throw new ToolFailure("stale_reference");
          access.verifySourceIdentity(scan.fileId);
        }, grids, scope);
      access.published?.(artifactReceipt(artifact));
      const inventoryArtifactId = artifact.artifactId;
      return { inventoryArtifactId, scope, missingPages, status, tableCount: tables.length, fragmentCount: fragments.length,
        reviewCount: reviews.length, reviewCodes: [...new Set(reviews.map(r => r.reasonCode))],
        tables: tables.map(({ fragmentIds, category, shouldCreateTemplate, decisionStatus }) =>
          ({ fragmentIds, category, shouldCreateTemplate, decisionStatus })) };
    },
    committedId: d => String(d.inventoryArtifactId),
    validateResult: d => typeof d.inventoryArtifactId === "string" && Array.isArray(d.scope) &&
      Array.isArray(d.missingPages) && d.status === (d.missingPages.length ? "partial" : "draft") &&
      Array.isArray(d.tables) && d.tables.length === d.tableCount && Number.isSafeInteger(d.reviewCount),
  };
}
