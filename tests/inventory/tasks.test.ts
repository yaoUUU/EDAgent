import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { createInventoryTasks, createTemplateSession, planBatches } from "#template-config";
import { runCli } from "#template-cli";
import { workspace } from "../fixtures/workspace.js";
import { pdf } from "../pdf/fixtures.js";
import { taskModel } from "./task-fixture.js";

const grid = (heading: string, cell: string, broken?: boolean) => ({
  text: heading, grids: 1, commands: "BT /F 7 Tf 40 684 Td (" + cell + ") Tj ET", broken,
});
const bytes = () => pdf(grid("Table R7 Quality Record", "Project"), grid("Table R7 Limits", "Value"), "Explanatory notes");
async function setup(t: TestContext, contents = bytes()) {
  const { root: directory, input, names } = await workspace(t);
  const path = join(input, names[0]);
  await writeFile(path, contents);
  const service = (model = taskModel()) => createInventoryTasks({ directory, model, sanitize: s => s });
  return { directory, name: names[0], path, service };
}

test("规划覆盖普通、零候选、高密度分片和扫描失败页，保留边界上下文", () => {
  const pages = [0, 2, 17, 1, 0, 2, 1].map((count, index) => {
    const physicalPage = index + 1;
    return { physicalPage, status: physicalPage === 5 ? "failed" as const : "completed" as const, warnings: [],
      candidateTables: Array.from({ length: count }, (_, candidateIndex) => ({
        physicalPage, candidateIndex, candidateId: "p" + physicalPage + "-t" + candidateIndex, boundingBox: [0, 0, 1, 1], cellCount: 1,
      })) };
  });
  const plan = planBatches(pages);
  assert.deepEqual([...new Set(plan.flatMap(b => b.primaryPages))], [1, 2, 3, 4, 6, 7]);
  assert.deepEqual(plan.flatMap(b => b.primaryCandidates), pages.flatMap(p => p.candidateTables.map(c => c.candidateId)));
  assert.ok(plan.every(b => b.pages.length <= 6 && b.candidates.length <= 8));
  assert.ok(plan.some(b => b.kind === "boundary" && b.pages.join() === "2,3"));
  assert.equal(plan.filter(b => b.primaryPages.join() === "3").length, 3);
  assert.deepEqual(planBatches(pages), plan);
});

test("同一高密度页用两份 V3 草稿覆盖九个不同候选", async t => {
  const commands = Array.from({ length: 9 }, (_, index) => "BT /F 7 Tf " +
    (40 + index % 5 * 110) + " " + (684 - Math.floor(index / 5) * 54) + " Td (Value) Tj ET").join("\n");
  const { name, service } = await setup(t, pdf({ text: "Dense page", grids: 9, commands }));
  const tasks = service();
  const task = await tasks.start(name);
  assert.equal(task.status, "completed");
  assert.deepEqual(task.batches.map(batch => batch.candidates.length), [8, 1]);
  const output = tasks.output(task.taskId)!;
  assert.deepEqual(output.coverage.completedPages, [1]);
  assert.equal(output.inventory.fragments.length, 9);
  assert.ok(output.inventory.fragments.every((fragment: { assignmentStatus: string }) => fragment.assignmentStatus === "assigned"));
});

