import type { RequiredTool, ToolData } from "@edagent/harness";
import type { PageIntent } from "./pdf-page-intent.js";
import type { Artifact } from "./tools/pdf-artifacts.js";
import { matchesPage, tableLimit, textLimit, type PageCursor } from "./tools/pdf-page.js";
import { maxPages } from "./tools/pdf-protocol.js";

interface Selection {
  files: { fileId: string; extension: string }[];
  selected?: string;
  artifacts?: Artifact[];
  cursor?: PageCursor;
}

// Explicit offsets take precedence. An exhausted stream must never default back to zero.
function windowFor(intent: PageIntent, previous?: PageCursor) {
  const { resume, limit, candidateLimit } = intent;
  const mode = intent.mode ?? (resume ? previous?.mode : "text");
  const text = mode === "text" || mode === "all";
  const tables = mode === "tables" || mode === "all";
  if (intent.invalid || (!text && (intent.offset !== undefined || limit !== undefined)) ||
      (!tables && (intent.candidateOffset !== undefined || candidateLimit !== undefined)))
    return { error: "请确认查页范围和分页参数。" };

  const offset = intent.offset ?? (resume ? previous?.nextOffset : 0);
  const candidateOffset = intent.candidateOffset ?? (resume ? previous?.nextCandidateOffset : 0);
  if (!mode || (text && offset === undefined) || (tables && candidateOffset === undefined))
    return { error: "没有对应的续读位置，请指定物理页和起始偏移。" };
  const finished = resume && (!text || offset === null) && (!tables || candidateOffset === null);
  const readText = text && (offset !== null || finished);
  const readTables = tables && (candidateOffset !== null || finished);
  const args: ToolData = { mode: readText && readTables ? "all" : readText ? "text" : readTables ? "tables" : "summary" };
  if (readText) Object.assign(args, { offset: offset ?? previous?.textLength, limit: limit ?? textLimit });
  if (readTables) Object.assign(args, { candidateOffset: candidateOffset ?? previous?.candidateTableCount,
    candidateLimit: candidateLimit ?? tableLimit });
  return { args, finished };
}

function renderPage(data: ToolData) {
  const lines: string[] = [];
  const page = "第 " + data.physicalPage + " 页";
  if (typeof data.text === "string") {
    // The extracted text is untrusted, including terminal escapes and bidi controls.
    const text = data.text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "�");
    if (data.offset) lines.push(page + "文字片段，从 offset=" + data.offset + " 开始。");
    lines.push(!data.hasText ? page + "未提取到文字（no_text）。" : text || "该偏移之后没有更多文字。");
    if (data.redacted) lines.push("部分文字已脱敏。");
    if (data.truncated) lines.push("文字已截断，下次从 offset=" + data.nextOffset + " 继续读取。");
    else if (data.offset) lines.push("本页文字已读完。");
  }
  if (data.candidateTableCount !== undefined) {
    const edges = data.edgeCount === undefined ? "" : data.edgeCount + " 条矢量边线，";
    lines.push(page + "有 " + edges + data.candidateTableCount + " 个候选网格片段。仅凭片段数无法确定工程业务表格数量。");
    if (data.candidateTableCount === 0) lines.push("未检出网格仍可能有表格。");
    if (Array.isArray(data.candidateTables)) {
      for (const table of data.candidateTables) {
        lines.push("候选 " + (table.candidateIndex + 1) + " 有 " + table.cellCount + " 格，边界框 " +
          JSON.stringify(table.boundingBox) + "。");
      }
      if (data.candidatesTruncated) lines.push("候选已截断，下次从 candidateOffset=" + data.nextCandidateOffset + " 继续读取。");
      else if (data.candidateOffset) lines.push("本页候选网格已读完。");
    }
    if (Array.isArray(data.warnings) && data.warnings.includes("no_edges")) lines.push("未发现矢量边线（no_edges），需复核。");
  }
  return lines.join("\n");
}

function unavailable(message: string): RequiredTool {
  return { name: "get_pdf_page", args: undefined,
    answer: () => ({ status: "failed", error: { code: "invalid_arguments", message } }) };
}

export function requirePage(intent: PageIntent, sessionId: string, saved: Selection,
  artifacts: () => Artifact[] | undefined): RequiredTool | undefined {
  const fileId = saved.selected;
  // Without a document context a bare page reference may concern the conversation itself.
  if (!saved.files.length && (intent.page === undefined || !intent.mode)) return;
  const belongs = (a: Artifact) => a.sessionId === sessionId && a.fileId === fileId;
  const source = saved.artifacts?.find(belongs);
  const cursor = saved.cursor;
  if (!fileId) return unavailable("请先选择要查看的 PDF。");
  if (!source && saved.files.find(f => f.fileId === fileId)?.extension !== "pdf")
    return unavailable("请先选择要查看的 PDF。");
  const { page } = intent;
  if (page === undefined) return unavailable("没有可续读的页面，请先指定物理页。");
  const max = source?.pageCount ?? maxPages;
  if (page < 1 || page > max) return unavailable("物理页码超出文档范围（1–" + max + "）。");

  const previous = cursor?.fileId === fileId && cursor.physicalPage === page ? cursor : undefined;
  const range = windowFor(intent, previous);
  if (range.error) return unavailable(range.error);

  // A successful single-page scan can establish the reference during this turn.
  const covering = () => artifacts()?.find(a => belongs(a) &&
    (!intent.resume || !previous || a.artifactId === previous.artifactId) &&
    a.requestedRange.startPage <= page && page <= a.requestedRange.endPage);
  const bind = (artifactId: unknown) => ({ artifactId, page, ...range.args });
  return {
    name: "get_pdf_page",
    get args() {
      const artifact = covering();
      return artifact && { artifactId: artifact.artifactId, page };
    },
    bindArgs: args => bind(args.artifactId),
    get prerequisite() {
      if (covering()) return;
      return { name: "scan_pdf", args: { fileId, startPage: page, endPage: page } };
    },
    answer(result) {
      if (!result) return { status: "failed", error: { code: "invalid_arguments",
        message: "第 " + page + " 页尚未扫描，请先扫描该页。" } };
      if (!result.ok) return { status: "failed", error: { code: result.error,
        message: result.error === "invalid_arguments" ? "请检查文字或候选网格的分页范围。" :
          "无法核实第 " + page + " 页，请检查文件并重新扫描。" } };
      const { data } = result;
      const artifact = covering();
      if (!artifact || !matchesPage(data, bind(artifact.artifactId)))
        return { status: "failed", error: { code: "invalid_result", message: "查页结果与请求不符。" } };
      if (data.status !== "completed") return { status: "failed", error: { code: "pdf_parse_failed",
        message: "第 " + page + " 页解析失败，无法提供该页内容。" } };
      const part = { text: "文字", tables: "候选网格", all: "文字和候选网格", summary: "统计" }[String(data.mode)];
      const text = range.finished ? "第 " + page + " 页" + part + "已读完。" : renderPage(data);
      return { status: "completed", message: { role: "assistant", text } };
    },
  };
}
