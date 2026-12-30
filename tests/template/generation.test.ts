import assert from "node:assert/strict";
import { readFile, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { PythonRunner } from "#python-runner";
import { createAgentRuntime } from "#harness";
import { createMockModelProvider, createPiAdapter } from "#pi-adapter";
import { createInventoryTasks, createTemplateService, createTemplateSession, createWorkspace } from "#template-config";
import { runCli, runTemplate } from "#template-cli";
import { workspace } from "../fixtures/workspace.js";
import { taskModel } from "../inventory/task-fixture.js";
import { pdf } from "../pdf/fixtures.js";

const id = "confirmed-test-table";
const skill = "engineering-template-reconstruction";
const sha = (x: Buffer) => createHash("sha256").update(x).digest("hex");
const read = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const write = (path: string, data: unknown) => writeFile(path, JSON.stringify(data));
const glyph = (value: string) => Buffer.from(value, "utf16le").swap16().toString("hex");

function page(x: number, title: string, note: boolean) {
  const box = [
    x + " 650 m " + (x + 80) + " 650 l S", x + " 668 m " + (x + 80) + " 668 l S",
    x + " 686 m " + (x + 80) + " 686 l S", x + " 650 m " + x + " 686 l S",
    (x + 80) + " 650 m " + (x + 80) + " 686 l S", (x + 40) + " 650 m " + (x + 40) + " 668 l S",
  ];
  const commands = [...box,
    "BT /F 9 Tf " + (x + 3) + " 675 Td (Inspection Header) Tj ET",
    "BT /F 7 Tf " + (x + 3) + " 657 Td (=1+2) Tj ET",
    ...(note ? ["BT /C 9 Tf " + x + " 636 Td <" + glyph("注：保留原稿。") + "> Tj ET"] : [])];
  return { text: title, commands: commands.join("\n") };
}

function styledPage(title: string) {
  const chinese = (text: string, x: number, y: number, size = 9) =>
    "BT /C " + size + " Tf " + x + " " + y + " Td <" + glyph(text) + "> Tj ET";
  return pdf({ text: title, commands: [
    "45 686 m 290 686 l S 45 650 m 290 650 l S 45 620 m 290 620 l S",
    "45 620 m 45 686 l S 125 620 m 125 650 l S 220 620 m 220 686 l S",
    "259 620 m 259 686 l S 290 620 m 290 686 l S",
    "BT /F 9 Tf 200 711 Td (Code: 00123) Tj ET", chinese("□□", 270, 700, 12),
    chinese("验收项目", 74, 665), chinese("1 设计要求", 141, 676), chinese("2 规范规定", 141, 654),
    chinese("检查记录", 221, 665), "BT /B 9 Tf 263 665 Td (Audit) Tj ET",
    chinese("工程名称", 51, 631), "0.75 0 0 rg", chinese("≥设计值（ ）", 136, 631),
    "BT /F 9 Tf 265 631 Td (R) Tj ET", "0 g", "BT /F 9 Tf 274 631 Td (S) Tj ET",
  ].join("\n") });
}

function continuationForm(title: string, ambiguous: boolean, tall: boolean) {
  const label = (text: string, x: number, y: number) => `BT /C 9 Tf ${x} ${y} Td <${glyph(text)}> Tj ET`;
  const frame = (ys: number[]) => [
    ...ys.map(y => `45 ${y} m 405 ${y} l S`),
    ...[45, 405].map(x => `${x} ${ys[0]} m ${x} ${ys.at(-1)} l S`),
  ];
  const edge = ambiguous ? 166 : 158;
  const top = tall ? [680, 480, 280, 80] : [680, 655, 630];
  return pdf({ text: title, commands: [
    ...frame(top), `155 680 m 155 ${top.at(-1)} l S`, label("工程名称", 51, 663),
    label("施工单位", 51, top.at(-1)! + 6),
  ].join("\n") }, { commands: [
    ...frame([690, 665, 625, 601, tall ? 312 : 525]), `${edge} 690 m ${edge} 665 l S`,
    "260 665 m 260 601 l S", label("验收项目应符合", 61, 640),
    label("1 设计要求", 160, 651), label("2 规范规定", 160, 629), label("检查记录", 267, 640),
    label("综合评价", 55, 608), label("结论：", 52, 583),
    label("质量检查员：", 52, 558), label("监理工程师：", 234, 558),
    label("年 月 日", 108, 538), label("年 月 日", ambiguous ? 148 : 283, 538),
  ].join("\n") });
}

async function fixture(t: TestContext, crossPage = false, separateTitle = false, styled = false,
  continuation?: "paired" | "ambiguous" | "tall") {
  const w = await workspace(t);
  const pdfPath = join(w.input, w.names[0]);
  const heading = "Table Q1 Inspection Record";
  const original = continuation ? continuationForm(heading, continuation === "ambiguous", continuation === "tall") :
    styled ? styledPage(heading) :
    separateTitle ? pdf({ commands: "BT /F 10 Tf 36 79 Td (" + heading + ") Tj ET" }, page(36, "", true)) :
    pdf(page(36, heading, !crossPage), ...(crossPage ? [page(48, "", true)] : []));
  await writeFile(pdfPath, original);
  const tasks = createInventoryTasks({ directory: w.root, sanitize: s => s, model: taskModel({
    propose(draft) {
      const first = draft.tables[0];
      for (const item of draft.tables) Object.assign(item, {
        category: "engineering_record", shouldCreateTemplate: "yes",
      });
      Object.assign(first, { tableNumber: "Q1", title: "Inspection Record", titlePage: 1 });
      if (styled) Object.assign(first, { fillingCode: "Code: 00123", codePlaceholder: "□□" });
      if (crossPage) {
        const [a, b] = [first.fragments[0], draft.tables[1].fragments[0]];
        first.fragments.push(b);
        first.continuationType = "untitled";
        draft.tables = [first];
        draft.links = [{ from: a.candidateId, to: b.candidateId, outcome: "merge",
          support: { reason: "合成原稿中相同表头与相同列结构的续页。", refs: [a, b].map(f => f.candidateId + ":" + f.cellId) } }];
      }
    },
  }) });
  const task = await tasks.start(w.names[0], { maxPagesPerBatch: crossPage || separateTitle ? 2 : 1 });
  assert.equal(task.status, "completed", JSON.stringify(task.batches));
  const output = tasks.output(task.taskId)!;
  assert.equal(output.inventory.tables.length, 1);
  const [table] = output.inventory.tables;
  const artifact = (id: string) => join(w.root, "artifacts", id, "manifest.json");
  const fragments = await Promise.all(output.inventory.fragments.map(async (fragment: {
    gridArtifactIds: string[]; physicalPage: number; candidateId: string; fragmentId: string; evidenceRefs: string[];
  }) => ({ ...fragment, grids: await Promise.all(fragment.gridArtifactIds.map(async artifactId => {
    const payload = await readFile(artifact(artifactId));
    const meta = JSON.parse(payload.toString("utf8"));
    return { artifactId, manifestSha256: sha(payload), gridSha256: meta.fileSha256["grid.json"],
      evidenceSha256: meta.fileSha256["evidence.json"], physicalPage: fragment.physicalPage,
      candidateId: fragment.candidateId, validationStatus: "valid" };
  })) })));
  const ref = sha(Buffer.from("synthetic reviewed identity"));
  const tableFragments = new Set<string>(table.fragmentIds);
  const related = output.reviews.filter((r: { relatedFragmentIds: string[]; relatedTableIds?: string[] }) =>
    r.relatedFragmentIds.some(f => tableFragments.has(f)) || r.relatedTableIds?.includes(table.tableId));
  const approval = { referenceId: id, tableId: table.tableId, resultSha256: task.output!.manifestSha256,
    referenceSha256: ref, reviewer: "测试审阅者", reviewedAt: "2026-01-01T00:00:00.000Z",
    basis: "合成原稿与合成编目输出", reviewedItemIds: related.map((r: { reviewId: string }) => r.reviewId) };
  const keys = new Set([...table.evidenceRefs, ...fragments.flatMap(f => f.evidenceRefs)]);
  const candidate = { logicalTableId: id, predictionIds: [table.tableId], status: "human_confirmed",
    source: task.source, recommendation: "yes", resultSha256: approval.resultSha256, referenceSha256: ref,
    title: table.title, tableNumber: table.tableNumber, fillingCode: table.fillingCode, codePlaceholder: table.codePlaceholder,
    physicalPages: table.physicalPages, printedPages: table.physicalPages.map((physicalPage: number) =>
      ({ physicalPage, verified: null })),
    conflicts: [], gaps: [], structuralIssues: [], reviewItems: related, fragments,
    manualApproval: approval, evidence: output.inventory.evidence.filter((e: { evidenceId: string }) => keys.has(e.evidenceId)) };
  const config = join(w.root, "binding.json");
  const candidates = join(w.root, "template-candidates.json");
  const approvals = join(w.root, "approvals.json");
  await write(config, { schemaVersion: 1, candidates, approvals,
    results: { [approval.resultSha256]: { workspace: w.root, directory: output.directory } } });
  const saveCandidate = () => write(candidates, { schemaVersion: 1, candidates: [candidate] });
  await Promise.all([saveCandidate(), write(approvals, { schemaVersion: 1, approvals: [approval] })]);
  return { ...w, config, approval, original, candidate, saveCandidate, pdfPath, approvals,
    svc: createTemplateService({ directory: w.root, admission: config }) };
}

test("单页制模经 Pi Mock 读取真实准入并写出可编辑 Excel，保留合并、公式式原字、填写格与表注", async t => {
  const f = await fixture(t);
  const [piece] = f.candidate.fragments;
  const mock = createMockModelProvider([
    { calls: [{ id: "skill", name: "load_skill", arguments: { name: skill } }], tokens: 10 },
    { calls: [{ id: "evidence", name: "get_template_source", arguments: { logicalTableId: id } }], tokens: 15 },
    { calls: [{ id: "generate", name: "generate_excel_template", arguments: { logicalTableId: id, plan: { cells: [
      { fragmentId: piece.fragmentId, cellId: "c3", kind: "input", reason: "原稿右列供填写" },
    ] } } }], tokens: 20 },
    { chunks: ["工作簿已写出。"], tokens: 5 },
  ]);
  const runtime = createAgentRuntime(createPiAdapter({ systemPrompt: "合成制模专项测试" }, mock),
    createWorkspace(f.root, 10, s => s, undefined, undefined, f.svc));
  const run = await runtime.run("请生成 " + id + " 的 Excel 模板。");
  assert.equal(run.status, "completed");
  assert.equal(run.modelRequests, 4);
  assert.equal(run.usage?.totalTokens, 50);
  const [runId] = run.committedIds;
  assert.ok(runId);
  const result = await f.svc.show(runId, true);
  assert.equal(result.report.status, "passed", JSON.stringify(result.report.errors));
  assert.ok((await stat(join(result.folder, "template.xlsx"))).size > 0);
  const table = result.structure!.table;
  assert.ok(table.merges.length);
  assert.ok(table.cells.some(c => c.text === "=1+2" && c.kind === "fixed"));
  assert.ok(table.cells.some(c => c.role === "title" && c.text === "Table Q1 Inspection Record"));
  assert.ok(table.cells.some(c => c.role === "note" && c.text === "注：保留原稿。"));
  assert.ok(table.cells.some(c => c.kind === "input" && c.editable && c.text === ""));
  assert.match(await readFile(join(result.folder, "comparison.html"), "utf8"), /Excel 回读/);
});

test("跨页异位列边界对齐，重复表头留来源，错误重复范围和重叠拼接被拒绝", async t => {
  const f = await fixture(t, true);
  const [a, b] = f.candidate.fragments;
  const repeated = { originalFragmentId: a.fragmentId, originalRow: 0,
    repeatedFragmentId: b.fragmentId, rowCount: 1, reason: "两页相同的整行表头" };
  const result = await f.svc.generate(id, { repeatedHeaders: [repeated] });
  assert.equal(result.report.status, "passed", JSON.stringify(result.report.errors));
  const table = (await f.svc.show(result.report.runId, true)).structure!.table;
  assert.deepEqual(table.physicalPages, [1, 2]);
  assert.deepEqual(table.fragments[0].columnEdges, table.fragments[1].columnEdges);
  assert.notEqual(table.fragments[0].sourceX[0], table.fragments[1].sourceX[0]);
  assert.equal(table.cells.find(c => c.text === "Inspection Header")?.sources.length, 2);
  const wrong = await f.svc.generate(id, { repeatedHeaders: [{ ...repeated, originalRow: 1 }] });
  assert.equal(wrong.report.status, "failed");
  assert.match(wrong.report.errors.join(), /header text or geometry/);
  const joinSpec = { upper: { fragmentId: a.fragmentId, cellId: "c2" },
    lower: { fragmentId: b.fragmentId, cellId: "c1" }, reason: "冲突的列区间" };
  const conflict = await f.svc.generate(id, { joins: [joinSpec, joinSpec] });
  assert.equal(conflict.report.status, "failed");
  assert.match(conflict.report.errors.join(), /matching adjacent seam bounds/);
});

test("与表体分居两页的准入题名保留页码与原稿对照", async t => {
  const f = await fixture(t, false, true);
  const { report } = await f.svc.generate(id);
  assert.equal(report.status, "passed", JSON.stringify(report.errors));
  const { folder, structure } = await f.svc.show(report.runId, true);
  assert.deepEqual(structure?.table.physicalPages, [1, 2]);
  assert.equal(structure.table.cells[0].role, "title");
  assert.equal(structure.table.cells[0].sources[0].physicalPage, 1);
  assert.ok((await stat(join(folder, "source-2.png"))).size > 0);
});

test("按 PDF 图元还原可编辑编号标记、同框表头和原字颜色字重", async t => {
  const f = await fixture(t, false, false, true);
  const { report } = await f.svc.generate(id);
  assert.equal(report.status, "passed", JSON.stringify(report.errors));
  const { folder, structure } = await f.svc.show(report.runId, true);
  const { cells, fragments, reviews } = structure!.table;
  const markers = cells.filter(c => c.placeholderText);
  assert.equal(markers.length, 2);
  assert.ok(markers.every(c => c.placeholderText === "□" && c.kind === "input" && c.editable &&
    !c.text && !c.style.wrap && c.style.fontSize === 12 && c.sources[0].slotBoundingBox &&
    Object.keys(c.borders).length === 0));
  assert.ok(markers.at(-1)!.column + markers.at(-1)!.columnSpan > fragments[0].columnEdges.at(-1)!);
  const left = cells.find(c => c.text === "验收项目")!;
  const right = cells.find(c => c.text.includes("设计要求"))!;
  assert.ok(left.column < right.column && left.row === right.row);
  assert.deepEqual([left.style.align, right.style.align], ["right", "left"]);
  assert.equal(left.borders.right, undefined);
  assert.equal(right.borders.left, undefined);
  assert.equal(left.sources[0].cellId, right.sources[0].cellId);
  assert.equal(left.sources[0].textLineIndices!.length + right.sources[0].textLineIndices!.length, 3);
  assert.equal(cells.find(c => c.text === "检查记录")?.style.bold, false);
  assert.equal(cells.find(c => c.text === "Audit")?.style.bold, true);
  assert.equal(cells.find(c => c.text.startsWith("≥设计值"))?.style.color, "BF0000");
  assert.equal(cells.find(c => c.text.replace(/\s/gu, "") === "RS")?.style.color, undefined);
  assert.ok(reviews.some(r => r.code === "mixed_glyph_style"));
  assert.match(await readFile(join(folder, "comparison.html"), "utf8"), /color:#BF0000/);
});

for (const variant of ["paired", "ambiguous", "tall"] as const) {
  test(`异位续页空行、左右表头、同格双签署和日期及分组打印 / ${variant}`, async t => {
    const f = await fixture(t, true, false, false, variant);
    if (variant === "paired") {
      const originalRun = PythonRunner.prototype.run;
      t.mock.method(PythonRunner.prototype, "run", async function (this: PythonRunner, ...args: Parameters<PythonRunner["run"]>) {
        const response = await originalRun.call(this, ...args);
        if (args[0] === "generate") {
          const actual = await checkReopen(args[1], true);
          assert.match(String(actual.data.errors), /overlapping source text ranges/);
        }
        return response;
      });
    }
    const { report } = await f.svc.generate(id);
    assert.equal(report.status, "passed", JSON.stringify(report.errors));
    const { table } = (await f.svc.show(report.runId, true)).structure!;
    const [upper, lower] = table.fragments;
    const ranges = (row: number) => table.cells.filter(c => c.row === row).map(c => [c.column, c.columnSpan]);
    const before = ranges(upper.excelRows.at(-1)!);
    const after = ranges(lower.excelRows[0]);
    const label = table.cells.find(c => c.text === "验收项目应符合")!;
    const rules = table.cells.find(c => c.text.includes("设计要求"))!;
    assert.equal(label.row, rules.row);
    assert.equal(label.column + label.columnSpan, rules.column);
    assert.ok(!label.borders.right && !rules.borders.left && !label.style.bold);
    const signs = table.cells.filter(c => c.role === "signature");
    const dates = table.cells.filter(c => c.role === "date");
    if (variant === "ambiguous") {
      assert.notDeepEqual(after, before);
      assert.ok(table.reviews.some(r => r.code === "blank_seam_review"));
      assert.ok(table.reviews.some(r => r.code === "signoff_layout_review"));
      assert.equal(signs.length, 1);
      assert.equal(signs[0].containsDate, true);
      assert.equal(table.printGroup, undefined);
      return;
    }
    assert.deepEqual(after, before);
    assert.ok(lower.alignedCellColumns);
    assert.equal(signs.length, 2);
    assert.equal(dates.length, 2);
    assert.ok([...signs, ...dates].every(c => c.editable && c.sources[0].lineRange));
    assert.equal(signs[0].row, signs[1].row);
    assert.equal(dates[0].row, dates[1].row);
    assert.equal(signs[0].row + 1, dates[0].row);
    assert.ok(signs[0].column < signs[1].column && dates[0].column < dates[1].column);
    assert.equal(signs[0].borders.right, undefined);
    assert.equal(dates[1].borders.bottom, "thin");
    assert.deepEqual(table.printGroup, [table.cells.find(c => c.text === "综合评价")!.row, dates[0].row]);
    assert.equal(table.fitToHeight, variant === "tall" ? undefined : 1);
    assert.equal(table.reviews.some(r => r.code === "signoff_print_review"), variant === "tall");
  });
}

test("状态值不能代替人工确认，确认版本不符、原稿修改和错误网格引用均拒绝", async t => {
  const f = await fixture(t);
  const signal = new AbortController().signal;
  assert.match(await runTemplate(f.svc, "/template list", signal), /准入核验通过/);
  await write(f.approvals, { schemaVersion: 1, approvals: [] });
  await assert.rejects(f.svc.generate(id), /template_approval_mismatch/);
  await write(f.approvals, { schemaVersion: 1, approvals: [{ ...f.approval, resultSha256: "a".repeat(64) }] });
  await assert.rejects(f.svc.generate(id), /template_approval_mismatch/);
  await write(f.approvals, { schemaVersion: 1, approvals: [f.approval] });
  f.candidate.status = "ready_for_human_review";
  await f.saveCandidate();
  await assert.rejects(f.svc.generate(id), /template_not_admitted/);
  f.candidate.status = "human_confirmed";
  await f.saveCandidate();
  await writeFile(f.pdfPath, Buffer.concat([f.original, Buffer.from("modified")]));
  await assert.rejects(f.svc.generate(id), /template_source_mismatch/);
  await writeFile(f.pdfPath, f.original);
  f.candidate.fragments[0].grids[0].artifactId = "b".repeat(36);
  await f.saveCandidate();
  await assert.rejects(f.svc.generate(id), /template_fragment_mismatch/);
});

function checkReopen(input: object, checkRanges = false) {
  const check = new PythonRunner({ directory: join(import.meta.dirname, "../../fixtures/python"),
    scripts: { verify: "template_reopen.py" } });
  return check.run("verify", { ...input, checkRanges,
    writer: join(process.cwd(), "apps/template-agent/python/template_xlsx.py") });
}

test("回读器识别文字、合并冲突，失败运行保留实际产物和终态报告", async t => {
  const f = await fixture(t);
  const originalRun = PythonRunner.prototype.run;
  t.mock.method(PythonRunner.prototype, "run", async function (this: PythonRunner, ...args: Parameters<PythonRunner["run"]>) {
    const response = await originalRun.call(this, ...args);
    if (args[0] !== "generate") return response;
    assert.deepEqual(response.data.errors, []);
    const actual = await checkReopen(args[1]);
    assert.match(String(actual.data.overlap), /Overlapping cells/);
    assert.match(String(actual.data.errors), /Wrong value/);
    assert.match(String(actual.data.errors), /Print area or paper/);
    return { ...response, data: { ...response.data, errors: actual.data.errors } };
  });
  const result = await f.svc.generate(id);
  assert.equal(result.report.status, "failed");
  assert.ok((await stat(join(result.folder, "template.xlsx"))).size > 0);
  assert.match(await runTemplate(f.svc, "/template show " + result.report.runId, new AbortController().signal), /Wrong value/);
});

test("CLI 按已有会话路由显示准入及结果，不消耗模型调用", async t => {
  const f = await fixture(t);
  const agent = createTemplateSession("mock", { EDAGENT_TEMPLATE_ADMISSION: f.config, EDAGENT_WORKSPACE_DIR: f.root });
  const input = new PassThrough(), output = new PassThrough();
  let log = "";
  const waitFor = async (pattern: RegExp) => {
    for (let n = 0; n < 300 && !pattern.test(log); n++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.match(log, pattern);
  };
  output.on("data", chunk => { log += chunk.toString(); });
  const closed = runCli(agent, input, output);
  try {
    input.write("/template list\n");
    await waitFor(/准入核验通过/);
    input.write("/template generate " + id + "\n");
    await waitFor(/制模 [a-f0-9-]+ passed/);
    const [, runId] = /制模 ([a-f0-9-]+) passed/u.exec(log)!;
    input.write("/template structure " + runId + "\n");
    await waitFor(/行 × .* 列/);
    assert.equal(agent.session.snapshot().usage.modelRequests, 0);
  } finally { input.end("/exit\n"); await closed; }
});