test("跨批次明确续表，去重片段与引文，同号独立表保留", async t => {
  const { name, service } = await setup(t, pdf(grid("Table R7 Quality Record", "Project"),
    grid("Continuation", "Signature"), "Explanatory notes", grid("Table R7 Limits", "Value")));
  const tasks = service(taskModel({ propose(draft, batch) {
    for (const table of draft.tables) {
      const id = table.fragments[0].candidateId;
      if (id === "p1-t0") Object.assign(table, { tableNumber: "R7", title: "Quality Record" });
      if (id === "p4-t0") Object.assign(table, { tableNumber: "R7", title: "Limits" });
    }
    if (batch.pages.join() === "1,2") {
      const [first, second] = draft.tables;
      const [a, b] = [first.fragments[0], second.fragments[0]];
      first.fragments.push(b);
      first.continuationType = "untitled";
      draft.tables = [first];
      draft.links = [{ from: a.candidateId, to: b.candidateId, outcome: "merge",
        support: { reason: "合成夹具的记录和签署续页。", refs: [a, b].map(f => f.candidateId + ":" + f.cellId) } }];
    }
  } }));
  const task = await tasks.start(name, { maxPagesPerBatch: 1 });
  assert.equal(task.status, "completed", JSON.stringify(task.batches));
  assert.equal(task.batches[1].attempts[0].toolCounts?.get_pdf_page, 1);
  assert.equal(task.batches[1].attempts[0].toolCounts?.extract_pdf_grid, 1);
  assert.equal(task.batches[1].attempts[0].toolCounts?.get_pdf_grid, 1);
  assert.deepEqual(task.batches[1].attempts[0].boundarySources, [{ physicalPage: 1, draft: task.batches[0].attempts[0].draft }]);
  const view = tasks.output(task.taskId)!;
  assert.deepEqual(view.coverage.completedPages, [1, 2, 3, 4]);
  assert.deepEqual(view.coverage.noCandidateCheckedPages, [3]);
  assert.equal(view.inventory.fragments.length, 3);
  assert.equal(view.inventory.tables.length, 2);
  const [first, second] = view.inventory.tables;
  assert.equal(first.tableNumber, "R7");
  assert.equal(second.tableNumber, "R7");
  assert.deepEqual(first.physicalPages, [1, 2]);
  assert.deepEqual(second.physicalPages, [4]);
  assert.equal(first.continuationType, "untitled");
  assert.equal(second.continuationType, "none");
  assert.ok(view.reviews.some((r: { reasonCode: string }) => r.reasonCode === "task_number_conflict"));
  const duplicated = view.inventory.fragments.find((f: { candidateId: string }) => f.candidateId === "p1-t0");
  assert.equal(duplicated.draftArtifactIds.length, 2);
  assert.equal(duplicated.gridArtifactIds.length, 1);
  const relation = view.inventory.relations[0];
  assert.equal(relation.outcome, "merge");
  for (const ref of relation.proposals[0].support.evidenceRefs) {
    const evidence = view.inventory.evidence.find((e: { evidenceId: string }) => e.evidenceId === ref);
    assert.ok(evidence.citations.some((c: { draftArtifactId?: string; localEvidenceId?: string }) =>
      c.draftArtifactId && c.localEvidenceId));
  }
  assert.ok(view.inventory.evidence.some((e: { evidenceType: string; citations: { draftArtifactId?: string }[] }) =>
    e.evidenceType === "cell" && new Set(e.citations.map(c => c.draftArtifactId)).size === 2));
});

test("已读整页的零候选边界用原文尾段取证，校验分离题名", async t => {
  const { name, service } = await setup(t, pdf({ text: "Background notes",
    commands: "BT /F 10 Tf 36 65 Td (Table R7 Limits) Tj ET" }, grid("Measurements", "Value")));
  const tasks = service(taskModel({ propose(draft, batch) {
    if (!batch.primaryPages.includes(2)) return;
    assert.ok(batch.boundary?.[0].checkedNoCandidate);
    Object.assign(draft.tables[0], { tableNumber: "R7", title: "Limits", titlePage: 1 });
  } }));
  const task = await tasks.start(name, { maxPagesPerBatch: 1 });
  assert.equal(task.status, "completed");
  const output = tasks.output(task.taskId)!;
  assert.deepEqual(output.coverage.noCandidateCheckedPages, [1]);
  assert.deepEqual(output.inventory.tables[0].contextPages, [1]);
  assert.equal(task.batches[1].attempts[0].toolCounts?.get_pdf_page, 1);
});

test("零候选页可继承覆盖，未展示的中段文字仍不能作为引文", async t => {
  const hidden = "Unique middle passage";
  const lines = Array.from({ length: 24 }, (_, i) => "Earlier checks and general notes " + i);
  lines[10] = hidden;
  const { name, service } = await setup(t, pdf(lines.join("\n"), grid("Measurements", "Value")));
  const tasks = service(taskModel({ expectedToolError: "evidence_mismatch", propose(draft, batch) {
    if (!batch.primaryPages.includes(2)) return;
    assert.ok(batch.boundary?.[0].checkedNoCandidate);
    assert.ok(!JSON.stringify(batch.boundary).includes(hidden));
    draft.tables[0].context = { physicalPage: 1, quote: hidden };
  } }));
  const task = await tasks.start(name, { maxPagesPerBatch: 1 });
  assert.equal(task.status, "partial");
  assert.equal(task.batches[1].attempts[0].toolErrors.evidence_mismatch, 1);
  assert.equal(task.batches[1].attempts[0].draft, undefined);
  assert.deepEqual(tasks.output(task.taskId)!.coverage.completedPages, [1]);
});

