import { ToolFailure, type ToolData } from "@edagent/harness";
import { count, exact, object, type Candidate } from "./pdf-protocol.js";

export interface Cell {
  cellId: string;
  sourceCellIndex: number;
  physicalPage: number;
  candidateId: string;
  row: number;
  column: number;
  rowSpan: number;
  columnSpan: number;
  boundingBox: number[];
  text: string;
  isEmpty: boolean;
}

type Issue = { code: string } & ToolData;
export interface Grid {
  boundingBox: number[];
  tolerance: number;
  X: number[];
  Y: number[];
  rowCount: number;
  columnCount: number;
  cells: Cell[];
  warnings: string[];
  validation: {
    status: "valid" | "needs_review" | "failed";
    errors: Issue[];
    warnings: Issue[];
    rawCellCount: number;
    mappedCellCount: number;
  };
}

interface Positioned extends ToolData { boundingBox: number[] }
export interface Evidence {
  glyphs: (Positioned & { text: string; cellId: string | null })[];
  edges: Positioned[];
  images: Positioned[];
}

const code = (v: unknown) => typeof v === "string" && /^[a-z_]{1,64}$/.test(v);
const issue = (v: unknown) => object(v) && code(v.code) && Object.keys(v).length <= 8 &&
  Object.entries(v).every(([key, value]) => key === "code" || (/^[a-zA-Z]{1,40}$/.test(key) && count(value)));
const nullable = (v: unknown) => v === null || (typeof v === "string" && v.length <= 1024);
const size = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const color = (v: unknown) => v === null || Number.isFinite(v) ||
  (Array.isArray(v) && v.length <= 32 && v.every(Number.isFinite));

function box(v: unknown, epsilon = 0): v is number[] {
  return Array.isArray(v) && v.length === 4 && v.every(Number.isFinite) &&
    v[0] <= v[2] + epsilon && v[1] <= v[3] + epsilon;
}

function isEvidence(e: unknown, cells: Cell[]): e is Evidence {
  if (!object(e) || !exact(e, ["glyphs", "edges", "images"])) return false;
  const ids = new Set(cells.map(c => c.cellId));
  return Array.isArray(e.glyphs) && e.glyphs.length <= 200000 && e.glyphs.every(g =>
    object(g) && exact(g, ["text", "boundingBox", "fontName", "fontSize", "color", "colorSpace", "cellId"]) &&
    box(g.boundingBox) && typeof g.text === "string" && nullable(g.fontName) && nullable(g.colorSpace) &&
    (g.fontSize === null || size(g.fontSize)) && color(g.color) &&
    (g.cellId === null || (typeof g.cellId === "string" && ids.has(g.cellId)))) &&
    Array.isArray(e.edges) && e.edges.length <= 10000 && e.edges.every(l =>
      // Zero-height strokes sometimes have top > bottom by ~1e-13 pt. Preserve both original endpoints.
      object(l) && exact(l, ["boundingBox", "orientation", "length", "lineWidth", "color"]) && box(l.boundingBox, 1e-6) &&
      (l.orientation === "h" || l.orientation === "v" || l.orientation === null) && size(l.length) &&
      (l.lineWidth === null || size(l.lineWidth)) && color(l.color)) &&
    Array.isArray(e.images) && e.images.length <= 10000 && e.images.every(i =>
      object(i) && exact(i, ["boundingBox", "relation", "width", "height"]) && box(i.boundingBox) &&
      size(i.width) && size(i.height) && (i.relation === "inside" || i.relation === "contains" || i.relation === "intersects"));
}

function axis(v: unknown, n: unknown): v is number[] {
  return count(n, 100000) && n > 0 && Array.isArray(v) && v.length === n + 1 &&
    v.every((p, i) => Number.isFinite(p) && (!i || p > v[i - 1]));
}

function isCell(c: unknown, i: number, target: Candidate, x: number[], y: number[], tolerance: number): c is Cell {
  if (!object(c) || !exact(c, ["cellId", "sourceCellIndex", "physicalPage", "candidateId", "row", "column",
    "rowSpan", "columnSpan", "boundingBox", "text", "isEmpty"])) return false;
  const { row, column, rowSpan, columnSpan, boundingBox: b } = c;
  if (c.sourceCellIndex !== i || c.cellId !== "c" + (i + 1) || c.physicalPage !== target.physicalPage ||
      c.candidateId !== target.candidateId || typeof c.text !== "string" || c.isEmpty !== (c.text === "") ||
      !count(row) || !count(column) || !count(rowSpan) || !count(columnSpan) || !rowSpan || !columnSpan ||
      row + rowSpan >= y.length || column + columnSpan >= x.length || !box(b) || b[0] >= b[2] || b[1] >= b[3]) return false;
  const aligned = [x[column], y[row], x[column + columnSpan], y[row + rowSpan]];
  return b.every((v, j) => (j < 2 ? v >= target.boundingBox[j] : v <= target.boundingBox[j]) &&
    Math.abs(v - aligned[j]) <= tolerance + 1e-6);
}

function isGrid(g: unknown, target: Candidate): g is Grid {
  if (!object(g) || !exact(g, ["boundingBox", "X", "Y", "rowCount", "columnCount", "tolerance", "cells",
    "warnings", "validation"])) return false;
  const { X, Y, tolerance, validation: v, cells } = g;
  if (!box(g.boundingBox) || !g.boundingBox.every((n, i) => n === target.boundingBox[i]) ||
      !axis(X, g.columnCount) || !axis(Y, g.rowCount) || (X.length - 1) * (Y.length - 1) > 1000000 ||
      tolerance !== 0.01 || !Array.isArray(cells) || cells.length > 50000 || cells.length !== target.cellCount ||
      !cells.every((c, i) => isCell(c, i, target, X, Y, tolerance)) ||
      !Array.isArray(g.warnings) || g.warnings.length > 32 || !g.warnings.every(code) || !object(v) ||
      !exact(v, ["status", "errors", "warnings", "rawCellCount", "mappedCellCount"]) ||
      !Array.isArray(v.errors) || !v.errors.every(issue) || !Array.isArray(v.warnings) || !v.warnings.every(issue) ||
      v.rawCellCount !== target.cellCount || v.mappedCellCount !== cells.length) return false;
  const issues = new Set([...v.errors, ...v.warnings].map(i => i.code));
  if (issues.size !== g.warnings.length || !g.warnings.every(k => issues.has(k))) return false;
  if (v.status === "needs_review") return issues.size > 0;
  if (v.status !== "valid" || issues.size) return false;
  // Independently reject a false 'valid' before the file becomes a trusted artifact.
  const slots = new Uint8Array((X.length - 1) * (Y.length - 1));
  for (const c of cells as Cell[]) {
    for (let r = c.row; r < c.row + c.rowSpan; r++) {
      for (let col = c.column; col < c.column + c.columnSpan; col++) {
        const pos = r * (X.length - 1) + col;
        if (slots[pos]) return false;
        slots[pos] = 1;
      }
    }
  }
  return !slots.includes(0);
}

export function decodeGrid(bytes: Buffer, target: Candidate) {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new ToolFailure("invalid_result"); }
  if (object(value) && object(value.grid) && object(value.grid.validation) && value.grid.validation.status === "failed")
    throw new ToolFailure("pdf_parse_failed");
  if (!object(value) || !exact(value, ["grid", "evidence"]) || !isGrid(value.grid, target) ||
      !isEvidence(value.evidence, value.grid.cells)) throw new ToolFailure("invalid_result");
  return { grid: value.grid, evidence: value.evidence };
}
