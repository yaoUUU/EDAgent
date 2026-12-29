import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { createInventoryTasks } from "#template-config";
import { taskModel } from "./task-fixture.js";

test("DB33/T 1197 全 201 页，真实 PDF 和网格 + Pi 确定性离线 Mock", async t => {
  const lab = resolve(process.env.EDAGENT_LAB_DIR?.trim() || "../EDAgent-Lab");
  await mkdir(".runtime", { recursive: true });
  const directory = await mkdtemp(resolve(".runtime/inventory-task-reference-"));
  const input = join(directory, "input");
  await mkdir(input);
  const pdf = join(input, "1197.pdf");
  await copyFile(join(lab, "experiments/EXP-002-DB33-1197/source/1197.pdf"), pdf);
  const digest = async () => createHash("sha256").update(await readFile(pdf)).digest("hex");
  const sha = "db57ab50a4f3408fbc0985f513686155d67d04babb76e25c49838a121dbdcfec";
  assert.equal(await digest(), sha);
  const tools = (fail = false) => createInventoryTasks({ directory, sanitize: s => s,
    model: taskModel({ fail: batch => fail && batch.primaryPages.includes(48) }) });
  const fixture = tools(true);
  const partial = await fixture.start("1197.pdf");
  const initial = fixture.output(partial.taskId)!;
  t.diagnostic(JSON.stringify({ taskId: partial.taskId, status: partial.status, initial: initial.directory,
    failures: partial.batches.filter(b => b.acceptedAttempt === undefined).map(b => [b.id, b.attempts.at(-1)?.error]),
    unresolvedPages: initial.coverage.incompletePages }));
  assert.equal(partial.status, "partial");
  assert.equal(partial.source.pageCount, 201);
  assert.equal(initial.coverage.scannedPages.length, 201);
  assert.equal(initial.inventory.fragments.length, 213);
  const failed = partial.batches.find(batch => batch.primaryPages.includes(48))!;
  assert.equal(failed.attempts[0].error, "model_error");
  assert.ok(failed.primaryPages.some(page => initial.coverage.incompletePages.includes(page)));
  const recovered = tools();
  const final = await recovered.resume(partial.taskId);
  const output = recovered.output(final.taskId)!;
  t.diagnostic(JSON.stringify({ directory: output.directory, scan: final.scan?.artifactId,
    planBatches: final.batches.length, checkedPages: output.coverage.checkedPages.length,
    completedPages: output.coverage.completedPages.length, withGridEvidence: output.coverage.gridEvidencePages.length,
    noCandidateCheckedPages: output.coverage.noCandidateCheckedPages.length, fragments: output.inventory.fragments.length,
    reviews: output.reviews.length, modelRequests: output.execution.modelRequests, toolCalls: output.execution.toolCalls,
    milliseconds: output.execution.durationMs,
    failures: final.batches.filter(b => b.acceptedAttempt === undefined).map(b => [b.id, b.attempts.at(-1)?.error]),
    unresolvedPages: output.coverage.incompletePages }));
  assert.equal(final.status, "completed");
  assert.equal(final.scan?.artifactId, partial.scan?.artifactId);
  assert.equal(output.coverage.completedPages.length, 201);
  assert.equal(output.coverage.humanConfirmedPages.length, 0);
  assert.equal(output.inventory.fragments.length, 213);
  assert.ok(output.inventory.fragments.every((f: { gridArtifactIds: string[] }) => f.gridArtifactIds.length > 0));
  assert.equal(output.execution.usage.totalTokens, undefined);
  for (const batch of partial.batches.filter(b => b.acceptedAttempt !== undefined)) {
    assert.deepEqual(final.batches.find(b => b.id === batch.id)?.attempts, batch.attempts);
  }
  assert.equal(await digest(), sha);
});
