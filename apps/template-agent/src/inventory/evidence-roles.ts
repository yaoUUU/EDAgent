import type { Candidate } from "../tools/pdf-protocol.js";
import type { EvidenceRef } from "./model.js";
import { covered, type Slice } from "./observations.js";

export type FieldRole = "printed_page" | "title" | "number" | "code" | "placeholder";
type Line = { text: string; offset: number; box?: number[] };
export type EvidencePage = { physicalPage: number; height: number; lines: Line[]; candidates: Candidate[] };
type Position = Pick<EvidenceRef, "textOffset" | "boundingBox" | "relatedCandidateId">;

const headingPattern = /^(?:表\s*|Table\s+)([\p{L}\p{N}][\p{L}\p{N}.．–—_()（）-]*)\s+(.+)$/iu;
const codePattern = /^(?:填写编号|表单编号|编号|Code)(?:\s*[:：]\s*|\s+)\S/iu;
const pagePattern = /^(?:\d{1,6}|(?=[ivxlcdm])m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3}))$/i;

export function evidencePage(page: { physicalPage: number; height: number; text: string;
  textLineBoxes?: number[][]; candidateTables: Candidate[] }): EvidencePage {
  const boxes = new Map(page.textLineBoxes?.map(([index, ...box]) => [index, box]));
  let offset = 0;
  const lines = page.text.split("\n").map((text, i) => {
    const line = { text, offset, box: boxes.get(i) };
    offset += Array.from(text).length + 1;
    return line;
  }).filter(line => line.text.trim());
  return { physicalPage: page.physicalPage, height: page.height, candidates: page.candidateTables, lines };
}

function valueOnLine(line: Line, role: FieldRole, quote: string): number | undefined {
  const content = line.text.trim();
  const start = line.text.length - line.text.trimStart().length;
  if (role === "printed_page") return pagePattern.test(content) && content === quote ? start : undefined;
  if (role === "placeholder") return /^[□○◯◇▢＿_ ]+$/u.test(content) && content === quote ? start : undefined;
  if (role === "code") return codePattern.test(content) && content === quote ? start : undefined;
  const heading = headingPattern.exec(content);
  if (!heading) return;
  const numberStart = content.length - content.replace(/^(?:表\s*|Table\s+)/i, "").length;
  if (role === "number" && heading[1] === quote) return start + numberStart;
  if (role === "title" && heading[2] === quote) return start + content.length - heading[2].length;
}

function nearestGrid(candidates: Candidate[], box: number[], baseline: number) {
  const below = candidates.filter(({ boundingBox: b }) => b[0] < box[2] && b[2] > box[0] &&
    b[1] >= baseline - 2).sort((a, b) => a.boundingBox[1] - b.boundingBox[1]);
  const [first, second] = below;
  return first && (!second || second.boundingBox[1] - first.boundingBox[1] > 5) ? first : undefined;
}

function overlaps(box: number[], b: number[]) {
  return box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1];
}

function owner(line: Line, page: EvidencePage, nextPage: EvidencePage | undefined): string | undefined {
  const box = line.box!;
  if (page.candidates.some(c => overlaps(box, c.boundingBox))) return;
  const local = nearestGrid(page.candidates, box, box[3]);
  if (local) {
    const [left, top, right] = local.boundingBox;
    if (top - box[3] > 100 || page.lines.some(l => l.box && l.box[0] < right && l.box[2] > left &&
        l.box[1] >= box[3] && l.box[3] <= top && headingPattern.test(l.text.trim()))) return;
    return local.candidateId;
  }
  // A last heading on the preceding page can refer to a continuation at the top
  // of the next page. Same-page grids or another heading keep this uncertain.
  if (page.candidates.length || !nextPage || box[3] < page.height * 0.75) return;
  const later = page.lines.slice(page.lines.indexOf(line) + 1);
  if (later.some(l => !pagePattern.test(l.text.trim()))) return;
  const first = nearestGrid(nextPage.candidates, box, 0);
  if (first && first.boundingBox[1] <= nextPage.height * 0.25 &&
      !nextPage.lines.some(l => l.box && l.box[3] < first.boundingBox[1] && headingPattern.test(l.text.trim())))
    return first.candidateId;
}

export function fieldPosition(page: EvidencePage, quote: string, windows: Slice[], role: FieldRole,
  candidateIds: string[], nextPage?: EvidencePage): Position | undefined {
  const positions: Position[] = [];
  for (const line of page.lines) {
    if (!line.box) continue;
    const index = valueOnLine(line, role, quote);
    if (index === undefined || !covered(windows, line.offset, Array.from(line.text).length)) continue;
    let relatedCandidateId;
    if (role === "printed_page") {
      if (line !== page.lines.at(-1) || (line.box[1] + line.box[3]) / 2 < page.height * 0.85 ||
          page.candidates.some(c => overlaps(line.box!, c.boundingBox))) continue;
    } else {
      relatedCandidateId = owner(line, page, role === "code" || role === "placeholder" ? undefined : nextPage);
      if (!relatedCandidateId || !candidateIds.includes(relatedCandidateId)) continue;
    }
    positions.push({ textOffset: line.offset + Array.from(line.text.slice(0, index)).length, boundingBox: line.box,
      ...(relatedCandidateId && { relatedCandidateId }) });
  }
  return positions.length === 1 ? positions[0] : undefined;
}

// These are conservative cues for review routing only. Decision and category
// remain separate model proposals and no category is inferred from a keyword.
const categoryCues = {
  engineering_record: /工程名称|施工单位|验收项目|检查记录|抽样数量|实测(?:值|记录)|验收意见|签[名字章]|\b(?:project|contractor|measured|signature)\b/i,
  parameter_standard: /质量检验标准|允许(?:值|偏差)|检查方法|限值|\b(?:tolerance|specified limit|permissible)\b/i,
  classification: /分类|类别|索引|目录|\b(?:category|index|classification)\b/i,
  explanatory: /说明|示例|示意|图例|\b(?:example|legend|note)\b/i,
};

export function supportsCategory(category: keyof typeof categoryCues | "unknown", quotes: string[]): boolean {
  return category === "unknown" || quotes.some(quote => categoryCues[category].test(quote));
}
