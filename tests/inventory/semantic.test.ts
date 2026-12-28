import assert from "node:assert/strict";
import test from "node:test";
import { pdf } from "../pdf/fixtures.js";
import { prepare, submit } from "./fixture.js";

const refs = ["p1-t0:c1", "p2-t0:c1"];
const pair = { from: "p1-t0", to: "p2-t0" };
const support = { reason: "项目列重复，行号延续", refs };
const against = { reason: "独立题名，项目重启", refs };
const basis = (ref: string) => ({
  classificationBasis: { reason: "项目记录字段", refs: [ref] },
  templateBasis: { reason: "项目需现场登记", refs: [ref] },
});
const record = { category: "engineering_record", shouldCreateTemplate: "yes" };

for (const continuationType of ["titled", "untitled"]) test("adjacent " + continuationType + " evidence retains both headers", async t => {
  const f = await prepare(t, pdf(...["Table R1 Record", continuationType === "titled" ? "Table R1 Record continued" : ""]
    .map((text, i) => ({ text, grids: 1, commands: "BT /F 7 Tf 40 684 Td (Project " + (i + 1) + ") Tj ET" }))));
  await f.load();
  const pages = [{ physicalPage: 1 }, { physicalPage: 2 }];
  for (const p of pages) await f.page(p.physicalPage);
  const fragments = [await f.fragment(), await f.fragment(2)];
  const link = { ...pair, outcome: "merge", support };
  const table = { ...record, ...basis(refs[0]), fragments, continuationType, title: "Record", tableNumber: "R1" };
  const args = { pages, scanArtifactId: f.artifactId, tables: [table], links: [link] };
  const { draft, reviews } = await f.saved(args);
  assert.equal(draft.schemaVersion, 3);
  assert.deepEqual(draft.tables[0].fragmentIds, [pair.from, pair.to]);
  assert.deepEqual(draft.links[0].support?.evidenceRefs.map(id => draft.evidence.find(e => e.evidenceId === id)?.quote),
    ["Project 1", "Project 2"]);
  assert.equal(draft.tables[0].identityEvidenceRefs.length, 4);
  assert.equal(draft.tables[0].decisionStatus, "needs_review");
  assert.ok(reviews.some(r => r.reasonCode === "continuation"));
  for (const links of [[], [link, link], [{ ...link, outcome: "separate", against }],
    [{ ...link, from: pair.to, to: pair.from }], [{ ...link, support: { ...support, refs: [refs[0]] } }],
    [{ ...link, support: { ...support, refs: [refs[0], "p2-t0:c999"] } }]])
    assert.deepEqual(await f.execute(submit, { ...args, links }), { ok: false, error: "evidence_mismatch" });
});

test("same number, independent fragments, contrary evidence and unresolved ownership", async t => {
  const f = await prepare(t);
  await f.load();
  await f.page(1);
  await f.page(2);
  const [a, b, c] = [await f.fragment(), await f.fragment(1, 1), await f.fragment(2)];
  const tables = [{ ...record, ...basis(refs[0]), title: "Quality Record", tableNumber: "R7", fragments: [a] },
    { category: "unknown", shouldCreateTemplate: "undecided", title: "Limits", tableNumber: "R7", fragments: [b] },
    { ...record, ...basis(refs[1]), shouldCreateTemplate: "no", title: "Measurements", fragments: [c] }];
  const args = { scanArtifactId: f.artifactId, pages: [{ physicalPage: 1 }, { physicalPage: 2 }], tables };
  for (const outcome of ["separate", "unresolved"]) {
    const { draft, reviews } = await f.saved({ ...args, links: [{ ...pair, outcome, support, against }] });
    assert.deepEqual(draft.tables.map(x => x.fragmentIds), [[a.candidateId], [b.candidateId], [c.candidateId]]);
    assert.equal(draft.links[0].against?.evidenceRefs.length, 2);
    assert.equal(reviews.filter(r => r.reasonCode === "number_conflict").length, 2);
    for (const reason of ["merge_conflict", "decision_conflict", "unknown_category", "template_pending", "missing_basis"])
      assert.ok(reviews.some(r => r.reasonCode === reason && r.status === "pending"), reason);
  }
  const pending = await f.saved({ ...args, tables: tables.slice(0, 2), links: [{ ...pair, outcome: "unresolved" }] });
  assert.equal(pending.draft.fragments[2].assignmentStatus, "pending");
  assert.ok(pending.reviews.some(r => r.reasonCode === "unassigned"));
  assert.deepEqual(await f.execute(submit, { ...args, tables: [{ ...tables[0], ...basis(refs[1]) }, ...tables.slice(1)] }),
    { ok: false, error: "evidence_mismatch" });
  assert.deepEqual(await f.execute(submit, { ...args, links: [{ ...pair, outcome: "human_confirmed" }] }),
    { ok: false, error: "invalid_arguments" });
});

