import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { loadReference } from "./cli.js";
import { evaluate } from "./evaluate.js";
import { json, sha256, type Box, type Fragment, type Prediction, type Reference, type ReferenceTable, type Source,
  type Table } from "./model.js";
import { readPrediction, withContinuation } from "./read-prediction.js";
import { sources } from "./plan.js";

const a: Box = [10, 10, 100, 100];
const b: Box = [10, 130, 100, 220];
const digest = "a".repeat(64);
function referenceTable(id: string, parts: [number, Box][], overrides: Partial<ReferenceTable> = {}): ReferenceTable {
  const physicalPages = parts.map(([p]) => p);
  return { id, title: id, tableNumber: "R7", fillingCode: "123", titlePage: physicalPages[0], physicalPages,
    printedPages: physicalPages.map(String), category: "engineering_record", shouldCreateTemplate: "yes",
    continuationType: parts.length > 1 ? "untitled" : "none", history: { basis: "fixture", row: 2, raw: {} },
    confirmation: "unreviewed", fragments: parts.map(([physicalPage, boundingBox], i) =>
      ({ id: id + "-" + i, printedPage: String(physicalPage), physicalPage, boundingBox, historicalIndex: i })), ...overrides };
}
function piece(fragmentId: string, physicalPage: number, boundingBox: Box): Fragment {
  return { fragmentId, physicalPage, boundingBox, candidateId: fragmentId, evidenceRefs: [],
    gridArtifactIds: [], validationStatuses: [] };
}
function table(tableId: string, title: string, pieces: Fragment[], overrides: Partial<Table> = {}): Table {
  return { tableId, title, tableNumber: "R7", fillingCode: "编号：123", codePlaceholder: null, category: "engineering_record",
    shouldCreateTemplate: "yes", decisionStatus: "agent_suggested", fragmentIds: pieces.map(f => f.fragmentId),
    physicalPages: pieces.map(f => f.physicalPage), printedPages: [], contextPages: [], conflicts: [],
    continuationType: "none", proposals: [], identityEvidenceRefs: [], evidenceRefs: [], ...overrides };
}
function reference(tables: ReferenceTable[], source: Source = { ...sources["1197"], sha256: digest }): Reference {
  return { schemaVersion: 1, version: "test", source, tables, pages: [], discrepancies: [],
    provenance: { labCommit: "fixture", labTag: "fixture", files: {} } };
}
function prediction(tables: Table[], fragments: Fragment[], completed = [1, 2, 3]): Prediction {
  return { tables, fragments, sourceSha256: digest, resultSha256: "b".repeat(64),
    coverage: { requested: [1, 2, 3], completed, scanned: [1, 2, 3], failed: [] },
    evidence: [], execution: { status: completed.length === 3 ? "completed" : "partial" }, reviews: [],
    relations: [], grids: new Map(), invalidFragments: new Set(), evidenceErrors: new Map(), integrityIssues: [] };
}

test("同页同号异表按位置匹配，题名页和组成片段分开，分类错误进入混淆矩阵", () => {
  const refs = [referenceTable("记录", [[1, a]]),
    referenceTable("限值", [[1, b]], { category: "parameter_standard", shouldCreateTemplate: "no" }),
    referenceTable("分离题名", [[3, a]], { titlePage: 2, physicalPages: [2, 3], printedPages: ["2", "3"] })];
  const f = [piece("x", 1, a), piece("y", 1, b), piece("z", 3, a)];
  const tables = [table("extra-sorted-first", "限值", [f[1]], { shouldCreateTemplate: "undecided" }),
    table("record", "记录", [f[0]]), table("context", "分离题名", [f[2]], { contextPages: [2] })];
  const { comparisons, metrics } = evaluate(reference(refs), digest, prediction(tables, f), [1, 2, 3]);
  assert.deepEqual(comparisons.map(row => row.tableId), ["record", "extra-sorted-first", "context"]);
  assert.equal(metrics.classification.confusionMatrix.parameter_standard.engineering_record, 1);
  assert.equal(metrics.classification.accuracy.denominator, 3);
  assert.equal(metrics.classification.accuracy.numerator, 2);
  assert.equal(metrics.templateRecommendation.recall.value, 1);
  assert.equal(metrics.unresolved.undecided.numerator, 1);
});

