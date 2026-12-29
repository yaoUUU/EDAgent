import { matchInventory, normalized, numberKey } from "./match.js";
import { sortedPages, unique, type Evidence, type Prediction, type Reference, type Table } from "./model.js";

export const rate = (numerator: number, denominator: number) =>
  ({ numerator, denominator, value: denominator ? numerator / denominator : null });
export const detection = (matched: number, predicted: number, expected: number) => ({
  precision: rate(matched, predicted), recall: rate(matched, expected), f1: rate(2 * matched, predicted + expected),
  truePositive: matched, falsePositive: predicted - matched, falseNegative: expected - matched,
});

const codeKey = (code: string | null) => normalized(code).replace(/^(?:填写编号|表单编号|编号|Code):?/iu, "");
const symbols = /[□○◯◇▢_]/gu;
function sameCode(expected: string | null, found: Table) {
  const reference = codeKey(expected);
  const actual = codeKey(found.fillingCode);
  if (reference === actual && !found.codePlaceholder) return true;
  return reference.replace(symbols, "") === actual.replace(symbols, "") &&
    (reference.match(symbols) ?? []).join("") ===
      (actual.match(symbols) ?? []).join("") + (normalized(found.codePlaceholder).match(symbols) ?? []).join("");
}

function categoryForIssue(code: string) {
  if (/grid|cell/.test(code)) return "grid_structure";
  if (/link|merge|boundary|continuation/.test(code)) return "cross_page_grouping";
  if (/identity|title|number|code|placeholder|printed_page/.test(code)) return "identity_association";
  if (/classification|category/.test(code)) return "classification";
  if (/template/.test(code)) return "template_recommendation";
  return "insufficient_evidence";
}

export interface Approval {
  referenceId: string;
  tableId: string;
  resultSha256: string;
  referenceSha256: string;
  reviewer: string;
  reviewedAt: string;
  basis: string;
  reviewedItemIds: string[];
}