test("basis aliases resolve only observed cells, with independent quotations and offsets", async t => {
  const f = await prepare(t);
  await f.load();
  await f.page(1);
  const first = await f.fragment();
  const table = { ...record, ...basis(refs[0]), fragments: [first], title: "Quality Record" };
  const save = (alias: string) => ({ scanArtifactId: f.artifactId, pages: [{ physicalPage: 1 }],
    tables: [{ ...table, templateBasis: { reason: "填写日期", refs: [alias] } }] });
  const { draft } = await f.saved(save("p1-t0:c2"));
  const entry = draft.tables[0];
  assert.notDeepEqual(entry.templateBasis?.evidenceRefs, entry.classificationBasis?.evidenceRefs);
  const date = draft.evidence.find(e => e.evidenceId === entry.templateBasis?.evidenceRefs[0]);
  assert.partialDeepStrictEqual(date, { quote: "Date", cellId: "c2", textOffset: 0, gridArtifactId: first.gridArtifactId });
  for (const alias of ["p1-t0:c3", "p1-t0:c999", "p1-t1:c1", "p1-t0:candidate", "e1"])
    assert.deepEqual(await f.execute(submit, save(alias)), { ok: false, error: "evidence_mismatch" });
});

test("separate evidence cannot link nonadjacent physical pages, and independent tables can still be saved", async t => {
  const f = await prepare(t, pdf(
    { text: "Table R1 First Record", grids: 1, commands: "BT /F 7 Tf 40 684 Td (Project A) Tj ET" },
    "Intervening page",
    { text: "Table R2 Second Record", grids: 1, commands: "BT /F 7 Tf 40 684 Td (Project B) Tj ET" },
  ));
  await f.load();
  await f.page(1);
  await f.page(3);
  const first = await f.fragment(1);
  const second = await f.fragment(3);
  const firstRef = first.candidateId + ":" + first.cellId;
  const secondRef = second.candidateId + ":" + second.cellId;
  const args = {
    scanArtifactId: f.artifactId,
    pages: [{ physicalPage: 1 }, { physicalPage: 3 }],
    tables: [
      { ...record, ...basis(firstRef), title: "First Record", tableNumber: "R1", fragments: [first] },
      { ...record, ...basis(secondRef), title: "Second Record", tableNumber: "R2", fragments: [second] },
    ],
  };
  const failed = await f.execute(submit, { ...args, links: [{ from: first.candidateId, to: second.candidateId,
    outcome: "separate", against: { reason: "独立题名", refs: [firstRef, secondRef] } }] });
  assert.deepEqual(failed, { ok: false, error: "evidence_mismatch" });

  const { draft } = await f.saved(args);
  assert.deepEqual(draft.scope, [1, 3]);
  assert.deepEqual(draft.links, []);
  assert.deepEqual(draft.tables.map(table => [table.tableNumber, table.fragmentIds]), [
    ["R1", [first.candidateId]], ["R2", [second.candidateId]],
  ]);
  assert.deepEqual(draft.evidence.filter(e => e.evidenceType === "cell").map(e => e.quote), ["Project A", "Project B"]);
});