test("保留边界正反证及跨批次语义冲突", async t => {
  const { name, service } = await setup(t);
  const tasks = service(taskModel({ propose(draft, batch) {
    const first = draft.tables[0];
    if (batch.pages.join() === "1") first.category = "engineering_record";
    if (batch.pages.join() !== "1,2") return;
    first.category = "parameter_standard";
    const a = first.fragments[0], b = draft.tables[1].fragments[0];
    const refs = [a, b].map(f => f.candidateId + ":" + f.cellId);
    first.fragments.push(b);
    first.continuationType = "untitled";
    draft.tables = [first];
    draft.links = [{ from: a.candidateId, to: b.candidateId, outcome: "merge",
      support: { reason: "表体结构对照", refs }, against: { reason: "同号但题名冲突", refs } }];
  } }));
  const task = await tasks.start(name, { maxPagesPerBatch: 1 });
  assert.equal(task.status, "completed");
  const out = tasks.output(task.taskId)!;
  assert.equal(out.inventory.tables.length, 2);
  assert.ok(out.inventory.tables.every((t: { continuationType: string }) => t.continuationType === "none"));
  const relation = out.inventory.relations[0];
  assert.equal(relation.outcome, "unresolved");
  assert.ok(relation.proposals[0].support && relation.proposals[0].against);
  assert.ok(out.reviews.some((r: { reasonCode: string }) => r.reasonCode === "cross_batch_merge_conflict"));
  assert.ok(out.reviews.some((r: { reasonCode: string }) => r.reasonCode === "cross_batch_field_conflict"));
});

test("失败批次独立处理，已完成草稿幂等复用", async t => {
  const { name, service } = await setup(t);
  const tasks = service(taskModel({ fail: batch => batch.primaryPages.includes(1) }));
  const partial = await tasks.start(name, { maxPagesPerBatch: 1 });
  assert.equal(partial.status, "partial");
  assert.equal(partial.batches[0].attempts[0].error, "model_error");
  assert.equal(partial.batches.filter(b => b.acceptedAttempt !== undefined).length, 2);
  const resumed = await service().resume(partial.taskId);
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.batches[0].attempts.length, 2);
  assert.deepEqual(resumed.batches.slice(1), partial.batches.slice(1));
  const again = await service(taskModel({ fail: () => true })).resume(partial.taskId);
  assert.deepEqual(again, resumed);
});

test("取消会中止 Pi，重新启动后继续未完成批次", async t => {
  const { name, service } = await setup(t);
  const controller = new AbortController();
  const tasks = service(taskModel({ onRequest: input => {
    if (input.primaryPages.includes(2)) controller.abort();
  } }));
  const cancelled = await tasks.start(name, { maxPagesPerBatch: 1, signal: controller.signal });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.batches[0].acceptedAttempt, 0);
  assert.equal(cancelled.batches[1].attempts[0].status, "cancelled");
  assert.equal(cancelled.batches[2].attempts.length, 0);
  const completed = await service().resume(cancelled.taskId);
  assert.equal(completed.status, "completed");
  assert.equal(completed.batches[0].attempts.length, 1);
});

test("进程中断留下运行中批次，下一进程从检查点恢复", async t => {
  const { name, service, directory } = await setup(t);
  const worker = fileURLToPath(new URL("./task-worker.js", import.meta.url));
  let id: string | undefined;
  await promisify(execFile)(process.execPath, [worker, directory, name], { windowsHide: true }).then(() => {
    assert.fail("fixture process should exit during the second batch");
  }, error => {
    assert.equal(error.code, 17, error.stderr);
    id = error.stdout.trim();
  });
  assert.ok(id);
  const prior = service().status(id);
  assert.equal(prior.status, "running");
  assert.equal(prior.batches[0].acceptedAttempt, 0);
  const recovered = await service().resume(id);
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.batches[1].attempts[0].error, "process_interrupted");
  assert.equal(recovered.batches[1].attempts[1].status, "completed");
});

