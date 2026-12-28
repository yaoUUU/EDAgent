import type { RequiredTool, ToolData } from "@edagent/harness";
import { pageNumber } from "./pdf-page-intent.js";
import type { Artifact } from "./tools/pdf-artifacts.js";
import type { Candidate } from "./tools/pdf-protocol.js";
import type { PageCursor } from "./tools/pdf-page.js";

export interface GridCursor {
  gridArtifactId: string;
  args?: ToolData;
  nextOffset?: number | null;
  total?: number;
  pendingText?: { cellId: string; nextTextOffset: number }[];
  activeCellId?: string;
}

export function makeGridCursor(gridArtifactId: string, previous?: GridCursor, args?: ToolData, result?: ToolData): GridCursor {
  const pendingText = Array.isArray(result?.cells) ? result.cells.flatMap((cell: ToolData) =>
    cell.textTruncated && typeof cell.cellId === "string" && typeof cell.nextTextOffset === "number"
      ? [{ cellId: cell.cellId, nextTextOffset: cell.nextTextOffset }] : []) : [];
  // A text slice is projected as a one-element list. Keep the original list's
  // selection and offset, and replace just the selected cell's text position.
  if (previous?.gridArtifactId === gridArtifactId && typeof args?.cellId === "string" &&
      previous.pendingText?.some(c => c.cellId === args.cellId && c.nextTextOffset === args.textOffset)) {
    return { ...previous, activeCellId: args.cellId,
      pendingText: [...previous.pendingText.filter(c => c.cellId !== args.cellId), ...pendingText] };
  }
  return { gridArtifactId, args: args && { ...args }, pendingText: pendingText.length ? pendingText : undefined,
    nextOffset: result?.nextOffset as number | null | undefined, total: result?.total as number | undefined };
}

interface Selection {
  selected?: string;
  artifacts?: Artifact[];
  cursor?: PageCursor;
  candidates?: Candidate[];
  gridCursor?: GridCursor;
}

