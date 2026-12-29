import type { AgentUsage } from "@edagent/harness";
import type { ArtifactReceipt, ScanReceipt } from "../tools/pdf-artifacts.js";
import type { Candidate } from "../tools/pdf-protocol.js";

export type TaskStatus = "pending" | "running" | "partial" | "completed" | "failed" | "cancelled";
export interface Range { startPage: number; endPage: number }
export interface TaskSource { name: string; sha256: string; size: number; pageCount: number; range: Range }
export interface ModelIdentity { provider: string; model: string; thinking?: boolean }
export interface ScannedPage {
  physicalPage: number;
  status: "completed" | "failed";
  warnings: string[];
  candidateTables: Candidate[];
}
export interface BatchPlan {
  id: string;
  kind: "primary" | "boundary";
  pages: number[];
  candidates: string[];
  primaryPages: number[];
  primaryCandidates: string[];
}
export interface Budget { tokens: number; modelRequests: number; toolCalls: number; durationMs: number }
export interface BoundarySource { physicalPage: number; draft: ArtifactReceipt }
export interface Attempt extends ModelIdentity {
  runId?: string;
  skillVersion: string;
  skillSha256: string;
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  error?: string;
  usage?: AgentUsage;
  usageCoverage?: Partial<Record<keyof AgentUsage, number>>;
  modelRequests: number;
  toolCalls: number;
  durationMs: number;
  toolErrors: Record<string, number>;
  committedArtifactIds?: readonly string[];
  boundarySources?: BoundarySource[];
  toolCounts?: Record<string, number>;
  boundaryReadCalls?: Record<string, number>;
  promptVersion?: string;
  promptMode?: "compact" | "standard";
  draft?: ArtifactReceipt;
  scan?: ScanReceipt;
  scope?: number[];
}
export interface Batch extends BatchPlan {
  attempts: Attempt[];
  acceptedAttempt?: number;
}
export interface InventoryTask {
  schemaVersion: 1;
  taskId: string;
  source: TaskSource;
  model: ModelIdentity;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  scan?: ScanReceipt;
  scanHistory?: ScanReceipt[];
  scanRetryError?: string;
  scannedPages: number[];
  failedPages: number[];
  pageProgress?: { completedPages: number[]; incompletePages: number[]; exceptionalPages: number[] };
  batches: Batch[];
  maxPagesPerBatch: number;
  maxCandidatesPerBatch: number;
  budget: { task: Budget; batch: Budget };
  scanToolCalls: number;
  scanDurationMs: number;
  durationMs: number;
  error?: string;
  output?: { directory: string; manifestSha256: string };
}

export const taskBudget: Budget = { tokens: 12_000_000, modelRequests: 5000, toolCalls: 6000, durationMs: 7_200_000 };
export const batchBudget: Budget = { tokens: 300_000, modelRequests: 30, toolCalls: 28, durationMs: 300_000 };

const transitions: Record<TaskStatus, TaskStatus[]> = {
  pending: ["running", "cancelled", "failed"], running: ["partial", "completed", "cancelled", "failed"],
  partial: ["running", "failed"], completed: ["running", "failed"], failed: ["running"], cancelled: ["running", "failed"],
};

export function transition(task: InventoryTask, status: TaskStatus, error?: string) {
  if (task.status !== status && !transitions[task.status].includes(status)) throw new Error("invalid_task_transition");
  task.status = status;
  task.error = error;
  task.updatedAt = new Date().toISOString();
}