test("位置重叠导致多对一时保留未决，同号在错误页不能匹配", () => {
  const f = [piece("origin", 1, a), piece("second", 1, a), piece("wrong-page", 2, b)];
  const refs = [referenceTable("A", [[1, a]]), referenceTable("B", [[1, b]])];
  const tables = f.map((fragment, i) => table("t" + i, "A", [fragment]));
  const { metrics, comparisons, ambiguousFragments } = evaluate(reference(refs), digest, prediction(tables, f), [1, 2]);
  assert.equal(metrics.candidates.truePositive, 0);
  assert.equal(metrics.candidates.precision.denominator, 3);
  assert.deepEqual(comparisons.map(row => row.status), ["ambiguous", "missing"]);
  assert.equal(ambiguousFragments[0].alternatives.length, 2);
});

test("分开计量拆分、错误合并、未完成页、漏表和未归属候选", () => {
  const f = [piece("p1-top", 1, a), piece("p2-top", 2, a), piece("p2-bottom", 2, b), piece("p3-top", 3, a)];
  const tables = [table("left", "跨页记录", [f[0]]),
    table("wrong-join", "跨页记录", [f[1], f[2]], { category: "unknown", shouldCreateTemplate: "undecided" })];
  const refs = [referenceTable("跨页记录", [[1, a], [2, a]]), referenceTable("参数", [[2, b]]),
    referenceTable("未完成", [[3, a]]), referenceTable("漏表", [[3, b]])];
  const result = evaluate(reference(refs), digest, prediction(tables, f, [1, 2]), [1, 2, 3]);
  assert.equal(result.metrics.candidates.recall.numerator, 4);
  assert.equal(result.metrics.candidates.recall.denominator, 5);
  assert.equal(result.metrics.logicalTables.recall.numerator, 0);
  assert.equal(result.metrics.logicalTables.recall.denominator, 4);
  assert.equal(result.metrics.crossPage.splits, 1);
  assert.equal(result.metrics.crossPage.merges, 1);
  assert.equal(result.metrics.crossPage.mergeAccuracy.value, 0);
  assert.deepEqual(result.metrics.coverage.incompletePages, [3]);
  assert.deepEqual(result.metrics.coverage.unassignedCandidates, ["p3-top"]);
  assert.ok(result.errors.some(e => e.kind === "pdf_scan_miss"));
  assert.equal(result.metrics.unresolved.unknown.value, 0.5);
  const partial = result.templateCandidates.find(candidate => candidate.logicalTableId === "未完成")!;
  assert.equal(partial.status, "needs_evidence");
  assert.deepEqual(partial.fragments.map(f => f.fragmentId), ["p3-top"]);
  assert.equal(partial.fragments[0].backed, false);
});

test("旧汇总从草稿保留续题证据，冲突仍待核，单页草稿猜测不传播", () => {
  const pieces = [piece("a", 1, a), piece("b", 2, a)];
  const proposed = { classificationBasis: null, templateBasis: null, category: "engineering_record" as const,
    shouldCreateTemplate: "yes" as const, isCrossPage: true, continuationType: "titled" as const, fragmentIds: ["a", "b"] };
  const old = table("t", "A", pieces, { continuationType: undefined, proposals: [proposed] });
  assert.equal(withContinuation(old).continuationType, "titled");
  assert.equal(withContinuation({ ...old, physicalPages: [1] }).continuationType, "none");
  const conflict = withContinuation({ ...old, proposals: [...old.proposals, { ...proposed, continuationType: "untitled" }] });
  assert.equal(conflict.continuationType, "unknown");
  assert.deepEqual(conflict.conflicts, ["continuationType"]);
});

