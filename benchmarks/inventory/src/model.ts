import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { BusinessTable, InventoryDraft, ReviewItem } from "#template-config";

export type Box = [number, number, number, number];
export type Category = BusinessTable["category"];
export type Decision = BusinessTable["shouldCreateTemplate"];
export type Source = { number: string; name: string; path: string; sha256: string; size: number; pageCount: number };
export type Range = { startPage: number; endPage: number };
export type Receipt = { artifactId: string; manifestSha256: string };

export interface ReferenceFragment {
  id: string;
  physicalPage: number;
  printedPage: string | null;
  historicalIndex: number;
  boundingBox: Box | null;
}

export interface ReferenceTable {
  id: string;
  tableNumber: string | null;
  title: string | null;
  fillingCode: string | null;
  titlePage: number;
  physicalPages: number[];
  printedPages: (string | null)[];
  category: Category;
  shouldCreateTemplate: Decision;
  continuationType: BusinessTable["continuationType"];
  fragments: ReferenceFragment[];
  history: { row: number; basis: string; raw: Record<string, string>; previousTemplateAcceptance?: string };
  confirmation: "unreviewed";
}

export interface Reference {
  schemaVersion: 1;
  version: string;
  source: Source;
  provenance: { labCommit: string; labTag: string; files: Record<string, string> };
  pages: { physicalPage: number; printedPage: string | null; history: Record<string, string> }[];
  tables: ReferenceTable[];
  discrepancies: { physicalPages: number[]; referenceIds: string[]; observation: string; humanReview: "pending" }[];
}

export interface Fragment {
  fragmentId: string;
  candidateId: string;
  physicalPage: number;
  boundingBox: Box;
  evidenceRefs: string[];
  gridArtifactIds: string[];
  validationStatuses: string[];
}

export interface Table extends Pick<BusinessTable, "tableId" | "fragmentIds" | "physicalPages" | "printedPages" |
  "identityEvidenceRefs" | "evidenceRefs" | "title" | "tableNumber" | "fillingCode" | "codePlaceholder" |
  "category" | "shouldCreateTemplate" | "decisionStatus"> {
  continuationType?: BusinessTable["continuationType"];
  contextPages: number[];
  conflicts: unknown[];
  proposals: Pick<BusinessTable, "classificationBasis" | "templateBasis" | "category" | "shouldCreateTemplate" |
    "fragmentIds" | "isCrossPage" | "continuationType">[];
}

export interface Evidence extends Omit<InventoryDraft["evidence"][number], "artifactId"> {
  citations: { artifactId: string; draftArtifactId?: string; localEvidenceId?: string }[];
}

export type GridSummary = {
  artifactId: string; manifestSha256: string; gridSha256: string; evidenceSha256: string;
  physicalPage: number; candidateId: string; validationStatus: string;
  rowCount: number; columnCount: number; cellCount: number; warnings: unknown[];
};

export type Execution = {
  status: string; model?: { provider: string; model: string; thinking?: boolean };
  usage?: Record<string, number>; usageCoverage?: Record<string, number>; modelRequests?: number; toolCalls?: number;
  durationMs?: number; scanDurationMs?: number; budget?: unknown;
  batches?: { id: string; kind: string; pages: number[]; primaryPages: number[]; acceptedAttempt?: number;
    attempts: { status: string; error?: string; toolErrors: Record<string, number>; skillVersion: string; skillSha256: string;
      modelRequests: number; toolCalls: number; durationMs: number; usage?: Record<string, number>;
      usageCoverage?: Record<string, number>; promptVersion?: string; promptMode?: string }[] }[];
};

export interface Prediction {
  resultSha256: string;
  sourceSha256: string;
  coverage: { requested: number[]; completed: number[]; scanned: number[]; failed: number[] };
  fragments: Fragment[];
  tables: Table[];
  evidence: Evidence[];
  relations: { from: string; to: string; outcome: string; proposals: {
    outcome: string; support?: { evidenceRefs: string[] }; against?: { evidenceRefs: string[] } }[] }[];
  reviews: (ReviewItem & { physicalPages?: number[]; relatedTableIds?: string[] })[];
  execution: Execution;
  grids: Map<string, GridSummary>;
  evidenceErrors: Map<string, string>;
  invalidFragments: Set<string>;
  integrityIssues: { physicalPage?: number; locator: string; reason: string }[];
}

export const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export const isSha256 = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const pagesIn = ({ startPage, endPage }: Range) =>
  Array.from({ length: endPage - startPage + 1 }, (_, i) => startPage + i);
export const unique = <T>(items: T[]) => [...new Set(items)];
export const sortedPages = (items: number[]) => unique(items).sort((a, b) => a - b);
export const pageFile = (page: number) => String(page).padStart(4, "0") + ".json";
export const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

export async function readPinned<T>(path: string, expected: string): Promise<T> {
  if (!isSha256(expected)) throw new Error("缺少有效的 SHA-256 收据 " + path);
  const bytes = await readFile(path);
  if (sha256(bytes) !== expected) throw new Error("SHA-256 不符 " + path);
  return JSON.parse(bytes.toString("utf8")) as T;
}

export function isBox(value: unknown): value is Box {
  return Array.isArray(value) && value.length === 4 && value.every(Number.isFinite) &&
    value[0] < value[2] && value[1] < value[3];
}

export function sameBox(a: number[] | undefined, b: number[] | undefined) {
  return isBox(a) && isBox(b) && a.every((n, i) => Math.abs(n - b[i]) < 0.001);
}
