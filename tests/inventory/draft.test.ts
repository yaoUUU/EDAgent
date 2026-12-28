import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs/promises";
import { open, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { prepare, sample, submit, suggestion } from "./fixture.js";
import { pdf } from "../pdf/fixtures.js";

test("grid anomalies remain visible even when the model omits the candidate or ignores its validation", async t => {
  const f = await prepare(t, pdf({ text: "Quality Record",
    commands: "40 600 m 40 690 l 200 690 l 200 647 l 120 647 l 120 600 l h S\n" +
      "40 647 m 120 647 l S\n120 647 m 120 690 l S\nBT /F 10 Tf 46 663 Td (Project) Tj ET" }));
  await f.load();
  await f.page(1);
  const grid = (await f.fragment()).gridArtifactId;
  const args = suggestion(f.artifactId, grid);
  for (const tables of [[], args.tables]) {
    const { draft, reviews } = await f.saved({ ...args, tables });
    assert.equal(draft.fragments[0].validationStatus, "needs_review");
    assert.equal(draft.pages[0].reviewStatus, "needs_review");
    assert.ok(reviews.some(r => r.reasonCode === "grid_needs_review"));
    if (tables.length) assert.equal(draft.tables[0].decisionStatus, "needs_review");
    else assert.ok(reviews.some(r => r.reasonCode === "unassigned"));
  }
});

test("review retains observed quotes beside missing grid slots independently of the model's findings", async t => {
  const outlines = "40 600 m 40 690 l 200 690 l 200 647 l 120 647 l 120 600 l h S\n" +
    "40 647 m 120 647 l S\n120 647 m 120 690 l S\nBT /F 10 Tf 46 663 Td (Project) Tj ET\n";
  for (const text of ["Review me", "FAKE-SECRET"]) {
    const f = await prepare(t, pdf({ text: "Quality Record",
      commands: outlines + "BT /F 10 Tf 46 622 Td (" + text + ") Tj ET" }));
    await f.load();
    await f.page(1);
    const grid = await f.extract();
    const top = await f.cells(grid, { rowStart: 0, rowEnd: 0 });
    assert.ok(Array.isArray(top.cells));
    const project = top.cells.find(cell => cell.text === "Project");
    assert.ok(project, JSON.stringify(top.cells));
    const args = { scanArtifactId: f.artifactId, pages: [{ physicalPage: 1 }], tables: [{
      category: "engineering_record", shouldCreateTemplate: "yes",
      fragments: [{ candidateId: "p1-t0", gridArtifactId: grid, cellId: project.cellId, quote: project.text }],
    }] };
    const before = await f.saved(args);
    assert.deepEqual(before.draft.evidence.filter(e => e.evidenceType === "cell").map(e => e.quote), ["Project"]);
    const row = await f.cells(grid, { rowStart: 1, rowEnd: 1 });
    assert.ok(Array.isArray(row.cells) && row.cells.length === 1);
    const cellId = row.cells[0].cellId;
    const saved = await f.saved(args);
    const extra = saved.draft.evidence.find(e => e.cellId === cellId);
    assert.doesNotMatch(JSON.stringify(saved.draft), /FAKE-SECRET/);
    if (text === "FAKE-SECRET") {
      assert.equal(extra, undefined);
      continue;
    }
    assert.partialDeepStrictEqual(extra, { quote: text, gridArtifactId: grid, candidateId: "p1-t0", textOffset: 0 });
    assert.ok(extra);
    assert.ok(saved.reviews.some(r => r.reasonCode === "grid_needs_review" && r.evidenceRefs.includes(extra.evidenceId)));
    assert.ok(!saved.draft.tables[0].evidenceRefs.includes(extra.evidenceId));
    const invalid = { ...args, tables: [{ ...args.tables[0], fragments: [{ ...args.tables[0].fragments[0],
      cellId, quote: "wrong" }] }] };
    assert.deepEqual(await f.execute(submit, invalid), { ok: false, error: "evidence_mismatch" });
  }
});

test("verified observations become a partial ledger, with independent decisions and no fabricated source identity", async t => {
  const f = await prepare(t);
  await f.load();
  for (const p of [1, 2, 3]) await f.page(p);
  const head = await f.fragment(), other = await f.fragment(1, 1), tail = await f.fragment(2);
  const proposal = { links: [{ from: head.candidateId, to: tail.candidateId, outcome: "merge",
    support: { reason: "项目字段后接数值", refs: ["p1-t0:c1", "p2-t0:c1"] },
    against: { reason: "另有测量题名", refs: ["p2-t0:c1"] } }], scanArtifactId: f.artifactId, pages: [{ physicalPage: 2, printedPage: "xii" },
    { physicalPage: 1, printedPage: "ix" }, { physicalPage: 3 }], tables: [
    { fragments: [head, tail], category: "engineering_record", shouldCreateTemplate: "no",
      title: "Quality Record", tableNumber: "R7", fillingCode: "Code A-3", continuationType: "untitled" },
    { fragments: [other], category: "unknown", shouldCreateTemplate: "undecided", tableNumber: "R7",
      context: { physicalPage: 3, quote: "notes" }, reviewReason: "核对标题归属" },
  ] };
  const { draft, reviews, manifest } = await f.saved(proposal);
  assert.deepEqual(draft.scope, [1, 2, 3]);
  assert.equal(draft.source.version, "unknown");
  assert.equal(draft.source.standardNumber, "unknown");
  assert.equal(draft.source.parserVersion, "0.11.9");
  assert.equal(draft.source.sourceSha256, manifest.sourceSha256);
  assert.deepEqual(draft.pages.map(p => p.candidateCount), [2, 1, 0]);
  assert.deepEqual(draft.tables[0].physicalPages, [1, 2]);
  assert.deepEqual(draft.tables[0].printedPages, ["ix", "xii"]);
  assert.ok(draft.tables[0].isCrossPage);
  assert.equal(draft.tables[0].shouldCreateTemplate, "no");
  assert.equal(draft.tables[1].title, null);
  assert.equal(draft.tables[1].shouldCreateTemplate, "undecided");
  assert.ok(draft.tables.every(item => item.decisionStatus === "needs_review" && item.reviewReasons.includes("number_conflict")));
  assert.equal(reviews.filter(r => r.reasonCode === "number_conflict").length, 2);
  for (const code of ["continuation", "missing_title", "unknown_category", "no_grid", "template_pending"])
    assert.ok(reviews.some(r => r.reasonCode === code), code);
  for (const item of [...draft.pages, ...draft.fragments, ...draft.tables, ...reviews]) {
    assert.ok(item.evidenceRefs.length);
    assert.ok(item.evidenceRefs.every(id => draft.evidence.some(e => e.evidenceId === id)));
  }
  assert.ok(draft.fragments.every(p => p.validationStatus === "valid" && p.assignmentStatus === "assigned"));
  assert.deepEqual(draft.evidence.filter(e => e.cellId).map(e => e.quote), ["Project", "Value", "Test"]);
  assert.ok(draft.evidence.every(e => e.sourceSha256 === draft.source.sourceSha256 && draft.scope.includes(e.physicalPage)));
});

test("literal matches without the right role or grid ownership remain review evidence", async t => {
  const f = await prepare(t, pdf({
    text: "Table R7 Quality Record\nCode A-3\n7", grids: 2, commands:
      "BT /F 7 Tf 149 716 Td (Table R8 Limits) Tj ET\n" +
      "BT /F 7 Tf 40 684 Td (Project) Tj 110 0 Td (Tolerance) Tj ET\n" +
      "BT /F 7 Tf 300 30 Td (ix) Tj ET",
  }));
  await f.load();
  await f.page(1);
  const left = await f.fragment(), right = await f.fragment(1, 1);
  const rejectedMetadata = await f.saved({ scanArtifactId: f.artifactId, pages: [{ physicalPage: 1, printedPage: "7" }],
    tables: [{ title: "Code", tableNumber: "7", fillingCode: "A-3", category: "parameter_standard",
      shouldCreateTemplate: "yes", fragments: [{ ...left, quote: "P" }] },
    { title: "Quality Record", tableNumber: "R7", fillingCode: "Code A-3", category: "parameter_standard",
      shouldCreateTemplate: "no", fragments: [right] }] });
  const { draft, reviews } = rejectedMetadata;
  assert.equal(draft.pages[0].printedPage, null);
  for (const table of draft.tables) assert.partialDeepStrictEqual(table, { title: null, tableNumber: null,
    fillingCode: null, decisionStatus: "needs_review" });
  assert.ok(draft.tables[0].reviewReasons.includes("insufficient_classification_evidence"));
  assert.equal(reviews.filter(r => r.reasonCode === "unverified_field").length, 7);
  for (const issue of reviews.filter(r => r.reasonCode === "unverified_field"))
    assert.ok(issue.evidenceRefs.every(id => draft.evidence.some(e => e.evidenceId === id && e.evidenceType === "context")));

  const verified = await f.saved({ scanArtifactId: f.artifactId, pages: [{ physicalPage: 1, printedPage: "ix" }],
    tables: [{ title: "Quality Record", tableNumber: "R7", fillingCode: "Code A-3",
      category: "engineering_record", shouldCreateTemplate: "yes", fragments: [left],
      classificationBasis: { reason: "项目记录", refs: ["p1-t0:c1"] }, templateBasis: { reason: "项目需填写", refs: ["p1-t0:c1"] } },
    { title: "Limits", tableNumber: "R8", classificationBasis: { reason: "限值与偏差", refs: ["p1-t1:c1"] },
      templateBasis: { reason: "供查阅", refs: ["p1-t1:c1"] }, category: "parameter_standard", shouldCreateTemplate: "no", fragments: [right] }] });
  assert.equal(verified.draft.pages[0].printedPage, "ix");
  assert.deepEqual(verified.draft.tables.map(table => [table.title, table.tableNumber, table.decisionStatus]),
    [["Quality Record", "R7", "agent_suggested"], ["Limits", "R8", "agent_suggested"]]);
  assert.deepEqual(verified.draft.tables.map(table => [table.category, table.shouldCreateTemplate]),
    [["engineering_record", "yes"], ["parameter_standard", "no"]]);
  assert.deepEqual(verified.draft.evidence.filter(e => e.evidenceType === "title").map(e => e.relatedCandidateId), ["p1-t0", "p1-t1"]);
  assert.ok(verified.draft.evidence.filter(e => e.evidenceType === "title").every(e => e.boundingBox?.length === 4));
  assert.deepEqual(verified.reviews, []);
});

test("skip, invent or overstate evidence, unknown fields and human decisions are rejected before publication", async t => {
  const f = await prepare(t);
  const grid = await f.extract();
  const args = suggestion(f.artifactId, grid);
  const table = args.tables[0], fragment = table.fragments[0];
  const call = (change: object) => f.execute(submit, { ...args, ...change });
  const bad = async (change: object, error = "invalid_arguments") =>
    assert.deepEqual(await call(change), { ok: false, error });
  await bad({}, "skill_required");
  await f.load();
  await bad({}, "evidence_required");
  await f.page(1, { limit: 5 });
  await bad({}, "evidence_required");
  await f.cells(grid, { limit: 1 });
  await bad({}, "evidence_mismatch"); // The title exists, but the model did not receive it.
  await f.page(1);
  for (const change of [{ sourceSha256: "0".repeat(64) }, { path: "C:/draft" }, { status: "completed" },
    { pages: [{ physicalPage: "1" }] }, { pages: [] }, { pages: [{ physicalPage: 4 }] },
    { pages: Array(7).fill({ physicalPage: 1 }) }, { pages: [...args.pages, ...args.pages] }]) await bad(change);
  for (const change of [{ decisionStatus: "human_confirmed" }, { confidence: 1 }, { shouldCreateTemplate: true },
    { reviewReason: "FAKE-SECRET" }, { reviewReason: " " }, { category: "confirmed" }, { title: "a".repeat(161) }])
    await bad({ tables: [{ ...table, ...change }] });
  for (const change of [{ title: "invented" }, { titlePage: 2 }, { tableNumber: "R8" }, { fillingCode: "nonexistent" },
    { context: { physicalPage: 1, quote: "false" } }]) await bad({ tables: [{ ...table, ...change }] }, "evidence_mismatch");
  for (const [change, error] of [
    [{ cellId: "c999" }, "evidence_mismatch"], [{ quote: "wrong" }, "evidence_mismatch"],
    [{ cellId: "c2", quote: "Date" }, "evidence_required"], [{ quote: " " }, "invalid_arguments"],
    [{ candidateId: "p1-t3" }, "evidence_mismatch"], [{ candidateId: "p1-t1" }, "evidence_mismatch"],
    [{ candidateId: "p2-t0" }, "evidence_mismatch"], [{ gridArtifactId: randomUUID() }, "stale_reference"],
    [{ validationStatus: "valid" }, "invalid_arguments"],
  ] as const) await bad({ tables: [{ ...table, fragments: [{ ...fragment, ...change }] }] }, error);
  await bad({ tables: [table, table] }, "duplicate_assignment");
  assert.equal((await readdir(f.parent)).length, 2);
  const { draft, reviews } = await f.saved(args);
  assert.equal(draft.fragments[1].assignmentStatus, "pending");
  assert.equal(draft.fragments[1].validationStatus, "unchecked");
  assert.ok(reviews.some(r => r.reasonCode === "unassigned"));
  f.references.settle(true);
  assert.deepEqual(await f.execute(submit, args), { ok: false, error: "skill_required" });
});

test("the selected file, session and parent scan matter even for byte-identical sources", async t => {
  const f = await prepare(t);
  await f.load();
  await f.page(1);
  const { gridArtifactId } = await f.fragment();
  const args = suggestion(f.artifactId, gridArtifactId);
  const other = await f.scan(1);
  const stale = { ok: false, error: "stale_reference" };
  assert.deepEqual(await f.execute(submit, args), stale);
  await f.page(1, { artifactId: other });
  assert.deepEqual(await f.execute(submit, { ...args, scanArtifactId: other }), stale);
  await f.page(1);
  assert.deepEqual(await f.execute(submit, args, { sessionId: randomUUID() }), { ok: false, error: "skill_required" });
  const scan = await f.scan();
  await f.page(1, { artifactId: scan });
  assert.deepEqual(await f.execute(submit, { ...args, scanArtifactId: scan }), stale);
  await rename(f.source, f.source + ".old");
  await writeFile(f.source, sample());
  assert.deepEqual(await f.execute(submit, args), stale);
  assert.equal((await readdir(f.parent)).length, 4);
  f.references.reset();
  await f.load();
  assert.deepEqual(await f.execute(submit, args), stale);
});

test("inventory keeps verified grid evidence after active query eviction, but rejects tampering and rolled-back evidence", async t => {
  const f = await prepare(t);
  await f.page(1);
  const id = await f.extract();
  const args = suggestion(f.artifactId, id);
  f.references.settle(true);
  await f.cells(id);
  f.references.settle(false);
  await f.load();
  assert.deepEqual(await f.execute(submit, args), { ok: false, error: "evidence_required" });
  await f.cells(id);
  for (let i = 0; i < 8; i++) await f.extract();
  assert.deepEqual(await f.execute("get_pdf_grid", { gridArtifactId: id }), { ok: false, error: "stale_reference" });
  const { draft, path, manifest } = await f.saved(args);
  assert.equal(draft.fragments[0].gridArtifactId, id);
  assert.match(manifest.gridManifestSha256[id], /^[a-f0-9]{64}$/);
  await writeFile(join(f.parent, id, "evidence.json"), "{}");
  assert.deepEqual(await f.execute(submit, args), { ok: false, error: "artifact_invalid" });
  assert.deepEqual(JSON.parse(await readFile(join(path, "inventory.json"), "utf8")), draft);
});

test("replacing the source while its verified handle closes prevents draft publication", async t => {
  const f = await prepare(t);
  await f.load();
  await f.page(1);
  const args = suggestion(f.artifactId, (await f.fragment()).gridArtifactId);
  const before = (await readdir(f.parent)).sort();
  const original = await readFile(f.source);
  let replaced = false;
  const originalOpen = fs.open;
  const openMock = t.mock.method(fs, "open", async (...params: Parameters<typeof originalOpen>) => {
    const handle = await originalOpen(...params);
    if (params[0] === f.source) {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        await rename(f.source, f.source + ".before");
        await writeFile(f.source, original);
        replaced = true;
      };
    }
    return handle;
  });
  try {
    syncBuiltinESMExports();
    const result = await f.execute(submit, args);
    assert.equal(replaced, true);
    assert.deepEqual(result, { ok: false, error: "stale_reference" });
    assert.deepEqual((await readdir(f.parent)).sort(), before);
  } finally {
    openMock.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const reason of ["tool_timeout", "cancelled"] as const)
test("staging is cleaned when an inventory write is interrupted by " + reason, async t => {
  const f = await prepare(t);
  await f.load();
  await f.page(1);
  const args = suggestion(f.artifactId, (await f.fragment()).gridArtifactId);
  const before = await readdir(f.parent);
  const handle = await open(f.source, "r");
  const proto: typeof handle = Object.getPrototypeOf(handle);
  await handle.close();
  const abort = new AbortController();
  const sync = proto.sync;
  let staged = false;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(proto, "sync", async function(this: typeof handle) {
    await sync.call(this);
    staged = (await readdir(f.parent)).some(s => s.endsWith(".tmp"));
    if (reason === "cancelled") abort.abort();
    else t.mock.timers.tick(10000);
  });
  const result = await f.execute(submit, args, { signal: abort.signal });
  assert.ok(staged);
  assert.deepEqual(result, { ok: false, error: reason });
  assert.deepEqual(await readdir(f.parent), before);
});