export function totals(task: InventoryTask) {
  const attempts = task.batches.flatMap(batch => batch.attempts);
  const usage: AgentUsage = Object.fromEntries(
    (["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens"] as const)
      .flatMap(key => {
        const values = attempts.flatMap(a => a.usage?.[key] ?? []);
        return values.length ? [[key, values.reduce((sum, value) => sum + value, 0)]] : [];
      }),
  );
  const usageCoverage = Object.fromEntries(Object.keys(usage).map(key => [key,
    attempts.reduce((sum, a) => sum + (a.usageCoverage?.[key as keyof AgentUsage] ?? 0), 0)]));
  const modelToolCalls = attempts.reduce((sum, a) => sum + a.toolCalls, 0);
  return { usage, usageCoverage, modelRequests: attempts.reduce((sum, a) => sum + a.modelRequests, 0),
    toolCalls: modelToolCalls + task.scanToolCalls, modelToolCalls, localPdfToolCalls: task.scanToolCalls,
    interruptedAttempts: attempts.filter(a => a.status === "interrupted").length,
    durationMs: task.durationMs, scanDurationMs: task.scanDurationMs };
}

export function planBatches(pages: readonly ScannedPage[], maxPrimaryPages = 3, maxCandidates = 8): BatchPlan[] {
  if (!Number.isInteger(maxPrimaryPages) || maxPrimaryPages < 1 || maxPrimaryPages > 6)
    throw new Error("invalid_batch_size");
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 8) throw new Error("invalid_batch_size");
  const byPage = new Map(pages.map(page => [page.physicalPage, page]));
  const primary: BatchPlan[] = [];
  const ids = (page: ScannedPage) => page.candidateTables.map(candidate => candidate.candidateId);
  function add(group: ScannedPage[], candidates: string[]) {
    const pages = group.map(p => p.physicalPage);
    primary.push({ id: "batch-" + (primary.length + 1), kind: "primary", pages, candidates,
      primaryPages: pages, primaryCandidates: candidates });
  }
  let group: ScannedPage[] = [];
  let groupIds: string[] = [];
  function flush() {
    if (group.length) add(group, groupIds);
    group = [];
    groupIds = [];
  }
  for (const page of pages) {
    if (page.status === "failed") { flush(); continue; }
    const candidates = ids(page);
    if (candidates.length >= 4 || candidates.length > maxCandidates) {
      flush();
      for (let start = 0; start < candidates.length; start += maxCandidates)
        add([page], candidates.slice(start, start + maxCandidates));
      continue;
    }
    if (group.length >= maxPrimaryPages || groupIds.length + candidates.length > Math.min(5, maxCandidates) ||
        (group.length && group.at(-1)!.physicalPage + 1 !== page.physicalPage)) flush();
    group.push(page);
    groupIds.push(...candidates);
  }
  flush();
  const result: BatchPlan[] = [];
  for (const batch of primary) {
    const first = batch.pages[0];
    const left = byPage.get(first - 1);
    const right = byPage.get(first)!;
    const earlier = result.at(-1);
    if (left?.status === "completed" && right.candidateTables.length && !earlier?.pages.includes(first)) {
      const leftIds = ids(left);
      const rightIds = ids(right);
      if (batch.pages.length < 6 && batch.candidates.length + leftIds.length <= maxCandidates &&
          rightIds.length === batch.candidates.filter(id => rightIds.includes(id)).length) {
        result.push({ ...batch, pages: [first - 1, ...batch.pages], candidates: [...leftIds, ...batch.candidates] });
        continue;
      }
      const boundary = boundaryPlan(left, right, maxCandidates);
      if (boundary) result.push(boundary);
    }
    result.push(batch);
  }
  return result;
}

export function boundaryPlan(left: ScannedPage, right: ScannedPage, limit: number): BatchPlan | undefined {
  if (left.status !== "completed" || right.status !== "completed" || !right.candidateTables.length ||
      (limit === 1 && left.candidateTables.length)) return;
  const leftCount = Math.min(left.candidateTables.length, Math.floor(limit / 2));
  const candidates = [
    ...left.candidateTables.slice(left.candidateTables.length - leftCount),
    ...right.candidateTables.slice(0, limit - leftCount),
  ].map(c => c.candidateId);
  return { id: "boundary-" + right.physicalPage, kind: "boundary", pages: [left.physicalPage, right.physicalPage],
    candidates, primaryPages: [], primaryCandidates: [] };
}
