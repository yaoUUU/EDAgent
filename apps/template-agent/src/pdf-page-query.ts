import type { RequiredTool, ToolData } from "@edagent/harness";
import type { Artifact } from "./tools/pdf-artifacts.js";

// Read common Chinese page numbers as well as decimal numbers (including full-width digits).
function pageNumber(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  const digits = value.replace(/[零〇一二两三四五六七八九]/g,
    digit => String("零一二三四五六七八九".indexOf(digit.replace("〇", "零").replace("两", "二"))));
  if (/^\d+$/.test(digits)) return Number(digits);
  const parts = /^(?:([1-9])千)?0?(?:([1-9])百)?0?(?:([1-9]?)十)?0?([1-9])?$/.exec(digits);
  if (!parts) return;
  return Number(parts[1] ?? 0) * 1000 + Number(parts[2] ?? 0) * 100 +
    Number(parts[3] === "" ? 1 : parts[3] ?? 0) * 10 + Number(parts[4] ?? 0);
}

function requestedPage(input: string, lastPage?: number) {
  const text = input.normalize("NFKC").replace(/\bpage\s+(\d+)\b/gi, "第$1页").replace(/\s+/g, "");
  // Keep file selection, scans, multiple targets and semantic requests in the normal Pi flow.
  if (/另一|另外|第[\d零〇一二两三四五六七八九十百千]+[份个本]|\.pdf|[《「“]|印刷页/i.test(text)) return;
  if (/重扫|重新扫描|扫描(?:物理)?第|创建|制作|翻译|总结|概括|分析|解释|排版|假如|如果|比如|例如/.test(text)) return;
  if (/(?:别|不|不要|无需|不用|禁止|不必)(?:再|去|直接)?(?:看|查|读|提取|显示|打开|调用)/.test(text)) return;
  if (/[零〇一二两三四五六七八九十百千\d]页?[-~—至到、,和与及](?:第)?[零〇一二两三四五六七八九十百千\d]/.test(text)) return;
  const pages = [...text.matchAll(/第(?:物理)?(\d+|[零〇一二两三四五六七八九十百千]+)页|([上下])一?页/g)];
  if (pages.length !== 1) return;
  const rest = text.replace(pages[0][0], "").replace(/[，,。.!?？！:：]/g, "");
  const short = rest.replace(/那|再|还有|然后|请|帮我|也|只|看看?|查看|查询|查|读取?|打开|显示|展示|物理|这一?页|该页|呢|吧|一下|please|show|read/gi, "");
  if (short && !/文字|正文|原文|文本|内容|写了什么|有什么|是什么|候选|网格|单元格|几格|边线|边界框|代码/.test(text)) return;
  const [, number, direction] = pages[0];
  if (direction) return lastPage === undefined ? undefined : lastPage + (direction === "下" ? 1 : -1);
  return pageNumber(number);
}

function renderPage(data: ToolData, page: number, input: string) {
  const lines: string[] = [];
  const grids = /候选|网格|表格|单元格|几格|边线|坐标|边界框/.test(input);
  if (!grids || /内容|文字|正文|原文|文本/.test(input)) {
    // The extracted text is untrusted, including terminal escapes and bidi controls.
    const text = String(data.text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "�");
    if (data.offset) lines.push("第 " + page + " 页文字片段，从 offset=" + data.offset + " 开始。");
    lines.push(!data.hasText ? "第 " + page + " 页未提取到文字（no_text）。" : text || "该偏移之后没有更多文字。");
    if (data.redacted) lines.push("部分文字已脱敏。");
    if (data.truncated) lines.push("文字已截断，下次从 offset=" + data.nextOffset + " 继续读取。");
  }
  if (grids && Array.isArray(data.candidateTables)) {
    lines.push("第 " + page + " 页有 " + data.edgeCount + " 条矢量边线，" + data.candidateTableCount + " 个候选网格片段。");
    for (const table of data.candidateTables) {
      lines.push("候选 " + (table.candidateIndex + 1) + " 有 " + table.cellCount + " 格，边界框 " +
        JSON.stringify(table.boundingBox) + "。");
    }
    if (data.candidatesTruncated) lines.push("候选已截断，下次从 candidateOffset=" + data.nextCandidateOffset + " 继续读取。");
    if (Array.isArray(data.warnings) && data.warnings.includes("no_edges")) lines.push("未发现矢量边线（no_edges），需复核。");
  }
  return lines.join("\n");
}

export function requirePage(input: string, sessionId: string,
  saved: { selected?: string; artifacts?: Artifact[]; lastPage?: number },
  artifacts: () => Artifact[] | undefined): RequiredTool | undefined {
  const fileId = saved.selected;
  const belongs = (a: Artifact) => a.sessionId === sessionId && a.fileId === fileId;
  const source = saved.artifacts?.find(belongs);
  if (!source) return;
  const page = requestedPage(input, saved.lastPage);
  if (page === undefined) return;
  const inRange = page >= 1 && page <= source.pageCount;
  // A successful single-page scan can establish the reference during this turn.
  const covering = () => artifacts()?.find(a => belongs(a) &&
    a.requestedRange.startPage <= page && page <= a.requestedRange.endPage);
  return {
    name: "get_pdf_page",
    get args() {
      const artifact = covering();
      return artifact && { artifactId: artifact.artifactId, page };
    },
    get prerequisite() {
      if (!inRange || covering()) return;
      return { name: "scan_pdf", args: { fileId, startPage: page, endPage: page } };
    },
    answer(result) {
      if (!result) return { status: "failed", error: { code: "invalid_arguments", message: inRange
        ? "第 " + page + " 页尚未扫描，请先扫描该页。"
        : "物理页码超出文档范围（1–" + source.pageCount + "）。" } };
      if (!result.ok) return { status: "failed", error: { code: result.error,
        message: "无法核实第 " + page + " 页，请检查文件并重新扫描。" } };
      const { data } = result;
      if (data.artifactId !== covering()?.artifactId || data.physicalPage !== page || typeof data.text !== "string")
        return { status: "failed", error: { code: "invalid_result", message: "查页结果与请求不符。" } };
      if (data.status !== "completed") return { status: "failed", error: { code: "pdf_parse_failed",
        message: "第 " + page + " 页解析失败，无法提供该页内容。" } };
      return { status: "completed", message: { role: "assistant", text: renderPage(data, page, input) } };
    },
  };
}
