import type { Candidate } from "../tools/pdf-protocol.js";
import type { Evidence, Grid } from "../tools/pdf-grid-protocol.js";

export interface SourceLine {
  physicalPage: number;
  lineIndex: number;
  text: string;
  boundingBox: number[];
}
export interface TemplateSourceFragment extends Candidate {
  fragmentId: string;
  gridArtifactId: string;
  gridManifestSha256: string;
  gridSha256: string;
  evidenceSha256: string;
  scanArtifactId: string;
  scanManifestSha256: string;
  scanPageSha256: string;
  grid: Grid;
  primitives: Evidence;
  lines: SourceLine[];
}

export type CellRole = "title" | "code" | "header" | "body" | "signature" | "date" | "note" | "placeholder";
export type CellKind = "fixed" | "input" | "structural_blank" | "unclassified_blank";
export interface SourceCellRef { fragmentId: string; cellId: string }
export interface ReconstructionPlan {
  cells?: (SourceCellRef & { role?: CellRole; kind?: CellKind; reason: string })[];
  joins?: { upper: SourceCellRef; lower: SourceCellRef; reason: string }[];
  repeatedHeaders?: {
    originalFragmentId: string; originalRow: number;
    repeatedFragmentId: string; rowCount: number; reason: string;
  }[];
  notes?: { physicalPage: number; lineIndex: number; reason: string }[];
  reviews?: (SourceCellRef & { reason: string })[];
}

export interface TemplateCell {
  row: number;
  column: number;
  rowSpan: number;
  columnSpan: number;
  text: string;
  placeholderText?: string;
  kind: CellKind;
  role: CellRole;
  editable: boolean;
  containsDate?: boolean;
  borders: Partial<Record<"left" | "top" | "right" | "bottom", "thin">>;
  style: { fontName: string; fontSize: number; bold: boolean; align: "left" | "center" | "right"; wrap: boolean;
    color?: string; padLeft?: boolean; leadingSpaces?: number; vertical?: "top" | "center"; spacedDate?: boolean };
  sources: { physicalPage: number; boundingBox: number[]; text: string;
    fragmentId?: string; cellId?: string; lineIndex?: number; glyphIndex?: number; glyph?: string;
    slotBoundingBox?: number[]; textLineIndices?: number[]; lineRange?: [number, number] }[];
}

export interface TemplateTable {
  logicalTableId: string;
  predictionId: string;
  title: string | null;
  tableNumber: string | null;
  fillingCode: string | null;
  codePlaceholder: string | null;
  physicalPages: number[];
  printedPages: { physicalPage: number; verified: string | null }[];
  fragments: (Candidate & { fragmentId: string; gridArtifactId: string; excelRows: number[];
    alignedCellColumns?: Record<string, [number, number]>; expandedCellRows?: Record<string, number[]>;
    columnEdges: number[]; sourceX: number[]; sourceY: number[]; gridManifestSha256: string;
    gridSha256: string; evidenceSha256: string;
    scanArtifactId: string; scanManifestSha256: string; scanPageSha256: string })[];
  columnWidthsPt: number[];
  rowHeightsPt: number[];
  printGroup?: [number, number];
  fitToHeight?: 1;
  cells: TemplateCell[];
  merges: number[][];
  reviews: { code: string; detail: string; sources?: TemplateCell["sources"] }[];
}

export interface TemplateDocument {
  schemaVersion: 1;
  source: { name: string; sha256: string; size: number; pageCount: number };
  admission: { resultSha256: string; referenceSha256: string; candidatesSha256: string; approvalsSha256: string;
    referenceManifestSha256?: string; reviewer: string; reviewedAt: string; basis: string; reviewedItemIds: string[] };
  table: TemplateTable;
  plan: ReconstructionPlan;
}
