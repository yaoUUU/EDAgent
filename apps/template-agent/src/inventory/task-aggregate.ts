import type { ArtifactReceipt } from "../tools/pdf-artifacts.js";
import type { BusinessTable, EvidenceRef, Finding, InventoryDraft, ReviewItem } from "./model.js";
import type { Batch, InventoryTask, ScannedPage } from "./task-model.js";
import { sha256 } from "./task-store.js";

export interface CheckedDraft {
  batch: Batch;
  receipt: ArtifactReceipt;
  draft: InventoryDraft;
  reviews: ReviewItem[];
}
const unique = <T>(values: T[]) => [...new Set(values)];
const key = (value: string) => value.normalize("NFKC").replace(/\s+/gu, "").replace(/^表/u, "").toLowerCase();
const stable = (prefix: string, ...parts: unknown[]) => prefix + "-" + sha256(JSON.stringify(parts)).slice(0, 32);
const fields = ["title", "tableNumber", "fillingCode", "codePlaceholder", "category", "shouldCreateTemplate"] as const;
type DraftSource = { batchId: string; draftArtifactId: string };

export function aggregate(task: InventoryTask, pages: ScannedPage[], drafts: CheckedDraft[]) {
  const source = task.source.sha256;
  const scanArtifactId = task.scan?.artifactId;
  const evidence = new Map<string, Omit<EvidenceRef, "artifactId"> & {
    citations: { artifactId: string; draftArtifactId?: string; localEvidenceId?: string }[];
  }>();
  const fragments = new Map(pages.flatMap(p => p.candidateTables.map(candidate => [candidate.candidateId, {
    ...candidate, fragmentId: stable("fragment", source, candidate.physicalPage, candidate.candidateIndex, candidate.boundingBox),
    scanArtifactId, evidenceRefs: [] as string[], gridArtifactIds: [] as string[], validationStatuses: [] as string[],
    draftArtifactIds: [] as string[],
  }] satisfies [string, object])));
  const fragmentById = new Map([...fragments.values()].map(f => [f.fragmentId, f]));
  const pageEvidence = new Map<number, string[]>();
  const checkedPages = new Set<number>();
  const printedPages = new Map<number, Set<string>>();
  const proposals: (BusinessTable & DraftSource & { localTableId: string })[] = [];
  const proposalsByFragment = new Map<string, typeof proposals>();
  const semanticallyAssigned = new Set<string>();
  const reviews: (Omit<ReviewItem, "relatedTableId"> & {
    physicalPages: number[]; source?: DraftSource & { localReviewId: string; localTableId?: string }; relatedTableIds?: string[];
  })[] = [];
  const reviewIds = new Set<string>();
  type LinkProposal = DraftSource & { outcome: "merge" | "separate" | "unresolved"; support?: Finding; against?: Finding };
  type Relation = { from: string; to: string; outcome: LinkProposal["outcome"]; proposals: LinkProposal[] };
  const relations = new Map<string, Relation>();
  const pairKey = (from: string, to: string) => [from, to].sort().join("/");
  function cite(ref: Omit<EvidenceRef, "evidenceId">, origin?: { draftArtifactId: string; localEvidenceId: string }) {
    const { artifactId, ...content } = ref;
    // The physical locator and observed text define identity. Several original artifacts can attest to it.
    const evidenceId = stable("evidence", source, content.physicalPage, content.evidenceType, content.candidateId,
      content.relatedCandidateId, content.cellId, content.boundingBox, content.textOffset, content.quote);
    const citation = { artifactId, ...origin };
    const previous = evidence.get(evidenceId);
    if (previous) {
      if (!previous.citations.some(entry => entry.artifactId === citation.artifactId &&
          entry.draftArtifactId === citation.draftArtifactId && entry.localEvidenceId === citation.localEvidenceId))
        previous.citations.push(citation);
    } else {
      evidence.set(evidenceId, { ...content, evidenceId, citations: [citation] });
      if (content.evidenceType === "page" || content.evidenceType === "printed_page") {
        const refs = pageEvidence.get(content.physicalPage) ?? [];
        refs.push(evidenceId);
        pageEvidence.set(content.physicalPage, refs);
      }
    }
    return evidenceId;
  }
  function review(reasonCode: string, description: string, ids: string[], refs: string[], physicalPages: number[],
    origin?: (typeof reviews)[number]["source"]) {
    const reviewId = stable("review", source, reasonCode, ids, physicalPages, origin);
    if (reviewIds.has(reviewId)) return;
    reviewIds.add(reviewId);
    reviews.push({ reviewId, reasonCode, description, relatedFragmentIds: ids, evidenceRefs: unique(refs),
      physicalPages, source: origin, status: "pending" });
  }
  if (scanArtifactId) for (const page of pages) {
    cite({ sourceSha256: source, artifactId: scanArtifactId, physicalPage: page.physicalPage, evidenceType: "page" });
    for (const candidate of page.candidateTables) {
      const f = fragments.get(candidate.candidateId)!;
      f.evidenceRefs.push(cite({ sourceSha256: source, artifactId: scanArtifactId, physicalPage: f.physicalPage,
        candidateId: f.candidateId, boundingBox: f.boundingBox, evidenceType: "candidate" }));
    }
  }
  for (const { batch, draft, reviews: localReviews, receipt } of drafts) {
    const origin = { batchId: batch.id, draftArtifactId: receipt.artifactId };
    const idMap = new Map(draft.evidence.map(({ evidenceId, ...ref }) =>
      [evidenceId, cite(ref, { draftArtifactId: receipt.artifactId, localEvidenceId: evidenceId })]));
    const refs = (ids: string[]) => unique(ids.map(id => idMap.get(id)!));
    const ids = (local: string[]) => local.map(id => fragments.get(id)!.fragmentId);
    const finding = (f?: Finding | null) => f ? { reason: f.reason, evidenceRefs: refs(f.evidenceRefs) } : undefined;
    for (const page of draft.pages) {
      if (page.scanStatus !== "completed") continue;
      checkedPages.add(page.physicalPage);
      if (page.printedPage) {
        const labels = printedPages.get(page.physicalPage) ?? new Set();
        labels.add(page.printedPage);
        printedPages.set(page.physicalPage, labels);
      }
    }
    for (const f of draft.fragments) {
      const fragment = fragments.get(f.candidateId)!;
      fragment.evidenceRefs = unique([...fragment.evidenceRefs, ...refs(f.evidenceRefs)]);
      fragment.draftArtifactIds = unique([...fragment.draftArtifactIds, receipt.artifactId]);
      if (f.gridArtifactId) fragment.gridArtifactIds = unique([...fragment.gridArtifactIds, f.gridArtifactId]);
      fragment.validationStatuses = unique([...fragment.validationStatuses, f.validationStatus]);
    }
    for (const { tableId: localTableId, ...table } of draft.tables) {
      const fragmentIds = ids(table.fragmentIds);
      const proposal = { ...table, ...origin, localTableId, fragmentIds,
        tableId: stable("proposal", receipt.artifactId, localTableId), evidenceRefs: refs(table.evidenceRefs),
        identityEvidenceRefs: refs(table.identityEvidenceRefs),
        classificationBasis: finding(table.classificationBasis) ?? null, templateBasis: finding(table.templateBasis) ?? null };
      proposals.push(proposal);
      for (const id of fragmentIds) {
        const seen = proposalsByFragment.get(id) ?? [];
        seen.push(proposal);
        proposalsByFragment.set(id, seen);
        if (proposal.classificationBasis && proposal.templateBasis) semanticallyAssigned.add(id);
      }
    }
    for (const link of draft.links) {
      const [from, to] = ids([link.from, link.to]);
      const k = pairKey(from, to);
      const relation = relations.get(k) ?? { from, to, outcome: "unresolved", proposals: [] };
      relation.proposals.push({ ...origin, outcome: link.outcome, support: finding(link.support), against: finding(link.against) });
      relations.set(k, relation);
    }
    for (const r of localReviews) {
      const related = ids(r.relatedFragmentIds);
      const cited = refs(r.evidenceRefs);
      review(r.reasonCode, r.description, related, cited,
        unique([...related.map(id => fragmentById.get(id)!.physicalPage),
          ...cited.map(id => evidence.get(id)!.physicalPage)]).sort((a, b) => a - b),
        { ...origin, localReviewId: r.reviewId, localTableId: r.relatedTableId });
    }
  }
  function values(list: typeof proposals, field: typeof fields[number]) {
    const result = new Map<string, string>();
    for (const row of list) {
      const value = row[field];
      if (value && value !== "unknown" && value !== "undecided") result.set(key(value), value);
    }
    return [...result.values()];
  }
  const groups = new Map([...fragmentById.keys()].map(id => [id, [id]]));
  function mergeConflict(relation: Relation) {
    const ids = [relation.from, relation.to];
    const affected = unique(ids.flatMap(id => proposalsByFragment.get(id) ?? []));
    review("cross_batch_merge_conflict", "归并建议存在冲突或证据不足，原片段保留。", ids,
      [...affected.flatMap(p => p.evidenceRefs), ...relation.proposals.flatMap(p =>
        [...p.support?.evidenceRefs ?? [], ...p.against?.evidenceRefs ?? []])],
      ids.map(id => fragmentById.get(id)!.physicalPage));
  }
  const ordered = [...relations.values()].sort((a, b) =>
    fragmentById.get(a.from)!.physicalPage - fragmentById.get(b.from)!.physicalPage ||
    fragmentById.get(a.from)!.candidateIndex - fragmentById.get(b.from)!.candidateIndex ||
    fragmentById.get(a.to)!.candidateIndex - fragmentById.get(b.to)!.candidateIndex);
  for (const relation of ordered) {
    if (relation.proposals.every(p => p.outcome === "separate" && !p.support)) relation.outcome = "separate";
  }
  for (const relation of ordered) {
    if (relation.outcome === "separate") continue;
    if (!relation.proposals.every(p => p.outcome === "merge" && p.support && !p.against)) {
      mergeConflict(relation);
      continue;
    }
    const a = groups.get(relation.from)!;
    const b = groups.get(relation.to)!;
    const parts = unique([...a, ...b]);
    const hypotheses = unique(parts.flatMap(id => proposalsByFragment.get(id) ?? []));
    // Distinct tables with no explicit edge are never joined by repeated title or number.
    // A transitive merge must respect separation, opposing evidence and field disagreements.
    const blocked = a.some(x => b.some(y => {
      const edge = relations.get(pairKey(x, y));
      return edge?.proposals.some(p => p.outcome !== "merge" || !!p.against);
    }));
    if (blocked || fields.some(field => values(hypotheses, field).length > 1)) {
      mergeConflict(relation);
      continue;
    }
    relation.outcome = "merge";
    for (const id of parts) groups.set(id, parts);
  }

  const tables = [...new Set(groups.values())].flatMap(part => {
    const opinions = unique(part.flatMap(id => proposalsByFragment.get(id) ?? []));
    if (!opinions.length) return [];
    const fragmentIds = [...part].sort();
    const tableId = stable("table", source, fragmentIds);
    const conflicts: (typeof fields[number] | "continuationType")[] =
      fields.filter(field => values(opinions, field).length > 1);
    const pick = (field: typeof fields[number]) => conflicts.includes(field) ? null : values(opinions, field)[0] ?? null;
    const evidenceRefs = unique(opinions.flatMap(p => p.evidenceRefs));
    const physicalPages = unique(part.map(id => fragmentById.get(id)!.physicalPage)).sort((a, b) => a - b);
    const isCrossPage = physicalPages.length > 1;
    const continuationTypes = unique(opinions.filter(p => p.isCrossPage && p.fragmentIds.every(id => part.includes(id)))
      .flatMap(p => p.continuationType === "titled" || p.continuationType === "untitled" ? [p.continuationType] : []));
    const continuationType = !isCrossPage ? "none" : continuationTypes.length === 1 ? continuationTypes[0] : "unknown";
    if (isCrossPage && continuationTypes.length > 1) conflicts.push("continuationType");
    const identityEvidenceRefs = unique(opinions.flatMap(p => p.identityEvidenceRefs));
    const contextPages = unique(identityEvidenceRefs.map(id => evidence.get(id)!.physicalPage)
      .filter(page => !physicalPages.includes(page))).sort((a, b) => a - b);
    if (conflicts.length)
      review("cross_batch_field_conflict", "不同草稿对同一原稿片段提出了冲突判断：" + conflicts.join("、"), fragmentIds,
        evidenceRefs, physicalPages);
    return [{ tableId, fragmentIds, physicalPages, contextPages, isCrossPage, continuationType,
      title: pick("title"), tableNumber: pick("tableNumber"), fillingCode: pick("fillingCode"),
      codePlaceholder: pick("codePlaceholder"), category: pick("category") ?? "unknown",
      shouldCreateTemplate: pick("shouldCreateTemplate") ?? "undecided", evidenceRefs, identityEvidenceRefs, conflicts,
      proposals: opinions }];
  });
  const numbered = new Map<string, typeof tables>();
  for (const table of tables) {
    if (!table.tableNumber) continue;
    const number = key(table.tableNumber);
    numbered.set(number, [...numbered.get(number) ?? [], table]);
  }
  for (const list of numbered.values()) if (list.length > 1)
    review("task_number_conflict", "相同表号对应多个片段组，核对原字、归属与续表线索。",
      list.flatMap(t => t.fragmentIds), list.flatMap(t => t.identityEvidenceRefs), unique(list.flatMap(t => t.physicalPages)));

  const byPage = new Map(pages.map(p => [p.physicalPage, p]));
  for (const batch of task.batches) {
    const first = batch.primaryPages[0];
    if (!first) continue;
    const last = byPage.get(first - 1)?.candidateTables.at(-1);
    const next = byPage.get(first)?.candidateTables[0];
    if (!last || !next) continue;
    const ids = [fragments.get(last.candidateId)!.fragmentId, fragments.get(next.candidateId)!.fragmentId];
    if (relations.has(pairKey(ids[0], ids[1]))) continue;
    review("boundary_unresolved", "批次交界两侧存在候选，缺少针对这对片段的归属判断。",
      ids, ids.flatMap(id => fragmentById.get(id)!.evidenceRefs), [first - 1, first]);
  }
  const coveragePages = Array.from({ length: task.source.range.endPage - task.source.range.startPage + 1 }, (_, i) => {
    const physicalPage = task.source.range.startPage + i;
    const page = byPage.get(physicalPage);
    const checked = checkedPages.has(physicalPage);
    const candidates = page?.candidateTables ?? [];
    const entries = candidates.map(c => fragments.get(c.candidateId)!);
    const candidateEvidenceCount = entries.filter(f => f.gridArtifactIds.length).length;
    const semanticallyAssignedCount = entries.filter(f => semanticallyAssigned.has(f.fragmentId)).length;
    const semanticComplete = checked && page?.status === "completed" && semanticallyAssignedCount === candidates.length;
    const scanStatus = page?.status ?? "pending";
    const labels = [...printedPages.get(physicalPage) ?? []];
    const pageRefs = pageEvidence.get(physicalPage) ?? [];
    if (labels.length > 1) review("printed_page_conflict", "印刷页码有多份不一致的证据。", [], pageRefs, [physicalPage]);
    if (scanStatus === "failed" || !semanticComplete)
      review(scanStatus === "failed" ? "task_scan_failed" : "page_incomplete", "该页仍需完成编目或核查扫描错误。",
        entries.map(f => f.fragmentId), [...pageRefs, ...entries.flatMap(f => f.evidenceRefs)], [physicalPage]);
    return { physicalPage, printedPages: labels, scanStatus, checked, candidateCount: candidates.length,
      candidateEvidenceCount, semanticallyAssignedCount, semanticComplete, humanConfirmed: false,
      evidenceRefs: pageRefs, warnings: page?.warnings ?? [] };
  });
  const pageNumbers = (filter: (p: typeof coveragePages[number]) => boolean) =>
    coveragePages.filter(filter).map(p => p.physicalPage);
  const coverage = { schemaVersion: 1, taskId: task.taskId, range: task.source.range, pages: coveragePages,
    scannedPages: pageNumbers(p => p.scanStatus === "completed"),
    checkedPages: pageNumbers(p => p.checked), gridEvidencePages: pageNumbers(p => p.candidateEvidenceCount > 0),
    completedPages: pageNumbers(p => p.semanticComplete),
    incompletePages: pageNumbers(p => !p.semanticComplete),
    failedPages: pageNumbers(p => p.scanStatus === "failed"),
    warningPages: pageNumbers(p => p.warnings.length > 0),
    noCandidateCheckedPages: pageNumbers(p => p.scanStatus === "completed" && p.checked && !p.candidateCount),
    humanConfirmedPages: [] as number[] };
  const logicalTableByFragment = new Map(tables.flatMap(t => t.fragmentIds.map(id => [id, t.tableId] as const)));
  for (const item of reviews)
    item.relatedTableIds = unique(item.relatedFragmentIds.flatMap(id => logicalTableByFragment.get(id) ?? []));
  const pendingTableIds = new Set(reviews.flatMap(r => r.relatedTableIds ?? []));
  return { inventory: { schemaVersion: 1, taskId: task.taskId,
    tables: tables.map(t => ({ ...t,
      decisionStatus: pendingTableIds.has(t.tableId) ? "needs_review" as const : "agent_suggested" as const })),
    fragments: [...fragments.values()].map(f => ({ ...f, tableId: logicalTableByFragment.get(f.fragmentId) ?? null,
      assignmentStatus: logicalTableByFragment.has(f.fragmentId) ? "assigned" : "pending" })),
    evidence: [...evidence.values()], relations: ordered,
  }, reviews, coverage };
}
