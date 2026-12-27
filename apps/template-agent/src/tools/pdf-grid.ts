import { ToolFailure, type ToolData } from "@edagent/harness";
import type { readGrid } from "./pdf-artifacts.js";
import type { Cell, Evidence, Grid } from "./pdf-grid-protocol.js";
import { count, digest, object } from "./pdf-protocol.js";

const index = { type: "integer", minimum: 0, maximum: 100000 } as const;
const kinds = ["glyphs", "edges", "images"] as const;
export const gridFields = {
  mode: { type: "string", enum: ["summary", "structure", "cells", "evidence"] },
  offset: { type: "integer", minimum: 0, maximum: 220000 },
  limit: { type: "integer", minimum: 1, maximum: 100 },
  cellId: { type: "string", maxLength: 12 },
  rowStart: index, rowEnd: index, columnStart: index, columnEnd: index,
  filter: { type: "string", enum: ["merged"] },
  kind: { type: "string", enum: kinds },
  textOffset: { type: "integer", minimum: 0, maximum: 1000000 },
} as const;

const invalid = () => new ToolFailure("invalid_arguments");
const budget = 20000;

function selectCells(g: Grid, a: ToolData) {
  const r1 = Number(a.rowStart ?? 0), r2 = Number(a.rowEnd ?? g.rowCount - 1);
  const c1 = Number(a.columnStart ?? 0), c2 = Number(a.columnEnd ?? g.columnCount - 1);
  const range = [a.rowStart, a.rowEnd, a.columnStart, a.columnEnd].some(v => v !== undefined);
  if (r1 > r2 || r2 >= g.rowCount || c1 > c2 || c2 >= g.columnCount ||
      (a.cellId !== undefined && (range || a.filter !== undefined))) throw invalid();
  if (a.cellId !== undefined) {
    const match = g.cells.find(c => c.cellId === a.cellId);
    if (!match) throw invalid();
    return { cells: [match], bounds: match.boundingBox };
  }
  const cells = g.cells.filter(c => c.row <= r2 && c.row + c.rowSpan > r1 &&
    c.column <= c2 && c.column + c.columnSpan > c1 &&
    (!a.filter || c.rowSpan > 1 || c.columnSpan > 1));
  return { cells, bounds: range ? [g.X[c1], g.Y[r1], g.X[c2 + 1], g.Y[r2 + 1]] : undefined };
}

function projectCell(cell: Cell, args: ToolData, sanitize: (text: string) => string) {
  const { text, isEmpty, ...position } = cell;
  if (args.mode === "structure") return position;
  const safe = sanitize(text);
  const start = Number(args.textOffset ?? 0);
  const points = Array.from(safe);
  if (start > points.length) throw invalid();
  const end = start + 2000;
  return { ...position, isEmpty, text: points.slice(start, end).join(""), redacted: text !== safe,
    textOffset: start, textTruncated: end < points.length, nextTextOffset: end < points.length ? end : null };
}

function projectEvidence(e: Evidence, a: ToolData, box: number[] | undefined, sanitize: (s: string) => string) {
  // Filtering individual letters after slicing can expose a secret across page boundaries.
  const raw = e.glyphs.map(g => g.text).join("");
  const redact = sanitize(raw) !== raw;
  const items: { kind: keyof Evidence; index: number }[] = [];
  for (const kind of kinds) {
    if (a.kind && a.kind !== kind) continue;
    e[kind].forEach((item, index) => {
      const [l, t, r, b] = item.boundingBox;
      if (box) {
        const [x, y, right, bottom] = box;
        if (kind === "glyphs") {
          if (a.cellId ? item.cellId !== a.cellId :
            !((l + r) / 2 >= x && (l + r) / 2 < right && (t + b) / 2 >= y && (t + b) / 2 < bottom)) return;
        } else if (kind === "images" ? l >= right || t >= bottom || r <= x || b <= y :
          l > right || t > bottom || r < x || b < y) return;
      }
      items.push({ kind, index });
    });
  }
  return {
    total: items.length,
    at(i: number) {
      const { kind, index } = items[i];
      const item: ToolData = { ...e[kind][index], sourceIndex: index };
      if (typeof item.fontName === "string") item.fontName = sanitize(item.fontName);
      if (typeof item.colorSpace === "string") item.colorSpace = sanitize(item.colorSpace);
      if (kind === "glyphs" && redact) Object.assign(item, { text: "�", redacted: true });
      return { kind, item };
    },
  };
}