test("人工确认须绑定参考、结果、逻辑表及所有待核事项", () => {
  const refTable = referenceTable("A", [[1, a]], { tableNumber: null, title: null, fillingCode: null, printedPages: [null] });
  const fragment = { ...piece("candidate", 1, a), evidenceRefs: ["cell"], gridArtifactIds: ["grid"] };
  const basis = { reason: "项目签署栏", evidenceRefs: ["cell"] };
  const found = table("t1", "A", [fragment], { title: null, tableNumber: null, fillingCode: null,
    decisionStatus: "human_confirmed", proposals: [{
      classificationBasis: basis, templateBasis: basis, category: "engineering_record", shouldCreateTemplate: "yes",
      fragmentIds: [fragment.fragmentId], isCrossPage: false, continuationType: "none",
    }] });
  const run = prediction([found], [fragment]);
  run.evidence.push({ evidenceId: "cell", evidenceType: "cell", sourceSha256: digest, physicalPage: 1,
    candidateId: fragment.candidateId, quote: "项目签署", citations: [{ artifactId: "grid" }] });
  run.grids.set("grid", { artifactId: "grid", manifestSha256: digest, gridSha256: digest, evidenceSha256: digest,
    physicalPage: 1, candidateId: fragment.candidateId, validationStatus: "valid", rowCount: 1, columnCount: 1,
    cellCount: 1, warnings: [] });
  run.reviews.push({ reviewId: "r1", relatedTableId: found.tableId, relatedFragmentIds: [], reasonCode: "agent_question",
    description: "核对签署用途", status: "pending", evidenceRefs: ["cell"] });
  const approval = { referenceId: refTable.id, tableId: found.tableId, resultSha256: run.resultSha256,
    referenceSha256: digest, reviewer: "验收人", reviewedAt: "2026-12-29T00:00:00Z", basis: "按原稿核对签署用途",
    reviewedItemIds: ["r1"] };
  const ref = reference([refTable]);
  assert.equal(evaluate(ref, digest, run, [1]).templateCandidates[0].status, "ready_for_human_review");
  assert.equal(evaluate(ref, digest, run, [1], [{ ...approval, reviewedItemIds: [] }]).templateCandidates[0].status,
    "ready_for_human_review");
  assert.equal(evaluate(ref, digest, run, [1], [{ ...approval, resultSha256: digest }]).templateCandidates[0].status,
    "ready_for_human_review");
  assert.equal(evaluate(ref, digest, run, [1], [approval]).templateCandidates[0].status, "human_confirmed");
});

