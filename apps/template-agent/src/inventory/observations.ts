import { ToolFailure, type ToolData } from "@edagent/harness";
import type { GridArtifact } from "../tools/pdf-artifacts.js";
import type { Candidate } from "../tools/pdf-protocol.js";

export type Slice = { start: number; length: number };
export interface PageRead {
  scan: string;
  page: number;
  candidates: string[];
  text?: Slice;
  textLength?: number;
}
export interface GridRead {
  ref: GridArtifact;
  cells: { id: string; text: Slice }[];
}
export interface Observations {
  pages?: PageRead[];
  grids?: GridRead[];
  verifiedEmptyPages?: number[];
}

// Keep positions, never a copy of the model context. Use new arrays for session rollback.
export function observePage(previous: Observations | undefined, result: ToolData): Observations {
  if (result.mode === "summary") return previous ?? {};
  const read = { scan: String(result.artifactId), page: Number(result.physicalPage),
    candidates: (result.candidateTables as Candidate[] | undefined)?.map(c => c.candidateId) ?? [],
    textLength: typeof result.textLength === "number" && !result.redacted ? result.textLength : undefined,
    text: typeof result.text === "string" && !result.redacted ?
      { start: Number(result.offset), length: Array.from(result.text).length } : undefined };
  return { ...previous, pages: [read, ...previous?.pages ?? []].slice(0, 64) };
}

export function observeGrid(previous: Observations | undefined, ref: GridArtifact, data?: ToolData): Observations {
  const cells = data?.mode === "cells" ? (data.cells as ToolData[]).flatMap(c =>
    c.redacted || typeof c.text !== "string" || !c.text.trim() ? [] :
      [{ id: String(c.cellId), text: { start: Number(c.textOffset), length: Array.from(c.text).length } }]) : [];
  return { ...previous, grids: [{ ref, cells }, ...previous?.grids ?? []].slice(0, 64) };
}

// Offsets are Unicode code points, just like the two query tools.
export function covered(windows: Slice[], start: number, length: number): boolean {
  return windows.some(w => w.start <= start && start + length <= w.start + w.length);
}

export function locate(text: string, quote: string, windows: Slice[]): number {
  if (!windows.length) throw new ToolFailure("evidence_required");
  const chars = Array.from(text);
  for (const { start, length } of windows) {
    const part = chars.slice(start, start + length).join("");
    const index = part.indexOf(quote);
    if (index >= 0) return start + Array.from(part.slice(0, index)).length;
  }
  throw new ToolFailure("evidence_mismatch");
}
