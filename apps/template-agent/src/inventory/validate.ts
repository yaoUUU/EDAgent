import { ToolFailure } from "@edagent/harness";
import { readGrid, readPage, type Artifact, type GridArtifact } from "../tools/pdf-artifacts.js";
import type { Cell, Grid } from "../tools/pdf-grid-protocol.js";
import type { BusinessTable, EvidenceRef, InventoryDraft, Proposal, ReviewItem, TableFragment } from "./model.js";
import { locate, type Observations, type Slice } from "./observations.js";
import { evidencePage, fieldPosition, supportsCategory, type EvidencePage, type FieldRole } from "./evidence-roles.js";
import { resolveFindings } from "./findings.js";

const mismatch = () => new ToolFailure("evidence_mismatch");
const fieldNames = { title: "题名", number: "表号", code: "填写编号", placeholder: "编号占位符", printed_page: "印刷页码" };
type FieldIssue = { field: FieldRole; evidenceId: string; tableId?: string };
type Citation = Omit<EvidenceRef, "evidenceId" | "sourceSha256" | "artifactId">;

function touchesMissingSlot(cell: Cell, grid: Grid) {
  return grid.validation.warnings.some(({ code, row, column, columnSpan }) =>
    code === "missing_slot" && typeof row === "number" && typeof column === "number" &&
    typeof columnSpan === "number" && row >= cell.row && row < cell.row + cell.rowSpan &&
    (cell.column + cell.columnSpan === column || cell.column === column + columnSpan));
}