function render(d: ToolData) {
  const lines: string[] = [];
  if (d.mode === "structure" || !d.mode || d.mode === "summary") {
    lines.push("网格共 " + d.rowCount + " 行、" + d.columnCount + " 列，" + d.cellCount +
      " 个实际单元格，其中 " + d.mergedCellCount + " 个合并格" +
      (d.emptyCellCount === undefined ? "。" : "、" + d.emptyCellCount + " 个空白格。"));
  }
  if (d.validationStatus === "needs_review") {
    lines.push("原稿需复核（needs_review），请核对缺格、重叠或未归属的字形。" +
      (d.issues ? JSON.stringify(d.issues) : ""));
  }
  if (Array.isArray(d.cells)) {
    lines.push("行列从 0 起。");
    for (const c of d.cells) {
      const value = typeof c.text === "string" ? " " + (c.isEmpty ? "（空白）" : JSON.stringify(c.text)) : "";
      lines.push(c.cellId + " 行 " + c.row + " 列 " + c.column + "，跨 " + c.rowSpan + " 行 " + c.columnSpan + " 列" +
        value + (c.redacted ? "（已脱敏）" : "") + (c.textTruncated ? "（文字截断，textOffset=" + c.nextTextOffset + "）" : ""));
    }
    if (!d.cells.length) lines.push(d.mode === "cells" ? "当前范围的单元格文字已读完。" : "当前范围没有更多单元格。");
  }
  if (d.mode === "evidence") lines.push(JSON.stringify({ glyphs: d.glyphs, edges: d.edges, images: d.images }));
  if (d.truncated) lines.push((d.mode === "cells" ? "单元格列表" : "结果") + "已截断，下次从 offset=" + d.nextOffset + " 继续读取。");
  return lines.join("\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "�");
}

const answer: RequiredTool["answer"] = result => {
  if (result?.ok) return { status: "completed", message: { role: "assistant", text: render(result.data) } };
  return { status: "failed", error: { code: result?.error ?? "invalid_arguments",
    message: result && ["candidate_mismatch", "artifact_invalid", "stale_reference"].includes(result.error)
      ? "来源或候选已失效，请重新选择文件并扫描。"
      : "未取得对应网格的核验结果，请确认已扫描的物理页、候选序号和读取范围。" } };
};

function continueGrid(last: GridCursor, input: string): RequiredTool | undefined {
  const { gridArtifactId, pendingText = [] } = last;
  const more = /^(?:请)?继续(?:查看|看|读取|读)?(后面|剩下|剩余)?的?(\d+)?个?(单元格)?[?。!]*$/.exec(input);
  const text = /^(?:请)?继续(?:查看|看|读取|读)?(?:单元格)?(c\d+)?(?:单元格)?的?(?:剩余|剩下|截断)?的?(?:文字|文本|内容)?[?。!]*$/i.exec(input);
  const reply = pendingText.length ? /^(?:单元格)?(c\d+)[?。!]*$/i.exec(input) : null;
  const specified = (text?.[1] ?? reply?.[1])?.toLowerCase();
  const generic = /^(?:还有吗|继续下一段|从上次截断的位置继续)[?。!]*$/.test(input);
  if (!more && !specified && !(last.args?.mode === "cells" && (text || generic))) return;
  const list = more?.[2] || (more?.[1] && more[3]);
  let args: ToolData;
  if (specified || (!list && pendingText.length)) {
    const target = specified ?? last.activeCellId;
    const cell = target ? pendingText.find(c => c.cellId === target) : pendingText.length === 1 ? pendingText[0] : undefined;
    if (!cell) {
      const message = pendingText.length ? "请指定要续读文字的单元格（" + pendingText.map(c => c.cellId).join("、") + "）。" :
        "没有该单元格的文字续读位置，请先查询该格。";
      return { name: "get_pdf_grid", args: undefined, recover: false,
        answer: () => ({ status: "completed", message: { role: "assistant", text: message } }) };
    }
    args = { gridArtifactId, mode: "cells", cellId: cell.cellId, textOffset: cell.nextTextOffset };
  } else {
    if (!last.args || last.total === undefined) return;
    args = { ...last.args, offset: last.nextOffset ?? last.total, limit: Number(more?.[2] ?? last.args.limit ?? 20) };
    delete args.textOffset;
  }
  return { name: "get_pdf_grid", args: { gridArtifactId }, bindArgs: () => args, answer };
}

// Only bind unambiguous selectors and short factual follow-ups. Other questions
// (including comparisons, evidence analysis and row/column queries) stay with Pi.
export function requireGrid(input: string, sessionId: string, saved: Selection, current: () => Selection): RequiredTool | undefined {
  const text = input.normalize("NFKC").replace(/\s+/g, "");
  const request = /^(?:请|帮我)?提取(?:物理)?第(\d+|[一二两三四五六七八九十百千零]+)页的?第(\d+|[一二两三四五六七八九十]+)(?:个|张)?(?:候选)?(?:表格|网格|表)(?:片段)?(?:的?(?:单元格)?结构)?[。!]*$/.exec(text);
  if (request) {
    const page = pageNumber(request[1]), ordinal = pageNumber(request[2]);
    const scan = page && saved.artifacts?.find(s => s.sessionId === sessionId && s.fileId === saved.selected &&
      s.requestedRange.startPage <= page && page <= s.requestedRange.endPage);
    if (!scan || !ordinal) return { name: "extract_pdf_grid", args: undefined, recover: false, answer };
    const { artifactId } = scan;
    return {
      name: "extract_pdf_grid", recover: false,
      prerequisite: { name: "get_pdf_page", args: { artifactId, page, mode: "tables" } },
      get args() {
        const { cursor, candidates } = current();
        if (cursor?.artifactId !== artifactId || cursor.physicalPage !== page) return;
        const candidate = candidates?.find(c => c.candidateIndex === ordinal - 1);
        return candidate && { artifactId, physicalPage: page, candidateId: candidate.candidateId };
      },
      answer,
    };
  }

  const last = saved.gridCursor;
  if (!last || /第.+页|如果|解释|比较|不要看|禁止/.test(text)) return;
  const { gridArtifactId } = last;
  const single = /^(?:请|只|仅|查看|看|读取|查询)*(?:单元格)?(c\d+)(?:单元格)?的?(字形|边线|图片|文字|文本|结构)(?:颜色|位置)?[?。!]*$/i.exec(text);
  const first = /^(?:请|只|仅|查看|看|读取|列出)*前(\d+)个单元格(?:的)?(?:文字|文本|内容)(?:是什么)?[?。!]*$/.exec(text);
  let args: ToolData;
  if (single) {
    const cellId = single[1].toLowerCase();
    const kind = new Map([["字形", "glyphs"], ["边线", "edges"], ["图片", "images"]]).get(single[2]);
    args = kind ? { gridArtifactId, mode: "evidence", kind, cellId } :
      { gridArtifactId, mode: single[2] === "结构" ? "structure" : "cells", cellId };
  } else if (first) args = { gridArtifactId, mode: "cells", offset: 0, limit: Number(first[1]) };
  else if (/^(?:请|只|仅|查询|查看|列出|告诉我|这张表|这个网格|这张表格|有|共|多少|几个|个|单元格|数量|合并区域|合并格|哪些|[?,。!])+$/.test(text) &&
      /单元格|合并/.test(text) && /多少|几个|数量|哪些|列出|合并区域/.test(text))
    args = (/哪些|列出/.test(text) || !/多少|几个|数量/.test(text)) && text.includes("合并")
      ? { gridArtifactId, mode: "structure", filter: "merged", limit: 100 }
      : { gridArtifactId, mode: "summary" };
  else return continueGrid(last, text);
  return { name: "get_pdf_grid", args: { gridArtifactId }, bindArgs: () => args, answer };
}
