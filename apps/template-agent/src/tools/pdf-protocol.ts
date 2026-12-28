import { ToolFailure, type ToolData } from "@edagent/harness";

export const maxPages = 5000;
export const maxPageBytes = 2 * 1024 * 1024;
export const maxStreamBytes = 128 * 1024 * 1024;

export function object(value: unknown): value is ToolData {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function exact(data: ToolData, keys: string[]) {
  return Object.keys(data).length === keys.length && keys.every(k => Object.hasOwn(data, k));
}

export function count(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

export function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function parseHeader(data: ToolData, size: number, scan: boolean) {
  const { sourceSha256, sizeBytes, parserName, parserVersion, canOpen, firstPageSize, pageCount,
    encrypted, hasPdfHeader, errorCode, streamBytes, streamSha256 } = data;
  if (errorCode === "pdf_dependency_missing") throw new ToolFailure(errorCode);
  const keys = ["sourceSha256", "sizeBytes", "parserName", "parserVersion", "canOpen", "firstPageSize",
    "pageCount", "encrypted", "hasPdfHeader", "errorCode"];
  if (scan && errorCode === null) keys.push("streamBytes", "streamSha256");
  if (!exact(data, keys) || !digest(sourceSha256) || sizeBytes !== size || parserName !== "pdfplumber" ||
      parserVersion !== "0.11.9" || typeof hasPdfHeader !== "boolean" || (size < 5 && hasPdfHeader) ||
      typeof canOpen !== "boolean" || !count(pageCount, maxPages) || canOpen !== (pageCount > 0) ||
      !(encrypted === null || typeof encrypted === "boolean") ||
      !(firstPageSize === null || (Array.isArray(firstPageSize) && firstPageSize.length === 2 &&
        firstPageSize.every(positive))) || (canOpen && (!firstPageSize || encrypted === null)))
    throw new ToolFailure("invalid_result");
  if (errorCode !== null) {
    if (scan && (errorCode === "invalid_arguments" || errorCode === "stale_reference" ||
        errorCode === "candidate_mismatch" || errorCode === "pdf_parse_failed")) throw new ToolFailure(errorCode);
    if (canOpen || (errorCode !== "pdf_invalid" && errorCode !== "pdf_empty" &&
        errorCode !== "pdf_password_required" && errorCode !== "pdf_limit")) throw new ToolFailure("invalid_result");
    if (scan) throw new ToolFailure(errorCode);
  } else if (!canOpen) throw new ToolFailure("invalid_result");
  const header = { sourceSha256, sizeBytes, parserName, parserVersion, hasPdfHeader, canOpen, pageCount,
    firstPageSize, encrypted, errorCode, hasParseError: errorCode !== null, allPagesParsed: false };
  if (!scan) return { header };
  if (!count(streamBytes, maxStreamBytes) || !digest(streamSha256)) throw new ToolFailure("invalid_result");
  return { header, stream: { bytes: streamBytes, sha256: streamSha256 } };
}

export type Header = ReturnType<typeof parseHeader>["header"];

export interface Candidate {
  candidateId: string;
  physicalPage: number;
  candidateIndex: number;
  boundingBox: number[];
  cellCount: number;
}

export function candidate(value: unknown, page: number, index: number): value is Candidate {
  if (!object(value) || !exact(value, ["candidateId", "physicalPage", "candidateIndex", "boundingBox", "cellCount"]))
    return false;
  const box = value.boundingBox;
  return value.physicalPage === page && value.candidateIndex === index && value.candidateId === "p" + page + "-t" + index &&
    count(value.cellCount) && value.cellCount > 0 && Array.isArray(box) && box.length === 4 &&
    box.every(Number.isFinite) && box[0] < box[2] && box[1] < box[3];
}

export function parsePage(data: unknown, page: number) {
  if (!object(data)) throw new ToolFailure("invalid_result");
  const keys = ["physicalPage", "width", "height", "rotation", "text", "hasText", "edgeCount",
    "candidateTableCount", "candidateTables", "warnings", "status"];
  if (Object.hasOwn(data, "textLineBoxes")) keys.push("textLineBoxes");
  if (!exact(data, keys)) throw new ToolFailure("invalid_result");
  const { physicalPage, width, height, rotation, text, hasText, edgeCount, candidateTableCount, candidateTables,
    warnings, status, textLineBoxes } = data;
  if (physicalPage !== page || !positive(width) || !positive(height) || !count(rotation, 359) || rotation % 90 ||
      typeof text !== "string" || text.length > 400000 || Array.from(text).length > 200000 ||
      typeof hasText !== "boolean" || hasText !== /[^\p{White_Space}\u001c-\u001f]/u.test(text) || !count(edgeCount, 10000) ||
      !count(candidateTableCount, 1000) || !Array.isArray(candidateTables) || candidateTables.length !== candidateTableCount ||
      !candidateTables.every((table, i) => candidate(table, page, i)) || !Array.isArray(warnings) ||
      (status !== "completed" && status !== "failed")) throw new ToolFailure("invalid_result");
  if (status === "failed") {
    if (warnings.length !== 1 || !["page_parse_failed", "page_limit"].includes(warnings[0]) ||
        text || edgeCount || candidateTableCount) throw new ToolFailure("invalid_result");
  } else {
    const expected = [...(hasText ? [] : ["no_text"]), ...(edgeCount ? [] : ["no_edges"])];
    if (JSON.stringify(warnings) !== JSON.stringify(expected)) throw new ToolFailure("invalid_result");
  }
  const boxes = textLineBoxes === undefined ? undefined : lineBoxes(textLineBoxes, text, status);
  return { physicalPage, width, height, rotation, text, hasText, edgeCount, candidateTableCount, textLineBoxes: boxes,
    candidateTables: candidateTables as Candidate[], warnings: warnings as string[], status };
}

function lineBoxes(data: unknown, text: string, status: string): number[][] {
  const lines = text.split("\n");
  if (status !== "completed" || !Array.isArray(data) || data.length > 4096) throw new ToolFailure("invalid_result");
  let previous = -1;
  for (const row of data) {
    if (!Array.isArray(row) || row.length !== 5 || !row.every(Number.isFinite) ||
        !count(row[0], lines.length - 1) || row[0] <= previous || !lines[row[0]].trim() ||
        row[1] > row[3] || row[2] > row[4]) throw new ToolFailure("invalid_result");
    previous = row[0];
  }
  return data;
}