export async function resolveDraft(proposal: Proposal, scan: Artifact, reads: Observations,
  parent: () => string, signal: AbortSignal, expectedPages?: readonly number[], batchCandidates?: ReadonlySet<string>) {
  const { sourceSha256, artifactId: scanArtifactId } = scan;
  const scope = proposal.pages.map(p => p.physicalPage).sort((a, b) => a - b);
  if (new Set(scope).size !== scope.length || proposal.tables.flatMap(t => t.fragments).length > 8)
    throw new ToolFailure("invalid_arguments");
  const requestedScope = [...expectedPages ?? scope].sort((a, b) => a - b);
  const missingPages = requestedScope.filter(page => !scope.includes(page));
  const inventory: InventoryDraft = {
    schemaVersion: 3, links: [], status: missingPages.length ? "partial" : "draft", requestedScope, scope, missingPages,
    source: { sourceSha256, sourceFileId: scan.fileId, scanArtifactId, physicalPageCount: scan.pageCount,
      parserVersion: scan.parserVersion, standardName: "unknown", standardNumber: "unknown", version: "unknown" },
    pages: [], fragments: [], tables: [], evidence: [],
  };
  const { pages, fragments, tables, evidence } = inventory;
  const grids: GridArtifact[] = [];
  const texts = new Map<number, string>();
  const geometry = new Map<number, EvidencePage>();
  const fieldIssues: FieldIssue[] = [];
  const gridReviewCitations = new Map<string, Citation[]>();
  const pageReads = reads.pages?.filter(r => r.scan === scanArtifactId) ?? [];
  const gridReads = reads.grids?.filter(r => r.ref.scanArtifactId === scanArtifactId &&
    r.ref.sessionId === scan.sessionId && r.ref.fileId === scan.fileId) ?? [];
  function cite(fields: Citation) {
    const evidenceId = "e" + (evidence.length + 1);
    evidence.push({ ...fields, evidenceId, sourceSha256, artifactId: fields.gridArtifactId ?? scanArtifactId });
    return evidenceId;
  }
  function pageQuote(physicalPage: number, quote: string, role: FieldRole | "context", candidateIds: string[] = []) {
    const text = texts.get(physicalPage);
    if (text === undefined) throw mismatch();
    const windows = pageReads.flatMap(r => r.page === physicalPage && r.text ? [r.text] : []);
    const position = role !== "context" && fieldPosition(geometry.get(physicalPage)!, quote, windows,
      role, candidateIds, geometry.get(physicalPage + 1));
    const evidenceId = cite({ physicalPage, quote, evidenceType: position ? role : "context",
      ...(position || { textOffset: locate(text, quote, windows) }) });
    pages.find(p => p.physicalPage === physicalPage)!.evidenceRefs.push(evidenceId);
    return { evidenceId, verified: !!position };
  }

  for (const physicalPage of scope) {
    const page = await readPage(parent, scan, physicalPage, signal);
    const seen = pageReads.filter(r => r.page === physicalPage);
    if (!seen.length) throw new ToolFailure("evidence_required");
    if (batchCandidates && page.status === "completed" && !page.candidateTableCount &&
        !reads.verifiedEmptyPages?.includes(physicalPage)) {
      const windows = seen.flatMap(read => read.text ? [read.text] : []).sort((a, b) => a.start - b.start);
      let end = 0;
      for (const window of windows) if (window.start <= end) end = Math.max(end, window.start + window.length);
      if (!seen.some(read => read.textLength === end)) throw new ToolFailure("evidence_required");
    }
    const candidates = batchCandidates ? page.candidateTables.filter(c => batchCandidates.has(c.candidateId)) : page.candidateTables;
    if (fragments.length + candidates.length > 64) throw new ToolFailure("pdf_limit");
    const printedPage = proposal.pages.find(p => p.physicalPage === physicalPage)!.printedPage ?? null;
    const entry: InventoryDraft["pages"][number] = {
      physicalPage, printedPage: null, scanStatus: page.status === "failed" ? "failed" : "completed", warnings: page.warnings,
      candidateCount: page.candidateTableCount, reviewStatus: page.status === "failed" ? "unchecked" : "evidence_obtained",
      evidenceRefs: [cite({ physicalPage, evidenceType: "page" })],
    };
    pages.push(entry);
    texts.set(physicalPage, page.text);
    geometry.set(physicalPage, evidencePage(page));
    if (printedPage) {
      const { verified, evidenceId } = pageQuote(physicalPage, printedPage, "printed_page");
      if (verified) entry.printedPage = printedPage;
      else fieldIssues.push({ field: "printed_page", evidenceId });
    }
    // Account even for candidates the model omitted. No automatic assignment.
    for (const { candidateId, boundingBox } of candidates) {
      fragments.push({ fragmentId: candidateId, candidateId, physicalPage, boundingBox, scanArtifactId,
        assignmentStatus: "pending", validationStatus: "unchecked",
        evidenceRefs: [cite({ physicalPage, candidateId, boundingBox, evidenceType: "candidate" })] });
    }
  }

  async function attach(fragment: TableFragment, ref: GridArtifact, request?: Proposal["tables"][number]["fragments"][number]) {
    const { physicalPage, candidateId } = fragment;
    const gridArtifactId = ref.artifactId;
    if (ref.physicalPage !== physicalPage || ref.candidateId !== candidateId) throw mismatch();
    const { summary, grid } = await readGrid(parent, ref, request ? "cells" : "summary", signal);
    if (summary.sourceSha256 !== sourceSha256 || summary.scanArtifactId !== scanArtifactId ||
        summary.gridArtifactId !== gridArtifactId || summary.physicalPage !== physicalPage ||
        summary.candidateId !== candidateId || !["valid", "needs_review"].includes(summary.validationStatus))
      throw new ToolFailure("artifact_invalid");
    grids.push(ref);
    fragment.validationStatus = summary.validationStatus;
    fragment.gridArtifactId = gridArtifactId;
    if (!request) return;
    for (const { cellId, quote } of [request, ...request.additionalCells ?? []]) {
      const cell = grid?.cells.find(c => c.cellId === cellId);
      if (!cell || cell.physicalPage !== physicalPage || cell.candidateId !== candidateId) throw mismatch();
      const windows = gridReads.flatMap(r => r.ref === ref ? r.cells.filter(c => c.id === cellId).map(c => c.text) : []);
      const textOffset = locate(cell.text, quote, windows);
      fragment.evidenceRefs.push(cite({ physicalPage, candidateId, gridArtifactId, cellId, quote, textOffset,
        evidenceType: "cell", boundingBox: cell.boundingBox }));
    }
    // A short reference can also target a non-empty cell seen in a previous cells result.
    // Reconstruct only the observed slice, never unseen text or a redacted value.
    const aliases = [...proposal.tables.flatMap(t => [t.classificationBasis, t.templateBasis]),
      ...(proposal.links ?? []).flatMap(l => [l.support, l.against])].flatMap(b => b?.refs ?? []);
    for (const alias of new Set(aliases)) {
      if (!alias.startsWith(candidateId + ":c")) continue;
      const cellId = alias.slice(candidateId.length + 1);
      if (!/^c[1-9]\d*$/.test(cellId) || evidence.some(e => e.candidateId === candidateId && e.cellId === cellId)) continue;
      const seen = gridReads.find(r => r.ref === ref && r.cells.some(c => c.id === cellId));
      const window = seen?.cells.find(c => c.id === cellId)?.text;
      const cell = grid?.cells.find(c => c.cellId === cellId);
      if (!window || !cell || cell.physicalPage !== physicalPage || cell.candidateId !== candidateId) throw mismatch();
      const quote = Array.from(cell.text).slice(window.start, window.start + Math.min(window.length, 160)).join("");
      if (!quote.trim()) throw mismatch();
      fragment.evidenceRefs.push(cite({ physicalPage, candidateId, gridArtifactId, cellId, quote,
        textOffset: window.start, evidenceType: "cell", boundingBox: cell.boundingBox }));
    }
    fragment.assignmentStatus = "assigned";
    if (grid?.validation.status === "needs_review") {
      const checked = new Map<string, Slice>();
      for (const read of gridReads) {
        if (read.ref !== ref) continue;
        for (const { id, text } of read.cells) if (!checked.has(id)) checked.set(id, text);
      }
      const citations: Citation[] = [];
      for (const cell of grid.cells) {
        if (citations.length === 16) break;
        const window = checked.get(cell.cellId);
        if (!window || !touchesMissingSlot(cell, grid)) continue;
        const quote = Array.from(cell.text).slice(window.start, window.start + Math.min(window.length, 160)).join("");
        if (quote.trim()) citations.push({ physicalPage, candidateId, gridArtifactId, cellId: cell.cellId,
          quote, textOffset: window.start, evidenceType: "cell", boundingBox: cell.boundingBox });
      }
      if (citations.length) gridReviewCitations.set(fragment.fragmentId, citations);
    }
  }

  for (const item of proposal.tables) {
    const parts: TableFragment[] = [];
    for (const request of item.fragments) {
      const part = fragments.find(f => f.candidateId === request.candidateId);
      if (!part) throw mismatch();
      if (part.assignmentStatus === "assigned") throw new ToolFailure("duplicate_assignment");
      if (!pageReads.some(r => r.page === part.physicalPage && r.candidates.includes(part.candidateId)))
        throw new ToolFailure("evidence_required");
      const ref = gridReads.find(g => g.ref.artifactId === request.gridArtifactId)?.ref;
      if (!ref) throw new ToolFailure("stale_reference");
      await attach(part, ref, request);
      parts.push(part);
    }
    parts.sort((a, b) => a.physicalPage - b.physicalPage);
    const physicalPages = [...new Set(parts.map(p => p.physicalPage))];
    const titlePage = item.titlePage ?? physicalPages[0];
    const refs = parts.flatMap(p => p.evidenceRefs);
    const tableId = "t" + (tables.length + 1);
    const candidateIds = parts.map(p => p.candidateId);
    if (item.titlePage && !item.title && !item.tableNumber && !item.fillingCode) throw mismatch();
    const identityEvidenceRefs = parts.map(p => p.evidenceRefs[0]);
    const field = (value: string | undefined, role: FieldRole) => {
      if (!value) return null;
      const { verified, evidenceId } = pageQuote(role === "code" || role === "placeholder" ? item.codePage ?? titlePage : titlePage, value, role, candidateIds);
      refs.push(evidenceId);
      if (verified) {
        identityEvidenceRefs.push(evidenceId);
        return value;
      }
      fieldIssues.push({ field: role, evidenceId, tableId });
      return null;
    };
    const title = field(item.title, "title");
    const tableNumber = field(item.tableNumber, "number");
    const fillingCode = field(item.fillingCode, "code");
    if (item.codePage && !item.fillingCode && !item.codePlaceholder) throw mismatch();
    const codePlaceholder = field(item.codePlaceholder, "placeholder");
    if (item.context) refs.push(pageQuote(item.context.physicalPage, item.context.quote, "context").evidenceId);
    const isCrossPage = physicalPages.length > 1;
    tables.push({ tableId, identityEvidenceRefs, classificationBasis: null, templateBasis: null, codePlaceholder,
      title, tableNumber, fillingCode, category: item.category, shouldCreateTemplate: item.shouldCreateTemplate,
      physicalPages, printedPages: physicalPages.map(n => pages.find(p => p.physicalPage === n)!.printedPage),
      fragmentIds: parts.map(p => p.fragmentId), isCrossPage,
      continuationType: item.continuationType ?? (isCrossPage ? "unknown" : "none"),
      decisionStatus: "agent_suggested", evidenceRefs: refs, reviewReasons: [] });
  }
  for (const part of fragments) {
    if (part.assignmentStatus !== "pending") continue;
    const ref = gridReads.find(g => g.ref.candidateId === part.candidateId)?.ref;
    if (ref) await attach(part, ref);
  }
  resolveFindings(inventory, proposal);
  // Attach verified structural review evidence only after validating the model's own findings.
  const gridReviewRefs = new Map<string, string[]>();
  for (const [id, citations] of gridReviewCitations) {
    gridReviewRefs.set(id, citations.map(c => evidence.find(e => e.gridArtifactId === c.gridArtifactId &&
      e.cellId === c.cellId && e.quote === c.quote && e.textOffset === c.textOffset)?.evidenceId ?? cite(c)));
  }
  return { inventory, grids, reviews: review(inventory, proposal, fieldIssues, gridReviewRefs) };
}

