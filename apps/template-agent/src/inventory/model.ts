import type { ToolDefinition } from "@edagent/harness";

const categories = ["engineering_record", "parameter_standard", "classification", "explanatory", "unknown"] as const;
const decisions = ["yes", "no", "undecided"] as const;
const continuations = ["titled", "untitled", "unknown"] as const;
type Category = typeof categories[number];
type Decision = typeof decisions[number];
type Continuation = typeof continuations[number];
export type DecisionStatus = "unchecked" | "evidence_obtained" | "pending" | "agent_suggested" | "needs_review" | "human_confirmed";

// The input deliberately has no aggregate counts, trust flags, source metadata or writable paths.
type Schema = ToolDefinition["parameters"];
const object = (properties: Schema["properties"], ...required: string[]): Schema =>
  ({ type: "object", properties, required, additionalProperties: false });
const string = (maxLength: number) => ({ type: "string", maxLength } as const);
const physicalPage = { type: "integer", minimum: 1, maximum: 5000 } as const;
const quote = string(160);
const fragment = object({ candidateId: string(36), gridArtifactId: string(36), cellId: string(12), quote,
  additionalCells: { type: "array", maxItems: 3, items: object({ cellId: string(12), quote }, "cellId", "quote") } },
  "candidateId", "gridArtifactId", "cellId", "quote");
const references = { type: "array", items: string(60), minItems: 1, maxItems: 8 } as const;
const basis = object({ reason: string(240), refs: references }, "reason", "refs");
const outcomes = ["merge", "separate", "unresolved"] as const;
const link = object({ from: string(36), to: string(36), outcome: { type: "string", enum: outcomes },
  support: basis, against: basis }, "from", "to", "outcome");
const table = object({
  fragments: { type: "array", items: fragment, minItems: 1, maxItems: 8 },
  classificationBasis: basis, templateBasis: basis, codePage: physicalPage, codePlaceholder: quote,
  title: string(160), titlePage: physicalPage, tableNumber: string(60), fillingCode: string(80),
  category: { type: "string", enum: categories }, shouldCreateTemplate: { type: "string", enum: decisions },
  continuationType: { type: "string", enum: continuations }, reviewReason: string(320),
  context: object({ physicalPage, quote }, "physicalPage", "quote"),
}, "category", "shouldCreateTemplate", "fragments");
export const draftSchema: Schema = object({
  links: { type: "array", items: link, maxItems: 12 },
  scanArtifactId: string(36),
  pages: { type: "array", items: object({ physicalPage, printedPage: string(24) }, "physicalPage"), minItems: 1, maxItems: 6 },
  tables: { type: "array", items: table, maxItems: 8 },
}, "scanArtifactId", "pages", "tables");

type Basis = { reason: string; refs: string[] };
export interface Finding { reason: string; evidenceRefs: string[] }
export type Link<T> = {
  from: string;
  to: string;
  outcome: typeof outcomes[number];
  support?: T;
  against?: T;
};
export interface Proposal {
  links?: Link<Basis>[];
  scanArtifactId: string;
  pages: { physicalPage: number; printedPage?: string }[];
  tables: {
    fragments: { candidateId: string; gridArtifactId: string; cellId: string; quote: string;
      additionalCells?: { cellId: string; quote: string }[] }[];
    classificationBasis?: Basis; templateBasis?: Basis; codePage?: number; codePlaceholder?: string;
    title?: string; titlePage?: number; tableNumber?: string; fillingCode?: string;
    category: Category; shouldCreateTemplate: Decision; continuationType?: Continuation;
    reviewReason?: string; context?: { physicalPage: number; quote: string };
  }[];
}

export interface InventorySource {
  sourceSha256: string;
  sourceFileId: string;
  scanArtifactId: string;
  physicalPageCount: number;
  parserVersion: string;
  standardNumber: string;
  standardName: string;
  version: string;
}
export interface PageRecord {
  physicalPage: number;
  printedPage: string | null;
  scanStatus: "completed" | "failed";
  candidateCount: number;
  reviewStatus: DecisionStatus;
  warnings: string[];
  evidenceRefs: string[];
}
export interface TableFragment {
  fragmentId: string;
  physicalPage: number;
  candidateId: string;
  scanArtifactId: string;
  gridArtifactId?: string;
  boundingBox: number[];
  validationStatus: "unchecked" | "valid" | "needs_review";
  assignmentStatus: "pending" | "assigned";
  evidenceRefs: string[];
}
export interface BusinessTable {
  tableId: string;
  identityEvidenceRefs: string[];
  classificationBasis: Finding | null;
  templateBasis: Finding | null;
  codePlaceholder: string | null;
  tableNumber: string | null;
  title: string | null;
  fillingCode: string | null;
  category: Category;
  physicalPages: number[];
  printedPages: (string | null)[];
  fragmentIds: string[];
  isCrossPage: boolean;
  continuationType: Continuation | "none";
  shouldCreateTemplate: Decision;
  decisionStatus: DecisionStatus;
  evidenceRefs: string[];
  reviewReasons: string[];
}
export interface EvidenceRef {
  evidenceId: string;
  sourceSha256: string;
  artifactId: string;
  physicalPage: number;
  candidateId?: string;
  relatedCandidateId?: string;
  gridArtifactId?: string;
  cellId?: string;
  evidenceType: "page" | "printed_page" | "candidate" | "cell" | "title" | "number" | "code" | "placeholder" | "context";
  boundingBox?: number[];
  quote?: string;
  textOffset?: number;
}
export interface ReviewItem {
  reviewId: string;
  relatedFragmentIds: string[];
  relatedTableId?: string;
  reasonCode: string;
  description: string;
  evidenceRefs: string[];
  status: "pending";
}
export interface InventoryDraft {
  schemaVersion: 3;
  links: Link<Finding>[];
  status: "draft" | "partial";
  requestedScope: number[];
  scope: number[];
  missingPages: number[];
  source: InventorySource;
  pages: PageRecord[];
  fragments: TableFragment[];
  tables: BusinessTable[];
  evidence: EvidenceRef[];
}
