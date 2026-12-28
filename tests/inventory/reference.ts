import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { skills, type InventoryDraft, type ReviewItem } from "#template-config";
import { runSample } from "./reference-agent.js";

const sourceSha256 = "db57ab50a4f3408fbc0985f513686155d67d04babb76e25c49838a121dbdcfec";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function checked(path: string, expected: string) {
  const bytes = await readFile(path);
  assert.equal(digest(bytes), expected, path);
  return JSON.parse(bytes.toString("utf8"));
}

// This audit runs *after* the session was disposed. Its expected values are never
// passed to the model, the system prompt, the production Skill or any tool.
async function audit(root: string, sample: Awaited<ReturnType<typeof runSample>>) {
  const { inventoryArtifactId, scope, result } = sample;
  const parent = join(root, "artifacts");
  const dir = join(parent, inventoryArtifactId);
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  const skill = skills.find(s => s.name === "engineering-form-inventory")!;
  assert.partialDeepStrictEqual(manifest, { schemaVersion: 3, inventoryArtifactId, requestedScope: scope, scope,
    missingPages: [], status: "draft", sourceSha256,
    skillName: skill.name, skillVersion: skill.version, skillSourceHash: skill.sourceHash });
  const draft: InventoryDraft = await checked(join(dir, "inventory.json"), manifest.fileSha256["inventory.json"]);
  const reviews: ReviewItem[] = await checked(join(dir, "review-items.json"), manifest.fileSha256["review-items.json"]);
  const { scanArtifactId } = draft.source;
  assert.equal(scanArtifactId, manifest.scanArtifactId);
  assert.equal(draft.source.physicalPageCount, 201);
  assert.equal(draft.source.sourceSha256, sourceSha256);
  assert.equal(draft.status, "draft");
  assert.partialDeepStrictEqual(draft, { schemaVersion: 3, requestedScope: scope, scope, missingPages: [] });
  assert.deepEqual(draft.pages.map(p => p.physicalPage), scope);
  assert.equal(draft.tables.length, result.tableCount);
  assert.equal(draft.fragments.length, result.fragmentCount);
  assert.equal(reviews.length, result.reviewCount);
  assert.ok(reviews.every(r => r.status === "pending"));
  const scan = join(parent, scanArtifactId);
  const scanMeta = await checked(join(scan, "manifest.json"), manifest.scanManifestSha256);
  for (const page of draft.pages) {
    const file = String(page.physicalPage).padStart(4, "0") + ".json";
    const raw = await checked(join(scan, "pages", file), scanMeta.pageSha256[file]);
    assert.equal(raw.candidateTableCount, page.candidateCount);
    assert.equal(raw.text.split("\n").at(-1), page.printedPage);
    for (const e of draft.evidence.filter(e => e.physicalPage === page.physicalPage && e.quote && !e.cellId)) {
      assert.ok(e.textOffset !== undefined && e.quote);
      const points = Array.from(String(raw.text));
      assert.equal(points.slice(e.textOffset, e.textOffset + Array.from(e.quote).length).join(""), e.quote);
      if (e.evidenceType === "printed_page") assert.equal(points.slice(e.textOffset).join(""), e.quote);
      if (e.evidenceType === "title" && e.physicalPage === 19)
        assert.ok(points.slice(0, e.textOffset).join("").endsWith("\n表4.2.5 "));
    }
  }
  for (const fragment of draft.fragments) {
    const { gridArtifactId, candidateId } = fragment;
    assert.ok(gridArtifactId);
    const folder = join(parent, gridArtifactId);
    const meta = await checked(join(folder, "manifest.json"), manifest.gridManifestSha256[gridArtifactId]);
    assert.partialDeepStrictEqual(meta, { scanArtifactId, sourceSha256, candidateId, gridArtifactId,
      scanManifestSha256: manifest.scanManifestSha256, validationStatus: fragment.validationStatus });
    const grid = await checked(join(folder, "grid.json"), meta.fileSha256["grid.json"]);
    const evidence = await checked(join(folder, "evidence.json"), meta.fileSha256["evidence.json"]);
    assert.ok(evidence.glyphs.length > 0 && evidence.edges.length > 0);
    const ref = draft.evidence.find(e => e.gridArtifactId === gridArtifactId && e.evidenceType === "cell");
    assert.ok(ref?.quote && fragment.evidenceRefs.includes(ref.evidenceId));
    const cell = grid.cells.find((c: { cellId: string }) => c.cellId === ref.cellId);
    assert.equal(cell.text, ref.quote);
    assert.equal(cell.candidateId, candidateId);
    assert.equal(cell.physicalPage, ref.physicalPage);
    if (candidateId === "p154-t0") {
      assert.equal(grid.cells.length, 73);
      assert.equal(grid.validation.status, "needs_review");
      assert.equal(cell.cellId, "c73");
      assert.equal(cell.text, "0.2.6 边坡喷锚检验批质量验收检查用表应按表10.2.6填写。");
      assert.ok(draft.evidence.some(e => e.evidenceType === "context" && e.physicalPage === 154 &&
        e.quote === "1" + cell.text));
      assert.ok(reviews.some(r => r.relatedFragmentIds.includes(candidateId) && /表外条文/.test(r.description)));
    }
  }
  if (scope[0] === 19) {
    assert.deepEqual(draft.pages.map(p => p.candidateCount), [1, 1]);
    assert.deepEqual(draft.tables.map(t => [t.fillingCode, t.codePlaceholder]),
      [["编号：010101", "□□□"], ["编号：010103", "□□□"]]);
    assert.equal(reviews.filter(r => r.reasonCode === "placeholder").length, 2);
    assert.deepEqual(draft.tables.map(t => t.tableNumber), ["4.2.5", "4.4.5"]);
    assert.ok(draft.tables.every(t => t.category === "engineering_record" && t.shouldCreateTemplate === "yes"));
  } else if (scope[0] === 47) {
    assert.deepEqual(draft.pages.map(p => p.candidateCount), [1, 2]);
    assert.deepEqual(draft.tables.map(t => [t.tableNumber, t.category, t.shouldCreateTemplate, t.fragmentIds]),
      [["5.2.5", "engineering_record", "yes", ["p47-t0", "p48-t0"]],
        ["5.3.4", "parameter_standard", "no", ["p48-t1"]]]);
    assert.equal(draft.tables[0].continuationType, "untitled");
    assert.equal(draft.links.length, 1);
    assert.deepEqual(draft.links[0].support?.evidenceRefs.map(id => draft.evidence.find(e => e.evidenceId === id)?.cellId),
      ["c128", "c2"]);
  } else {
    assert.deepEqual(draft.pages.map(p => p.candidateCount), [0, 2, 2, 2]);
    const parameter = draft.tables.find(t => t.fragmentIds.includes("p154-t0"));
    assert.ok(parameter?.category === "parameter_standard" && parameter.decisionStatus === "needs_review");
    for (const code of ["grid_needs_review", "separate_title", "agent_question"])
      assert.ok(reviews.some(r => r.reasonCode === code && r.relatedTableId === parameter.tableId));
    assert.ok(draft.evidence.some(e => parameter.evidenceRefs.includes(e.evidenceId) &&
      e.evidenceType === "title" && e.physicalPage === 153 && e.quote === "边坡喷锚质量检验标准" &&
      e.relatedCandidateId === "p154-t0" && e.boundingBox?.length === 4));
    assert.ok(draft.tables.some(t => t.fragmentIds.includes("p154-t1") && t.category === "engineering_record"));
    for (const id of ["p155-t0", "p156-t0"]) {
      const untitled = draft.tables.find(t => t.fragmentIds.includes(id));
      assert.ok(untitled?.continuationType === "untitled" && untitled.shouldCreateTemplate === "undecided" &&
        untitled.decisionStatus === "needs_review" && untitled.category === "unknown");
    }
  }
  return { ...sample, scanArtifactId, pages: draft.pages.map(({ physicalPage, printedPage, candidateCount }) =>
    ({ physicalPage, printedPage, candidateCount })), tables: draft.tables, links: draft.links, reviews };
}

