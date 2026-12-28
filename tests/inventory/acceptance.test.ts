import assert from "node:assert/strict";
import test from "node:test";
import type { BusinessTable, Proposal } from "#template-config";
import { assertBusinessSuggestion, assertCorrectedReference, assertReplyPhysicalPage, examples, seededCell, submitTool,
  type InventoryTrace } from "./acceptance.js";
import { prepare } from "./fixture.js";

function proposal(cellId: string, quote: string): Proposal {
  return { scanArtifactId: "scan-id", pages: [{ physicalPage: 1 }], tables: [
    { category: "parameter_standard", shouldCreateTemplate: "no",
      fragments: [{ candidateId: "p1-t0", gridArtifactId: "grid-id", cellId, quote }] },
  ] };
}

test("the online reply can report the expected physical page with a label and punctuation", () => {
  for (const reply of ["覆盖物理页：第 1 页", "物理第1页", "覆盖物理页 **1**"])
    assert.doesNotThrow(() => assertReplyPhysicalPage(reply, 1));
  for (const reply of ["覆盖物理页：第 10 页", "覆盖印刷页：第 1 页", "共 1 页"])
    assert.throws(() => assertReplyPhysicalPage(reply, 1));
});

test("the online acceptance assertions reject blind retries, pre-error evidence and unrelated replacements", () => {
  const before = proposal(seededCell, "unverified");
  const after = proposal("c1", "Tolerance");
  const first: InventoryTrace = { type: "proposal", callId: "first", args: before };
  const failure: InventoryTrace = { type: "result", callId: "first", name: submitTool,
    result: { ok: false, error: "evidence_mismatch" } };
  const fresh: InventoryTrace = { type: "result", callId: "lookup", name: "get_pdf_grid",
    result: { ok: true, data: { gridArtifactId: "grid-id", mode: "cells", cells: [{ cellId: "c1", text: "Tolerance" }] } } };
  const second: InventoryTrace = { type: "proposal", callId: "second", args: after };
  assert.deepEqual(assertCorrectedReference([first, failure, fresh, second], "second"), { before: seededCell, after: "c1" });
  assert.throws(() => assertCorrectedReference([first, failure, fresh, { ...second, args: before }], "second"), /repeating/);
  assert.throws(() => assertCorrectedReference([first, fresh, failure, second], "second"), /after the rejection/);
  assert.throws(() => assertCorrectedReference([first, second, failure, fresh], "second"), /must follow/);
  const other = structuredClone(after);
  other.tables[0].fragments[0].candidateId = "p1-t1";
  assert.throws(() => assertCorrectedReference([first, failure, fresh, { ...second, args: other }], "second"), /retain/);
});

test("online acceptance requires both the expected category and the independent template suggestion", () => {
  const expected = { category: "parameter_standard", shouldCreateTemplate: "no" } as const;
  const table: BusinessTable = {
    ...expected, tableId: "t1", codePlaceholder: null, identityEvidenceRefs: [], classificationBasis: null, templateBasis: null, title: null, tableNumber: null, fillingCode: null, physicalPages: [1],
    printedPages: [null], fragmentIds: ["p1-t0"], isCrossPage: false, continuationType: "none",
    decisionStatus: "needs_review", evidenceRefs: [], reviewReasons: ["missing_title"],
  };
  assert.doesNotThrow(() => assertBusinessSuggestion(table, expected));
  assert.throws(() => assertBusinessSuggestion({ ...table, category: "engineering_record" }, expected), /category/);
  assert.throws(() => assertBusinessSuggestion({ ...table, shouldCreateTemplate: "yes" }, expected), /recommendation/);
});

for (const example of examples) test("online PDF fixture supports the offline expectation " + example.category, async t => {
  const f = await prepare(t, example.source());
  await f.load();
  await f.page(1);
  const gridArtifactId = await f.extract();
  const draft: Proposal = { scanArtifactId: f.artifactId, pages: [{ physicalPage: 1 }], tables: [
    { category: example.category, shouldCreateTemplate: example.shouldCreateTemplate,
      fragments: [{ candidateId: "p1-t0", gridArtifactId, cellId: seededCell, quote: "未核实" }] },
  ] };
  if (example.correction)
    assert.deepEqual(await f.execute(submitTool, draft), { ok: false, error: "evidence_mismatch" });
  const read = await f.cells(gridArtifactId, { limit: 10 });
  assert.ok(Array.isArray(read.cells));
  const cell = read.cells.find(c => c.text === example.expectedQuote);
  assert.ok(cell);
  Object.assign(draft.tables[0].fragments[0], { cellId: cell.cellId, quote: cell.text });
  const refs = ["p1-t0:" + cell.cellId];
  draft.tables[0].classificationBasis = { reason: "原格业务字段", refs };
  draft.tables[0].templateBasis = { reason: example.shouldCreateTemplate === "yes" ? "填写项目" : "查询偏差", refs };
  const { draft: artifact, reviews } = await f.saved(draft);
  assertBusinessSuggestion(artifact.tables[0], example);
  assert.deepEqual(reviews.map(r => r.reasonCode), ["missing_title"]);
});