export function projectGrid(result: Awaited<ReturnType<typeof readGrid>>, args: ToolData,
  sanitize: (s: string) => string): ToolData {
  const { summary, grid, evidence } = result;
  const mode = args.mode ?? "summary";
  if (mode === "summary") {
    if (Object.keys(args).some(k => k !== "gridArtifactId" && k !== "mode")) throw invalid();
    return { ...summary, mode };
  }
  if (!grid || (args.kind && !evidence) || (args.filter && evidence) ||
      (args.textOffset !== undefined && (mode !== "cells" || !args.cellId || args.offset))) throw invalid();
  const { cells, bounds } = selectCells(grid, args);
  const objects = evidence && projectEvidence(evidence, args, bounds, sanitize);
  const total = objects?.total ?? cells.length;
  const offset = Number(args.offset ?? 0), limit = Number(args.limit ?? 20);
  if (offset > total) throw invalid();
  const data: ToolData = { gridArtifactId: summary.gridArtifactId, mode, validationStatus: summary.validationStatus,
    offset, limit, total };
  if (objects) {
    for (const kind of kinds) if (!args.kind || args.kind === kind) data[kind] = [];
  } else {
    Object.assign(data, { rowCount: grid.rowCount, columnCount: grid.columnCount, cellCount: grid.cells.length,
      mergedCellCount: summary.mergedCellCount, cells: [] });
  }
  let end = offset, remaining = budget - JSON.stringify(data).length - 128;
  for (; end < Math.min(offset + limit, total); end++) {
    const { kind, item } = objects?.at(end) ?? { kind: "cells", item: projectCell(cells[end], args, sanitize) };
    remaining -= JSON.stringify(item).length + 1;
    if (remaining < 0) break;
    (data[kind] as ToolData[]).push(item);
  }
  if (offset < total && end === offset) throw new ToolFailure("pdf_limit");
  return { ...data, returned: end - offset, truncated: end < total, nextOffset: end < total ? end : null };
}

export function matchesGrid(d: ToolData, a: ToolData) {
  if (d.gridArtifactId !== a.gridArtifactId || d.mode !== (a.mode ?? "summary") ||
      (d.validationStatus !== "valid" && d.validationStatus !== "needs_review") ||
      JSON.stringify(d).length > budget) return false;
  if (d.mode === "summary") return digest(d.sourceSha256) && count(d.cellCount) &&
    !["cells", ...kinds, "text"].some(k => Object.hasOwn(d, k));
  if (d.offset !== (a.offset ?? 0) || d.limit !== (a.limit ?? 20) || !count(d.total) || !count(d.offset) ||
      !count(d.limit) || !count(d.returned, d.limit)) return false;
  const end = d.offset + d.returned;
  if (end > d.total || d.truncated !== (end < d.total) || d.nextOffset !== (end < d.total ? end : null)) return false;
  if (d.mode === "evidence") return !Object.hasOwn(d, "cells") && kinds.every(k =>
    (!a.kind || a.kind === k) ? Array.isArray(d[k]) : !Object.hasOwn(d, k)) &&
    kinds.reduce((n, k) => n + (Array.isArray(d[k]) ? d[k].length : 0), 0) === d.returned;
  return Array.isArray(d.cells) && !kinds.some(k => Object.hasOwn(d, k)) && d.cells.length === d.returned &&
    d.cells.every(c => object(c) && (!a.cellId || c.cellId === a.cellId) &&
      (d.mode === "structure" ? !Object.hasOwn(c, "text") : typeof c.text === "string"));
}