export function evaluate(reference: Reference, referenceSha256: string, prediction: Prediction, physicalPages: number[],
  approvals: Approval[] = []) {
  if (prediction.sourceSha256 !== reference.source.sha256) throw new Error("预测与参考原稿摘要不同");
  const scope = new Set(physicalPages);
  const matches = matchInventory(reference.tables, prediction, scope);
  const { observed, expected, logical, fragmentById, observedOwner, foundReferenceIds,
    predictionsToReferences, referencesToPredictions, unresolvedFragments } = matches;
  const evidence = new Map(prediction.evidence.map(e => [e.evidenceId, e]));
  const valid = (id: string) => evidence.has(id) && !prediction.evidenceErrors.has(id);
  const printed = new Map<number, Evidence[]>();
  for (const ref of evidence.values()) if (ref.evidenceType === "printed_page" && valid(ref.evidenceId)) {
    const labels = printed.get(ref.physicalPage) ?? [];
    labels.push(ref);
    printed.set(ref.physicalPage, labels);
  }
  function printedLabel(page: number) {
    const labels = unique((printed.get(page) ?? []).flatMap(e => e.quote ?? []));
    return labels.length === 1 ? labels[0] : null;
  }
  const referenceIds = new Set(expected.map(row => row.id));
  const issues = reference.discrepancies.filter(issue => issue.physicalPages.some(p => scope.has(p)));
  const errors: { kind: string; detail: string; physicalPages: number[]; referenceId?: string; tableId?: string }[] = [];
  const error = (kind: string, detail: string, pages: number[], referenceId?: string, tableId?: string) =>
    errors.push({ kind, detail, physicalPages: sortedPages(pages), referenceId, tableId });
  const scanned = new Set(prediction.coverage.scanned);
  const completed = new Set(prediction.coverage.completed);
  const incompletePages = physicalPages.filter(p => !completed.has(p));
  const matchesByTable = new Map(logical.flatMap(row => row.exact ? [[row.exact.tableId, row.reference.id] as const] : []));
  const missingEvidence = new Set<string>();
  const checkedEvidence = new Set<string>(evidence.keys());
  const track = (ids: string[]) => {
    for (const id of ids) {
      checkedEvidence.add(id);
      if (!valid(id)) missingEvidence.add(id);
    }
  };
  track([...prediction.evidenceErrors.keys()]);
  for (const fragment of matches.fragments) track(fragment.evidenceRefs);
  for (const review of prediction.reviews) track(review.evidenceRefs);
  for (const relation of prediction.relations) for (const proposal of relation.proposals)
    track([...(proposal.support?.evidenceRefs ?? []), ...(proposal.against?.evidenceRefs ?? [])]);

  const tableEvidence = new Map(observed.map(table => {
    const fragments = table.fragmentIds.flatMap(id => fragmentById.get(id) ?? []);
    const ids = new Set(fragments.map(f => f.candidateId));
    const localCells = (ref: Evidence, candidates = ids) => ref.evidenceType === "cell" &&
      !!ref.candidateId && candidates.has(ref.candidateId);
    const get = (refs: string[]) => refs.filter(valid).map(id => evidence.get(id)!);
    const classBases = table.proposals.filter(p => p.category === table.category).flatMap(p => p.classificationBasis ?? []);
    const templateBases = table.proposals.filter(p => p.shouldCreateTemplate === table.shouldCreateTemplate)
      .flatMap(p => p.templateBasis ?? []);
    const supports = (list: typeof classBases) => list.some(basis => !!basis.reason.trim() &&
      basis.evidenceRefs.length > 0 && basis.evidenceRefs.every(id => valid(id) && localCells(evidence.get(id)!)));
    const cited = unique([...table.evidenceRefs, ...table.identityEvidenceRefs, ...table.proposals.flatMap(p =>
      [...p.classificationBasis?.evidenceRefs ?? [], ...p.templateBasis?.evidenceRefs ?? []])]);
    track(cited);
    const identity = get(table.identityEvidenceRefs);
    const identityField = (type: Evidence["evidenceType"], value: string | null) => !value || identity.some(e =>
      e.evidenceType === type && normalized(e.quote) === normalized(value) && !!e.relatedCandidateId &&
      ids.has(e.relatedCandidateId));
    const identityValid = identityField("number", table.tableNumber) && identityField("title", table.title) &&
      identityField("code", table.fillingCode) && identityField("placeholder", table.codePlaceholder);
    const pieces = fragments.map(f => {
      const recorded = f.gridArtifactIds.flatMap(id => prediction.grids.get(id) ?? []);
      const grids = recorded.filter(grid => grid.physicalPage === f.physicalPage && grid.candidateId === f.candidateId);
      const backed = grids.length === f.gridArtifactIds.length && grids.length > 0 &&
        get(f.evidenceRefs).some(e => localCells(e, new Set([f.candidateId])) &&
          e.citations.some(citation => grids.some(grid => grid.artifactId === citation.artifactId)));
      return { ...f, grids, backed };
    });
    const failures = [
      ...(!identityValid ? ["identity_evidence_missing"] : []),
      ...(!supports(classBases) ? ["classification_basis_missing"] : []),
      ...(!supports(templateBases) ? ["template_basis_missing"] : []),
      ...(!pieces.length || pieces.length !== table.fragmentIds.length || pieces.some(p => !p.backed) ? ["grid_evidence_missing"] : []),
      ...(cited.some(id => !valid(id)) ? ["invalid_reference"] : []),
    ];
    if (failures.length) error("insufficient_evidence", failures.join(", "), table.physicalPages, matchesByTable.get(table.tableId), table.tableId);
    return [table.tableId, { pieces, failures, templateBases, refs: get(unique([...cited,
      ...fragments.flatMap(f => f.evidenceRefs)])) }] as const;
  }));
  const matchedRefs = logical.filter(row => !!row.exact);
  const matched = new Set(matchedRefs.map(row => row.exact!.tableId));
  const unmatched = observed.filter(t => !matched.has(t.tableId));
  const referenceFragmentIds = new Map(matches.expectedFragments.map(f => [f.id, f]));
  const pairs = new Map(prediction.relations.map(relation => [[relation.from, relation.to].sort().join("/"), relation]));
  const linkEvidence = (a: string, b: string) => {
    const relation = pairs.get([a, b].sort().join("/"));
    return relation?.outcome === "merge" && relation.proposals.some(p => p.outcome === "merge" &&
      [a, b].every(id => p.support?.evidenceRefs.some(ref => valid(ref) &&
        evidence.get(ref)?.evidenceType === "cell" && evidence.get(ref)?.candidateId === fragmentById.get(id)?.candidateId)));
  };
  const matrix: Record<string, Record<string, number>> = {};
  function classify(expected: string, found: string) {
    const row = matrix[expected] ??= {};
    row[found] = (row[found] ?? 0) + 1;
  }
  let correctClass = 0;
  let correctDecision = 0;
  let correctLinks = 0;
  let evidencedLinks = 0;
  let totalLinks = 0;
  let correctContinuations = 0;
  let totalContinuations = 0;
  let splits = 0;
  const fields = { tableNumber: [0, 0], title: [0, 0], fillingCode: [0, 0], titlePage: [0, 0], printedPage: [0, 0] };
  const crossLinksByReference = new Map<string, boolean>();
  const comparisons = logical.map(row => {
    const { reference: ref, exact, hits, overlaps, ambiguous, truncated } = row;
    for (const f of ref.fragments.filter(f => referenceFragmentIds.has(f.id))) {
      if (referencesToPredictions.has(f.id)) continue;
      if (unresolvedFragments.has(f.id))
        error("reference_ambiguity", "候选位置关系未决 " + f.id, [f.physicalPage], ref.id);
      else
        error(scanned.has(f.physicalPage) ? "pdf_scan_miss" : "incomplete_task",
          "未检出参考片段 " + f.id, [f.physicalPage], ref.id);
    }
    const status = exact ? "matched" : ambiguous ? "ambiguous" : truncated ? "outside_scope" : overlaps.length > 1
      ? "split" : overlaps.some(t => (foundReferenceIds.get(t.tableId)?.length ?? 0) > 1)
        ? "merged" : overlaps.length ? "partial" : "missing";
    if (overlaps.length > 1) {
      splits++;
      error("cross_page_grouping", "一个参考逻辑表被拆入多个预测表", ref.physicalPages, ref.id);
    } else if (!exact) {
      error(ambiguous ? "reference_ambiguity" : "logical_table_missing", status, ref.physicalPages, ref.id);
    }
    classify(ref.category, exact?.category ?? (ambiguous ? "unresolved" : "missing"));
    if (exact?.category === ref.category) correctClass++;
    else if (exact) error("classification", ref.category + " / " + exact.category, ref.physicalPages, ref.id, exact.tableId);
    if (exact?.shouldCreateTemplate === "yes" && ref.shouldCreateTemplate === "yes") correctDecision++;
    if (exact && exact.shouldCreateTemplate !== ref.shouldCreateTemplate)
      error("template_recommendation", ref.shouldCreateTemplate + " / " + exact.shouldCreateTemplate, ref.physicalPages, ref.id, exact.tableId);

    const checked = {
      tableNumber: ref.tableNumber === null ? null : !!exact && numberKey(ref.tableNumber) === numberKey(exact.tableNumber),
      title: ref.title === null ? null : !!exact && normalized(ref.title) === normalized(exact.title),
      fillingCode: ref.fillingCode === null ? null : !!exact && sameCode(ref.fillingCode, exact),
      titlePage: ref.title === null ? null : !!exact && exact.identityEvidenceRefs.some(id =>
        valid(id) && evidence.get(id)?.evidenceType === "title" && evidence.get(id)?.physicalPage === ref.titlePage),
      printedPage: !ref.printedPages.some(Boolean) ? null : !!exact && ref.physicalPages.every((page, i) =>
        ref.printedPages[i] === null || printedLabel(page) === ref.printedPages[i]),
    };
    for (const field of Object.keys(fields) as (keyof typeof fields)[]) {
      if (checked[field] === null) continue;
      fields[field][1]++;
      if (checked[field]) fields[field][0]++;
      else if (exact) error("identity_association", field, ref.physicalPages, ref.id, exact.tableId);
    }
    if (exact && (!ref.fillingCode && (exact.fillingCode || exact.codePlaceholder) ||
        !ref.tableNumber && exact.tableNumber || !ref.title && exact.title))
      error("identity_association", "预测填入历史空字段，复核原稿", ref.physicalPages, ref.id, exact.tableId);
    const links = ref.fragments.slice(1).flatMap((fragment, index) =>
      fragment.physicalPage !== ref.fragments[index].physicalPage
        ? [[ref.fragments[index].id, fragment.id] as const] : []);
    let allEvidenced = true;
    for (const [a, b] of links) {
      totalLinks++;
      const first = referencesToPredictions.get(a);
      const second = referencesToPredictions.get(b);
      const left = first ? observedOwner.get(first) : undefined;
      const right = second ? observedOwner.get(second) : undefined;
      const correct = left?.length === 1 && right?.length === 1 && left[0] === right[0] &&
        foundReferenceIds.get(left[0].tableId)?.length === 1;
      if (correct) correctLinks++;
      const supported = correct && linkEvidence(first!, second!);
      if (supported) evidencedLinks++;
      else allEvidenced = false;
      if (!correct) error("cross_page_grouping", "未恢复跨页片段关系 " + a + " / " + b, ref.physicalPages, ref.id);
    }
    crossLinksByReference.set(ref.id, allEvidenced);
    if (links.length && ref.continuationType !== "unknown") {
      totalContinuations++;
      if (exact?.continuationType === ref.continuationType) correctContinuations++;
      else if (exact) error("cross_page_grouping", "续表类型相异", ref.physicalPages, ref.id, exact.tableId);
    }
    return { referenceId: ref.id, historicalRow: ref.history.row, confirmation: ref.confirmation, status,
      physicalPages: ref.physicalPages, tableNumber: ref.tableNumber, title: ref.title, fillingCode: ref.fillingCode,
      category: ref.category, shouldCreateTemplate: ref.shouldCreateTemplate, tableId: exact?.tableId,
      overlappingTables: overlaps.map(t => t.tableId), matchedFragments: hits,
      expectedFragments: ref.fragments.map(f => f.id), predictedNumber: exact?.tableNumber,
      predictedTitle: exact?.title, predictedFillingCode: exact?.fillingCode, predictedPlaceholder: exact?.codePlaceholder,
      predictedCategory: exact?.category, predictedDecision: exact?.shouldCreateTemplate, identityFields: checked };
  });
  for (const t of unmatched) {
    if ((foundReferenceIds.get(t.tableId)?.length ?? 0) > 1)
      error("cross_page_grouping", "一个预测逻辑表混入多个参考表", t.physicalPages, undefined, t.tableId);
    classify("no_exact_reference", t.category);
  }
  const ambiguousPredictionIds = new Set([...unresolvedFragments.values()].flat().map(e => e.foundId));
  for (const found of matches.fragments.filter(f => !predictionsToReferences.has(f.fragmentId)))
    error(ambiguousPredictionIds.has(found.fragmentId) ? "reference_ambiguity" : "extra_scan_candidate",
      found.candidateId, [found.physicalPage]);
  for (const page of incompletePages) error("incomplete_task", "物理页未完成语义编目", [page]);
  const unassigned = matches.fragments.filter(f => !observedOwner.has(f.fragmentId));
  for (const f of unassigned) error("insufficient_evidence", "候选未归属 " + f.candidateId, [f.physicalPage]);
  for (const item of prediction.integrityIssues)
    error("invalid_evidence", item.locator + " " + item.reason, item.physicalPage ? [item.physicalPage] : []);
  for (const id of missingEvidence) error("invalid_evidence", id, evidence.has(id) ? [evidence.get(id)!.physicalPage] : []);
  for (const item of issues) for (const id of item.referenceIds.filter(id => referenceIds.has(id)))
    error("reference_ambiguity", item.observation, item.physicalPages, id);
  for (const review of prediction.reviews) error(categoryForIssue(review.reasonCode),
    review.reasonCode + " " + review.description, review.physicalPages ??
      review.relatedFragmentIds.flatMap(id => fragmentById.get(id)?.physicalPage ?? []),
    undefined, review.relatedTableId ?? review.relatedTableIds?.[0]);
  for (const batch of prediction.execution.batches ?? []) for (const [index, attempt] of batch.attempts.entries()) {
    if (attempt.status === "completed" && !Object.keys(attempt.toolErrors).length) continue;
    const detail = batch.id + " #" + (index + 1) + " " + (attempt.error ?? attempt.status) + " " + JSON.stringify(attempt.toolErrors);
    error("model_tool_execution", detail, batch.pages);
    if (batch.kind === "boundary" || batch.pages.some(p => !batch.primaryPages.includes(p)))
      error("batch_boundary", "含相邻页上下文的尝试有错误，需核查因果 " + detail, batch.pages);
  }

  const candidateList = logical.filter(row => row.reference.shouldCreateTemplate === "yes")
    .map(row => buildCandidate(row.reference.id, row.exact, row.overlaps.map(t => t.tableId)));
  for (const table of observed) {
    if (table.category !== "engineering_record" && table.shouldCreateTemplate !== "yes") continue;
    if (candidateList.some(c => c.predictionIds.includes(table.tableId))) continue;
    candidateList.push(buildCandidate(matchesByTable.get(table.tableId), table, [table.tableId]));
  }
  function buildCandidate(referenceId: string | undefined, table: Table | undefined, predictionIds: string[]) {
    const row = reference.tables.find(t => t.id === referenceId);
    const details = table ? tableEvidence.get(table.tableId) : undefined;
    const comparison = comparisons.find(c => c.referenceId === referenceId);
    const partials = predictionIds.flatMap(id => tableEvidence.get(id) ?? []);
    const expectedPieces = new Set(row?.fragments.map(f => f.id));
    const partialPieces = matches.fragments.filter(f => expectedPieces.has(predictionsToReferences.get(f.fragmentId) ?? ""))
      .map(f => partials.flatMap(p => p.pieces).find(piece => piece.fragmentId === f.fragmentId) ??
        { ...f, grids: [], backed: false });
    const relatedIssues = issues.filter(issue => referenceId && issue.referenceIds.includes(referenceId));
    const reviewItems = table ? prediction.reviews.filter(review => review.relatedTableId === table.tableId ||
      review.relatedTableIds?.includes(table.tableId) || review.relatedFragmentIds.some(id => table.fragmentIds.includes(id))) : [];
    const advisory = ["placeholder", "separate_title", "agent_question", "continuation", "missing_title",
      "insufficient_classification_evidence"];
    const blockingReviews = reviewItems.filter(review => !advisory.includes(review.reasonCode));
    const pages = row?.physicalPages ?? sortedPages([...(table?.physicalPages ?? []), ...(table?.contextPages ?? [])]);
    const conflicts = [
      ...(comparison && ["ambiguous", "split", "merged"].includes(comparison.status) ? ["logical_table_conflict"] : []),
      ...(!row ? ["reference_missing_or_unresolved"] : []),
      ...(row && row.shouldCreateTemplate !== "yes" ? ["reference_template_disagreement"] : []),
      ...(relatedIssues.length ? ["reference_discrepancy"] : []),
      ...(table?.conflicts.length ? ["agent_field_conflict"] : []),
      ...(table && table.shouldCreateTemplate !== "yes" ? ["recommendation_disagreement"] : []),
      ...(table && table.category !== "engineering_record" ? ["classification_disagreement"] : []),
      ...(table && [comparison?.identityFields.title, comparison?.identityFields.tableNumber,
        comparison?.identityFields.fillingCode].includes(false) ? ["identity_disagreement"] : []),
    ];
    const gaps = [
      ...(!table ? ["verified_logical_table_missing"] : []),
      ...details?.failures ?? [],
      ...(blockingReviews.length ? ["pending_production_reviews"] : []),
      ...(pages.some(p => !completed.has(p)) ? ["page_incomplete"] : []),
      ...(referenceId && crossLinksByReference.get(referenceId) === false ? ["cross_page_evidence_missing"] : []),
      ...(details?.pieces.some(f => f.grids.some(g => g.validationStatus !== "valid")) ? ["grid_needs_review"] : []),
      ...(table && (comparison?.identityFields.titlePage === false || comparison?.identityFields.printedPage === false)
        ? ["page_label_or_title_location_evidence_missing"] : []),
    ];
    const approval = approvals.find(a => a.referenceId === referenceId && a.tableId === table?.tableId &&
      a.referenceSha256 === referenceSha256 && a.resultSha256 === prediction.resultSha256 &&
      reviewItems.every(item => a.reviewedItemIds.includes(item.reviewId)));
    const status = conflicts.length ? "conflict" : gaps.length ? "needs_evidence" : approval ? "human_confirmed" : "ready_for_human_review";
    return { logicalTableId: referenceId ?? table!.tableId, predictionIds, status, source: reference.source,
      tableNumber: table?.tableNumber ?? row?.tableNumber, title: table?.title ?? row?.title,
      fillingCode: table?.fillingCode ?? row?.fillingCode, codePlaceholder: table?.codePlaceholder,
      physicalPages: pages, printedPages: pages.map(physicalPage => ({ physicalPage,
        historical: reference.pages.find(p => p.physicalPage === physicalPage)?.printedPage ?? null,
        verified: printedLabel(physicalPage) })),
      expectedFragments: row?.fragments ?? [], fragments: details?.pieces ?? partialPieces,
      recommendation: table?.shouldCreateTemplate ?? "undecided", recommendationEvidence: details?.templateBases ?? [],
      overlappingRecommendations: details ? [] : observed.filter(t => predictionIds.includes(t.tableId)).map(t => ({
        tableId: t.tableId, recommendation: t.shouldCreateTemplate,
        basis: tableEvidence.get(t.tableId)?.templateBases ?? [],
      })),
      evidence: [...details?.refs ?? partials.flatMap(p => p.refs), ...pages.flatMap(p => printed.get(p) ?? [])],
      conflicts, gaps, structuralIssues: relatedIssues, reviewItems,
      manualApproval: status === "human_confirmed" ? approval : undefined };
  }

  const pending = new Set(observed.filter(t => t.decisionStatus === "needs_review" || t.conflicts.length).map(t => t.tableId));
  for (const review of prediction.reviews) {
    for (const id of [...review.relatedTableIds ?? [], ...review.relatedTableId ? [review.relatedTableId] : []]) pending.add(id);
    for (const id of review.relatedFragmentIds) for (const table of observedOwner.get(id) ?? []) pending.add(table.tableId);
  }
  return {
    schemaVersion: 1, referenceVersion: reference.version, referenceSha256, resultSha256: prediction.resultSha256, source: reference.source,
    physicalPages, execution: prediction.execution, reviewedReferenceRows: 0, discrepancies: issues,
    metrics: {
      candidates: detection(referencesToPredictions.size, matches.fragments.length, matches.expectedFragments.length),
      logicalTables: detection(matched.size, observed.length, expected.length),
      classification: { accuracy: rate(correctClass, expected.length + unmatched.length), confusionMatrix: matrix },
      templateRecommendation: detection(correctDecision, observed.filter(t => t.shouldCreateTemplate === "yes").length,
        expected.filter(t => t.shouldCreateTemplate === "yes").length),
      crossPage: { mergeAccuracy: rate(correctLinks, totalLinks), evidencedAccuracy: rate(evidencedLinks, totalLinks),
        continuationTypeAccuracy: rate(correctContinuations, totalContinuations), splits,
        merges: observed.filter(t => (foundReferenceIds.get(t.tableId)?.length ?? 0) > 1).length },
      identity: Object.fromEntries(Object.entries(fields).map(([field, [right, total]]) => [field, rate(right, total)])),
      evidence: { validity: rate(checkedEvidence.size - missingEvidence.size, checkedEvidence.size),
        completeTableEvidence: rate(matchedRefs.filter(row => !tableEvidence.get(row.exact!.tableId)!.failures.length).length,
          expected.length + unmatched.length) },
      coverage: { scannedPages: physicalPages.filter(p => scanned.has(p)), completedPages: physicalPages.filter(p => completed.has(p)),
        incompletePages, failedScanPages: prediction.coverage.failed.filter(p => scope.has(p)),
        unassignedCandidates: unassigned.map(f => f.candidateId) },
      unresolved: { unknown: rate(observed.filter(t => t.category === "unknown").length, observed.length),
        undecided: rate(observed.filter(t => t.shouldCreateTemplate === "undecided").length, observed.length),
        pendingReview: rate(observed.filter(t => pending.has(t.tableId)).length, observed.length),
        referenceTablesWithoutExactMatch: rate(expected.length - matched.size, expected.length),
        ambiguousReferenceCandidates: rate(unresolvedFragments.size, matches.expectedFragments.length) },
    },
    comparisons, unmatchedPredictions: unmatched.map(t => ({ ...t, overlappingReferenceIds: foundReferenceIds.get(t.tableId) })),
    ambiguousFragments: [...unresolvedFragments].map(([fragmentId, alternatives]) => ({ fragmentId, alternatives })),
    errors, templateCandidates: candidateList,
  };
}