async function temp(t: TestContext) {
  await mkdir(".runtime", { recursive: true });
  const directory = await mkdtemp(resolve(".runtime/p074-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("参考文件内容被改动后拒绝读入，原清单锁定 SHA-256", async t => {
  const directory = await temp(t);
  const root = resolve("benchmarks/inventory/reference");
  const manifest = await readFile(join(root, "benchmark-manifest.json"));
  await writeFile(join(directory, "benchmark-manifest.json"), manifest);
  const path = join(directory, "1197.json");
  await writeFile(path, await readFile(join(root, "1197.json")));
  const initial = await loadReference(join(directory, "benchmark-manifest.json"), "1197");
  assert.equal(initial.reference.tables.length, 166);
  await writeFile(path, json({ ...initial.reference, version: "changed" }));
  await assert.rejects(loadReference(join(directory, "benchmark-manifest.json"), "1197"), /SHA-256 不符/u);
});

test("带正确产物摘要的虚假格内引文依然无效，且模型确认状态不授予准入", async t => {
  const directory = await temp(t);
  const pdf = Buffer.from("%PDF-1.4\nfixture");
  const pdfPath = join(directory, "input.pdf");
  await writeFile(pdfPath, pdf);
  const source = { ...sources["1197"], sha256: sha256(pdf), size: pdf.length, pageCount: 1 };
  const scan = "10000000-0000-0000-0000-000000000000";
  const grid = "20000000-0000-0000-0000-000000000000";
  const draft = "30000000-0000-0000-0000-000000000000";
  for (const dir of [join(scan, "pages"), grid, draft]) await mkdir(join(directory, dir), { recursive: true });
  async function put(file: string, value: unknown) {
    const bytes = json(value);
    await writeFile(join(directory, file), bytes);
    return sha256(bytes);
  }
  const raw = { candidateId: "p1-t0", physicalPage: 1, boundingBox: a };
  const pageHash = await put(join(scan, "pages/0001.json"), { physicalPage: 1, text: "说明",
    candidateTables: [raw], status: "completed" });
  const scanHash = await put(join(scan, "manifest.json"), { artifactId: scan, pageCount: 1,
    sourceSha256: source.sha256, sourceSizeBytes: source.size, pageSha256: { "0001.json": pageHash } });
  const gridSource = { gridArtifactId: grid, sourceSha256: source.sha256, scanArtifactId: scan,
    physicalPage: 1, candidateId: raw.candidateId };
  const gridHash = await put(join(grid, "grid.json"), { ...gridSource, boundingBox: a, rowCount: 1,
    columnCount: 1, cells: [{ ...raw, cellId: "c1", text: "原文" }], validation: { status: "valid", warnings: [] }, warnings: [] });
  const primitivesHash = await put(join(grid, "evidence.json"), { edges: [{}], glyphs: [] });
  const summaryHash = await put(join(grid, "summary.json"), { gridArtifactId: grid, cellCount: 1, validationStatus: "valid" });
  const gridManifestHash = await put(join(grid, "manifest.json"), { ...gridSource, scanManifestSha256: scanHash,
    validationStatus: "valid", fileSha256: { "grid.json": gridHash, "evidence.json": primitivesHash, "summary.json": summaryHash } });
  const fragment = { ...raw, fragmentId: raw.candidateId, gridArtifactId: grid, evidenceRefs: ["e1"], validationStatus: "valid" };
  const observed = table("t", "记录", [{ ...piece(raw.candidateId, 1, a), evidenceRefs: ["e1"] }],
    { evidenceRefs: ["e1"], decisionStatus: "human_confirmed" });
  const draftHash = await put(join(draft, "inventory.json"), { schemaVersion: 3, requestedScope: [1], scope: [1],
    status: "draft", source: { sourceSha256: source.sha256, scanArtifactId: scan, physicalPageCount: 1 },
    pages: [{ physicalPage: 1, scanStatus: "completed" }], fragments: [fragment], tables: [observed], links: [],
    evidence: [{ ...raw, artifactId: grid, gridArtifactId: grid, evidenceId: "e1", evidenceType: "cell",
      cellId: "c1", textOffset: 0, sourceSha256: source.sha256, quote: "虚构" }] });
  const reviewHash = await put(join(draft, "review-items.json"), []);
  const resultHash = await put(join(draft, "manifest.json"), { schemaVersion: 3, inventoryArtifactId: draft,
    sourceSha256: source.sha256, scanArtifactId: scan, scanManifestSha256: scanHash, gridManifestSha256: { [grid]: gridManifestHash },
    fileSha256: { "inventory.json": draftHash, "review-items.json": reviewHash } });
  const actual = await readPrediction(join(directory, draft), directory, pdfPath, source, resultHash);
  assert.equal(actual.grids.size, 1);
  assert.ok(actual.evidenceErrors.has("e1"));
  const report = evaluate(reference([referenceTable("记录", [[1, a]])], source), digest, actual, [1]);
  assert.deepEqual(report.metrics.evidence.validity, { numerator: 0, denominator: 1, value: 0 });
  assert.equal(report.templateCandidates[0].status, "needs_evidence");
  await writeFile(pdfPath, Buffer.from("changed"));
  await assert.rejects(readPrediction(join(directory, draft), directory, pdfPath, source, resultHash), /原稿 PDF/u);
});