test("Token 耗尽按部分结果落盘，提高任务总预算后恢复", async t => {
  const { name, service } = await setup(t);
  const tasks = service(taskModel({ tokens: 10 }));
  const partial = await tasks.start(name, { maxPagesPerBatch: 1, budget: { task: { tokens: 45 } } });
  assert.equal(partial.status, "partial");
  assert.equal(partial.batches[0].acceptedAttempt, 0);
  assert.equal(partial.batches[1].attempts[0].error, "budget_exhausted");
  assert.equal(partial.batches[2].attempts.length, 0);
  const resume = await tasks.resume(partial.taskId, { budget: { task: { tokens: 500 } } });
  assert.equal(resume.status, "completed");
  assert.equal(resume.batches[0].attempts.length, 1);
});

test("源内容变化拒绝恢复，扫描失败页保留统计", async t => {
  const { name, path, service } = await setup(t, pdf("Good", grid("Record", "Project", true), "Also good"));
  const tasks = service();
  const task = await tasks.start(name);
  assert.equal(task.status, "partial");
  assert.deepEqual(task.failedPages, [2]);
  assert.deepEqual(tasks.output(task.taskId)!.coverage.incompletePages, [2]);
  const retry = await tasks.resume(task.taskId);
  assert.equal(retry.status, "partial");
  assert.equal(retry.scanRetryError, "scan_pages_still_failed");
  assert.equal(retry.scan?.artifactId, task.scan?.artifactId);
  assert.deepEqual(retry.batches, task.batches);
  await writeFile(path, pdf("Different", "Changed", "Source"));
  await assert.rejects(service().resume(task.taskId), { code: "stale_reference" });
  assert.equal(service().status(task.taskId).status, "partial");
});

test("CLI 文件名含空格，接受范围并可查询产物和复核事项", async t => {
  const { name, service } = await setup(t);
  const input = new PassThrough(), output = new PassThrough();
  let transcript = "";
  output.on("data", data => { transcript += data.toString(); });
  const done = runCli({ ...createTemplateSession("mock", {}), inventoryTasks: service() }, input, output);
  t.after(() => { input.end(); return done; });
  input.write("/inventory start " + name + " --pages 1-2 --batch-pages 1\n");
  const deadline = Date.now() + 10000;
  while (!/编目任务 [a-f0-9]{32} completed/u.test(transcript) && Date.now() < deadline) await delay(20);
  const id = /编目任务 ([a-f0-9]{32}) completed/u.exec(transcript)?.[1];
  assert.ok(id, transcript);
  input.write("/inventory status " + id + "\n/inventory show " + id + "\n/inventory reviews " + id + "\n");
  assert.match(transcript, /物理页 1–2 \/ 3/u);
  assert.match(transcript, /coverage-report\.json/u);
  assert.match(transcript, /boundary_unresolved/u);
  input.write("/exit\n");
  await done;
});

test("汇总、草稿、网格和扫描篡改分别被发现", async t => {
  const { name, directory, service } = await setup(t);
  const tasks = service();
  const task = await tasks.start(name, { maxPagesPerBatch: 1 });
  assert.equal(task.status, "completed");
  const out = tasks.output(task.taskId)!;
  await writeFile(join(out.directory, "inventory.json"), "{}");
  assert.throws(() => tasks.output(task.taskId), /task_output_invalid/);
  const regenerated = await tasks.resume(task.taskId);
  assert.equal(regenerated.status, "completed");
  assert.deepEqual(regenerated.batches, task.batches);
  const local = task.batches[0].attempts[0].draft!.artifactId;
  await writeFile(join(directory, "artifacts", local, "review-items.json"), "[]");
  const repaired = await tasks.resume(task.taskId);
  assert.equal(repaired.status, "completed");
  assert.equal(repaired.batches[0].attempts[0].error, "artifact_invalid");
  const replacement = repaired.batches[0].attempts[1].draft!.artifactId;
  const draft = JSON.parse(await readFile(join(directory, "artifacts", replacement, "inventory.json"), "utf8"));
  const grid = draft.fragments[0].gridArtifactId;
  await writeFile(join(directory, "artifacts", grid, "grid.json"), "{}");
  const recovered = await tasks.resume(task.taskId);
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.batches[0].attempts[1].error, "artifact_invalid");
  const page = join(directory, "artifacts", task.scan!.artifactId, "pages", "0001.json");
  const original = await readFile(page);
  await writeFile(page, "{}");
  const failed = await tasks.resume(task.taskId);
  assert.equal(failed.status, "failed");
  assert.deepEqual(tasks.output(task.taskId)!.coverage.completedPages, []);
  await writeFile(page, original);
  assert.equal((await tasks.resume(task.taskId)).status, "completed");
});