function review(draft: InventoryDraft, proposal: Proposal, fieldIssues: FieldIssue[], gridReviewRefs: Map<string, string[]>) {
  const reviews: ReviewItem[] = [];
  const { pages, fragments, tables, evidence } = draft;
  function flag(reasonCode: string, description: string, relatedFragmentIds: string[], evidenceRefs: string[],
    table?: BusinessTable) {
    if (table) {
      table.decisionStatus = "needs_review";
      if (!table.reviewReasons.includes(reasonCode)) table.reviewReasons.push(reasonCode);
    }
    for (const ref of evidenceRefs) {
      const page = pages.find(p => p.physicalPage === evidence.find(e => e.evidenceId === ref)?.physicalPage);
      if (page) page.reviewStatus = "needs_review";
    }
    reviews.push({ reviewId: "r" + (reviews.length + 1), relatedFragmentIds, relatedTableId: table?.tableId,
      reasonCode, description, evidenceRefs, status: "pending" });
  }
  for (const p of pages) {
    if (p.scanStatus === "failed") flag("scan_failed", "页面扫描失败，需人工检查原稿。", [], p.evidenceRefs);
    else if (!p.candidateCount) flag("no_grid", "没有检出候选，需排查漏表及分离标题。", [], p.evidenceRefs);
    else if (p.warnings.length) flag("page_warning", "页面解析存在警告，请检查文字层与边线。", [], p.evidenceRefs);
  }
  for (const f of fragments) {
    const table = tables.find(t => t.fragmentIds.includes(f.fragmentId));
    if (!table) flag("unassigned", "候选尚无归属，需补充证据。", [f.fragmentId], f.evidenceRefs);
    if (f.validationStatus === "needs_review")
      flag("grid_needs_review", "网格结构异常，请核对原框、格位和字形。", [f.fragmentId],
        [...new Set([...f.evidenceRefs, ...gridReviewRefs.get(f.fragmentId) ?? []])], table);
  }
  for (const { field, evidenceId, tableId } of fieldIssues) {
    const table = tables.find(t => t.tableId === tableId);
    flag("unverified_field", "已定位引文，请核实其是否可作为" + fieldNames[field] + "及其归属。",
      table?.fragmentIds ?? [], [evidenceId], table);
  }
  const key = (n: string) => n.normalize("NFKC").replace(/\s/g, "").replace(/^表/, "").toLowerCase();
  tables.forEach((table, i) => {
    const item = proposal.tables[i];
    const issue = (code: string, description: string) =>
      flag(code, description, table.fragmentIds, table.evidenceRefs, table);
    if (item.reviewReason) issue("agent_question", item.reviewReason);
    if (table.codePlaceholder) issue("placeholder", "占位符与填写编号分开照录，请对照原稿核对图形及位置。");
    if (!table.title) issue("missing_title", "未核实标题，检查相邻页或无题续页。");
    if (item.titlePage && item.titlePage !== table.physicalPages[0])
      issue("separate_title", "题名或编号与首个表体不在同一物理页，核对归属。");
    if (table.tableNumber && tables.some(other => other !== table && other.tableNumber &&
        key(other.tableNumber) === key(table.tableNumber!))) issue("number_conflict", "同一表号指向多个逻辑表，核对原字及续表关系。");
    if (table.category === "unknown") issue("unknown_category", "类别待判断。");
    if (!table.classificationBasis || !table.templateBasis)
      issue("missing_basis", "需分别说明分类和制模依据。");
    if ((table.category === "engineering_record" && table.shouldCreateTemplate === "no") ||
        (table.category !== "engineering_record" && table.shouldCreateTemplate === "yes"))
      issue("decision_conflict", "请核对填报用途和分类，保留两项独立建议。");
    const categoryRefs = table.classificationBasis?.evidenceRefs ?? table.evidenceRefs;
    const cellQuotes = evidence.flatMap(ref => ref.evidenceType === "cell" && categoryRefs.includes(ref.evidenceId)
      && ref.quote ? [ref.quote] : []);
    if (!supportsCategory(table.category, cellQuotes))
      issue("insufficient_classification_evidence", "已读单元格引文不足以支持分类判断，请补充依据。");
    if (table.shouldCreateTemplate === "undecided") issue("template_pending", "是否制作模板待判断。");
    if (table.isCrossPage || table.continuationType !== "none") issue("continuation", "核对续题、序号和签章，确认片段归属。");
  });
  for (const link of draft.links) {
    if (link.outcome !== "unresolved" && !(link.support && link.against)) continue;
    const ids = [link.from, link.to];
    const refs = [...new Set([...fragments.filter(f => ids.includes(f.fragmentId)).flatMap(f => f.evidenceRefs),
      ...link.support?.evidenceRefs ?? [], ...link.against?.evidenceRefs ?? []])];
    const affected = tables.filter(t => t.fragmentIds.some(id => ids.includes(id)));
    for (const t of affected.length ? affected : [undefined])
      flag("merge_conflict", "归属未决或存在相反证据，核对相邻片段。", ids, refs, t);
  }
  return reviews;
}