test("Lab DB33/T 1197 局部编目 · 真实 Pi / PDF / Grid + 离线 Mock", async t => {
  const lab = resolve(process.env.EDAGENT_LAB_DIR?.trim() || "../EDAgent-Lab");
  await mkdir(".runtime", { recursive: true });
  const root = await mkdtemp(resolve(".runtime/inventory-reference-"));
  t.diagnostic("保留输入副本、原始证据、草稿和报告 " + root);
  await mkdir(join(root, "input"));
  const pdf = join(root, "input", "1197.pdf");
  await copyFile(join(lab, "experiments/EXP-002-DB33-1197/source/1197.pdf"), pdf);
  assert.equal(digest(await readFile(pdf)), sourceSha256);
  const samples: Awaited<ReturnType<typeof audit>>[] = [];
  for (const scope of [[19, 23], [47, 48], [153, 154, 155, 156]]) {
    await t.test("物理页 " + scope.join("、"), async sub => {
      const sample = await audit(root, await runSample(root, scope));
      samples.push(sample);
      sub.diagnostic(JSON.stringify({ ...sample.result, ...sample.metrics }));
    });
  }
  assert.equal(digest(await readFile(pdf)), sourceSha256);
  await writeFile(join(root, "report.json"), JSON.stringify({ sourceSha256, provider: "mock",
    tokenNote: "离线 Mock 没有真实模型 Token 用量，null 表示无计量。", samples }, null, 2), { flag: "wx" });
});
