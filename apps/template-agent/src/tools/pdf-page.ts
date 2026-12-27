import { ToolFailure, type ToolData } from "@edagent/harness";
import { candidate, type parsePage } from "./pdf-protocol.js";

export const pageModes = ["summary", "text", "tables", "all"] as const;
export type PageMode = typeof pageModes[number];
export const textLimit = 4000;
export const tableLimit = 20;

export interface PageCursor {
  fileId: string;
  artifactId: string;
  physicalPage: number;
  mode: PageMode;
  // Omitted means this read did not touch the stream. Null means it reached the end.
  nextOffset?: number | null;
  nextCandidateOffset?: number | null;
  // Terminal offsets allow revalidating the source with an empty slice on a later follow-up.
  textLength?: number;
  candidateTableCount?: number;
}

interface Range { offset: number; limit: number }

// The registry checks individual values. Reject paging a stream the mode excludes.
export function pageRequest(args: ToolData) {
  const mode = pageModes.find(m => m === (args.mode === undefined ? "all" : args.mode));
  if (!mode) return;
  const text = mode === "text" || mode === "all"
    ? { offset: Number(args.offset ?? 0), limit: Number(args.limit ?? textLimit) } : undefined;
  const tables = mode === "tables" || mode === "all"
    ? { offset: Number(args.candidateOffset ?? 0), limit: Number(args.candidateLimit ?? tableLimit) } : undefined;
  if (!text && (args.offset !== undefined || args.limit !== undefined)) return;
  if (!tables && (args.candidateOffset !== undefined || args.candidateLimit !== undefined)) return;
  return { mode, text, tables };
}

export function projectPage(page: ReturnType<typeof parsePage>, cursor: PageCursor,
  request: NonNullable<ReturnType<typeof pageRequest>>, sanitize: (text: string) => string) {
  const { mode, text, tables } = request;
  const { physicalPage, status, warnings, width, height, rotation, candidateTableCount } = page;
  const data: ToolData = { mode, artifactId: cursor.artifactId, physicalPage, status, warnings };
  if (status === "failed") return data;
  if (mode === "summary" || mode === "all") Object.assign(data, { width, height, rotation });
  if (mode === "summary") data.candidateTableCount = candidateTableCount;
  if (text) {
    if (!tables) data.warnings = warnings.filter(code => code !== "no_edges");
    const safe = sanitize(page.text);
    const chars = Array.from(safe);
    const { offset, limit } = text;
    if (offset > chars.length) throw new ToolFailure("invalid_arguments");
    const end = offset + limit;
    cursor.textLength = chars.length;
    cursor.nextOffset = end < chars.length ? end : null;
    Object.assign(data, { text: chars.slice(offset, end).join(""), hasText: page.hasText, redacted: safe !== page.text,
      offset, textLength: chars.length, truncated: end < chars.length, nextOffset: cursor.nextOffset });
  }
  if (tables) {
    if (!text) data.warnings = warnings.filter(code => code !== "no_text");
    const { offset, limit } = tables;
    if (offset > candidateTableCount) throw new ToolFailure("invalid_arguments");
    const end = offset + limit;
    cursor.candidateTableCount = candidateTableCount;
    cursor.nextCandidateOffset = end < candidateTableCount ? end : null;
    Object.assign(data, { edgeCount: page.edgeCount, candidateTableCount, candidateOffset: offset,
      candidateTables: page.candidateTables.slice(offset, end), candidatesTruncated: end < candidateTableCount,
      nextCandidateOffset: cursor.nextCandidateOffset });
  }
  return data;
}

function matchesRange({ offset, limit }: Range, total: unknown, length: number, truncated: unknown, next: unknown) {
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < offset) return false;
  const end = offset + limit;
  return length === Math.min(total - offset, limit) && truncated === (end < total) && next === (end < total ? end : null);
}

// Check the same source, field set and both windows before model delivery and final publication.
export function matchesPage(data: ToolData, args: ToolData): boolean {
  const request = pageRequest(args);
  if (!request || data.mode !== request.mode || data.artifactId !== args.artifactId ||
      data.physicalPage !== args.page || !Array.isArray(data.warnings)) return false;
  const fields = ["mode", "artifactId", "physicalPage", "status", "warnings"];
  const exact = () => Object.keys(data).length === fields.length && fields.every(key => Object.hasOwn(data, key));
  if (data.status === "failed") return exact() && data.warnings.length === 1 &&
    ["page_parse_failed", "page_limit"].includes(data.warnings[0]);
  if (data.status !== "completed") return false;
  const { mode, text, tables } = request;
  if (!data.warnings.every(code => (code === "no_edges" && mode !== "text") ||
      (code === "no_text" && mode !== "tables"))) return false;
  if (mode === "summary" || mode === "all") {
    fields.push("width", "height", "rotation");
    if (![data.width, data.height, data.rotation].every(Number.isFinite)) return false;
  }
  if (mode === "summary" || tables) {
    fields.push("candidateTableCount");
    if (!Number.isSafeInteger(data.candidateTableCount) || Number(data.candidateTableCount) < 0) return false;
  }
  if (text) {
    fields.push("text", "hasText", "redacted", "offset", "textLength", "truncated", "nextOffset");
    if (typeof data.text !== "string" || data.offset !== text.offset ||
        typeof data.hasText !== "boolean" || typeof data.redacted !== "boolean" ||
        !matchesRange(text, data.textLength, Array.from(data.text).length, data.truncated, data.nextOffset)) return false;
  }
  if (tables) {
    fields.push("edgeCount", "candidateOffset", "candidateTables", "candidatesTruncated", "nextCandidateOffset");
    if (data.candidateOffset !== tables.offset || !Array.isArray(data.candidateTables) || !Number.isSafeInteger(data.edgeCount) ||
        !matchesRange(tables, data.candidateTableCount, data.candidateTables.length,
          data.candidatesTruncated, data.nextCandidateOffset) ||
        !data.candidateTables.every((c, i) => candidate(c, Number(args.page), tables.offset + i))) return false;
  }
  return exact();
}
