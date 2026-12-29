import type { ToolData, ToolResult } from "@edagent/harness";
import { readGrid, readPage, type Artifact, type GridArtifact } from "../tools/pdf-artifacts.js";
import type { CheckedDraft } from "./task-aggregate.js";
import type { Observations } from "./observations.js";
import type { Batch, BoundarySource } from "./task-model.js";

export interface VerifiedDraft extends CheckedDraft {
  grids: GridArtifact[];
}
export interface BoundaryContext {
  sources: BoundarySource[];
  observations: Observations;
  pages: ToolData[];
}

export function presentCellText(name: string, result: ToolResult): ToolResult {
  if (!result.ok || name !== "get_pdf_grid" || result.data.mode !== "cells") return result;
  const cells = result.data.cells as ToolData[];
  const [{ candidateId, physicalPage } = {}] = cells;
  return { ...result, data: { ...result.data, candidateId, physicalPage, cells: cells.map(cell => {
    // The cell locator is shared by this result. Exact geometry remains available in structure mode.
    const { candidateId: _candidate, physicalPage: _page, sourceCellIndex: _sourceIndex, boundingBox: _box, ...fields } = cell;
    return fields;
  }) } };
}

export async function boundaryContext(batch: Batch, scan: Artifact, accepted: readonly VerifiedDraft[],
  parent: () => string, sanitize: (text: string) => string, signal: AbortSignal): Promise<BoundaryContext> {
  const sources: BoundarySource[] = [];
  const pages: ToolData[] = [];
  const observations: Required<Observations> = { pages: [], grids: [], verifiedEmptyPages: [] };
  for (const physicalPage of batch.pages) {
    if (batch.primaryPages.includes(physicalPage)) continue;
    const earlier = accepted.find(item => item.batch.primaryPages.includes(physicalPage) &&
      item.draft.source.scanArtifactId === scan.artifactId &&
      item.draft.pages.some(page => page.physicalPage === physicalPage && page.scanStatus === "completed"));
    if (!earlier) continue;
    const page = await readPage(parent, scan, physicalPage, signal);
    if (page.status !== "completed" || sanitize(page.text) !== page.text) continue;

    const points = Array.from(page.text);
    const textWindows: { offset: number; text: string }[] = [];
    function textWindow(offset: number, length: number) {
      const text = points.slice(offset, offset + length).join("");
      if (textWindows.some(window => window.offset <= offset &&
          window.offset + Array.from(window.text).length >= offset + Array.from(text).length)) return;
      textWindows.push({ offset, text });
    }
    if (page.candidateTableCount) textWindow(0, 160);
    textWindow(Math.max(0, points.length - 240), 240);
    for (const ref of earlier.draft.evidence) {
      if (ref.physicalPage === physicalPage && !ref.cellId && ref.quote && ref.textOffset !== undefined)
        textWindow(ref.textOffset, Array.from(ref.quote).length);
    }

    const candidates = page.candidateTables.filter(c => batch.candidates.includes(c.candidateId));
    const candidateIds = candidates.map(c => c.candidateId);
    for (const { offset, text } of textWindows) observations.pages.push({ scan: scan.artifactId, page: physicalPage,
      candidates: candidateIds, text: { start: offset, length: Array.from(text).length }, textLength: points.length });
    if (!page.candidateTableCount) observations.verifiedEmptyPages.push(physicalPage);

    const grids: ToolData[] = [];
    for (const candidate of candidates) {
      const ref = earlier.grids.find(grid => grid.candidateId === candidate.candidateId);
      if (!ref) continue;
      const { summary, grid } = await readGrid(parent, ref, "cells", signal);
      if (!grid) continue;
      const cited = earlier.draft.evidence.filter(e => e.gridArtifactId === ref.artifactId && e.cellId);
      const nonempty = grid.cells.filter(cell => !cell.isEmpty && cell.text.trim());
      const edgeCells = [...nonempty.slice(0, 2), ...nonempty.slice(-3)].map(cell => cell.cellId);
      const selected = [...new Set([...edgeCells, ...cited.flatMap(e => e.cellId ?? [])])].slice(0, 9);
      const cells = selected.flatMap(id => {
        const cell = grid.cells.find(c => c.cellId === id);
        if (!cell || sanitize(cell.text) !== cell.text) return [];
        const reviewed = cited.find(e => e.cellId === id && e.quote);
        const textOffset = reviewed?.textOffset ?? 0;
        const text = Array.from(cell.text).slice(textOffset, textOffset + 160).join("");
        return text.trim() ? [{ cellId: id, row: cell.row, column: cell.column, textOffset, text }] : [];
      });
      observations.grids.push({ ref, cells: cells.map(cell => ({ id: cell.cellId,
        text: { start: cell.textOffset, length: Array.from(cell.text).length } })) });
      grids.push({ gridArtifactId: ref.artifactId, candidateId: ref.candidateId, physicalPage,
        rowCount: grid.rowCount, columnCount: grid.columnCount, cellCount: grid.cells.length,
        validationStatus: summary.validationStatus, issues: summary.issues, cells });
    }
    const identityField = (value: string | null) => value && sanitize(value) === value ? value : null;
    const priorTables = earlier.draft.tables.flatMap(table => {
      const ids = table.fragmentIds.filter(id => candidateIds.includes(id));
      return ids.length ? [{ candidateIds: ids, title: identityField(table.title), tableNumber: identityField(table.tableNumber),
        fillingCode: identityField(table.fillingCode), codePlaceholder: identityField(table.codePlaceholder), category: table.category,
        shouldCreateTemplate: table.shouldCreateTemplate }] : [];
    });
    const checked = earlier.draft.pages.find(entry => entry.physicalPage === physicalPage)!;
    sources.push({ physicalPage, draft: earlier.receipt });
    pages.push({ physicalPage, candidateTableCount: page.candidateTableCount, candidateTables: candidates,
      checkedNoCandidate: !page.candidateTableCount, printedPage: identityField(checked.printedPage), warnings: page.warnings,
      textLength: points.length, textWindows, grids, priorTables });
  }
  return { sources, observations, pages };
}
