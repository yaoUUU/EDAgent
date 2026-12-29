import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import type { PiModelProvider } from "#pi-adapter";
import { createInventoryTasks, createModelConfiguration } from "#template-config";

const sourceSha = "db57ab50a4f3408fbc0985f513686155d67d04babb76e25c49838a121dbdcfec";
const samples = [
  { pages: [47, 48], localBaseline: { tokens: 58992, modelRequests: 6, toolCalls: 13, durationMs: 28859 },
    taskBaseline: { tokens: 85376, modelRequests: 9, toolCalls: 17, durationMs: 43127 } },
  { pages: [153, 154], localBaseline: { tokens: 66214, modelRequests: 7, toolCalls: 12, durationMs: 24889 },
    taskBaseline: { tokens: 82891, modelRequests: 10, toolCalls: 16, durationMs: 44382, includesResume: true } },
];

for (const { pages: [startPage, endPage], localBaseline, taskBaseline } of samples) {
  test("Qwen4-Max 两相邻编目批次 · 物理页 " + startPage + "–" + endPage, async t => {
    const { source, sanitize, modelTimeoutMs, bailianThinking } = createModelConfiguration(undefined, process.env, true);
    assert.equal(source.model.id, "qwen4-max");
    assert.equal(bailianThinking, false);
    const lab = resolve(process.env.EDAGENT_LAB_DIR?.trim() || "../EDAgent-Lab");
    await mkdir(".runtime", { recursive: true });
    const directory = await mkdtemp(resolve(".runtime/inventory-task-live-"));
    await mkdir(join(directory, "input"));
    const pdf = join(directory, "input/1197.pdf");
    await copyFile(join(lab, "experiments/EXP-002-DB33-1197/source/1197.pdf"), pdf);
    assert.equal(createHash("sha256").update(await readFile(pdf)).digest("hex"), sourceSha);
    const rejected = new Map<string, { args: unknown; error: string }>();
    const observed: PiModelProvider = { ...source, streamFn(model, context, options) {
      for (const message of context.messages) {
        if (message.role !== "toolResult" || message.toolName !== "submit_inventory_draft" || !message.isError ||
            rejected.has(message.toolCallId)) continue;
        const call = context.messages.flatMap(m => m.role === "assistant" ? m.content : [])
          .find(block => block.type === "toolCall" && block.id === message.toolCallId);
        const content = message.content[0];
        if (call?.type !== "toolCall" || content?.type !== "text") continue;
        let error: string;
        try { ({ error } = JSON.parse(content.text)); }
        catch { continue; }
        rejected.set(message.toolCallId, { error, args: JSON.parse(JSON.stringify(call.arguments,
          (_, value: unknown) => typeof value === "string" ? sanitize(value) : value)) });
      }
      return source.streamFn(model, context, options);
    } };
    const tasks = createInventoryTasks({ directory, model: observed, sanitize, modelTimeoutMs, thinking: bailianThinking });
    const task = await tasks.start("1197.pdf", { range: { startPage, endPage }, maxPagesPerBatch: 1,
      budget: { task: { tokens: 160_000, modelRequests: 24, toolCalls: 36 },
        batch: { tokens: 75_000, modelRequests: 10, toolCalls: 16 } } });
    const output = tasks.output(task.taskId)!;
    if (rejected.size) await writeFile(join(directory, "rejected-submissions.json"), JSON.stringify([...rejected.values()], null, 2));
    t.diagnostic(JSON.stringify({ directory: output.directory, status: task.status, error: task.error, localBaseline, taskBaseline,
      usage: output.execution.usage, usageCoverage: output.execution.usageCoverage, modelRequests: output.execution.modelRequests,
      toolCalls: output.execution.toolCalls, durationMs: output.execution.durationMs,
      batches: task.batches.map(b => ({ pages: b.pages, attempts: b.attempts })),
      tables: output.inventory.tables.map((row: { tableNumber: string; physicalPages: number[]; category: string;
        shouldCreateTemplate: string; contextPages: number[] }) =>
        [row.tableNumber, row.physicalPages, row.category, row.shouldCreateTemplate, row.contextPages]),
      relations: output.inventory.relations.map((r: { outcome: string }) => r.outcome) }));
    assert.equal(task.status, "completed");
    assert.equal(output.execution.usageCoverage.totalTokens, output.execution.modelRequests);
    assert.deepEqual(output.coverage.completedPages, [startPage, endPage]);
    assert.equal(task.batches.length, 2);
    assert.deepEqual(task.batches[1].attempts[0].boundarySources, [
      { physicalPage: startPage, draft: task.batches[0].attempts[0].draft },
    ]);
    if (startPage === 47) {
      assert.ok(output.inventory.relations.some((r: { outcome: string; proposals: { support?: unknown }[] }) =>
        r.outcome === "merge" && r.proposals.some(p => p.support)));
      assert.ok(output.inventory.tables.some((table: { tableNumber: string; category: string; shouldCreateTemplate: string;
        physicalPages: number[] }) => table.tableNumber === "5.2.5" && table.category === "engineering_record" &&
          table.shouldCreateTemplate === "yes" && table.physicalPages.join() === "47,48"));
      assert.ok(output.inventory.tables.some((table: { tableNumber: string; category: string; physicalPages: number[] }) =>
        table.tableNumber === "5.3.4" && table.category === "parameter_standard" && table.physicalPages.join() === "48"));
    } else {
      assert.ok(output.inventory.tables.some((table: { tableNumber: string; category: string; shouldCreateTemplate: string;
        contextPages: number[] }) => table.tableNumber === "10.2.5" && table.category === "parameter_standard" &&
        table.shouldCreateTemplate === "no" && table.contextPages.includes(153)));
      assert.ok(output.inventory.tables.some((table: { tableNumber: string; category: string; shouldCreateTemplate: string }) =>
        table.tableNumber === "10.2.6" && table.category === "engineering_record" && table.shouldCreateTemplate === "yes"));
      assert.ok(output.inventory.evidence.some((e: { candidateId: string; cellId: string }) =>
        e.candidateId === "p154-t0" && e.cellId === "c73"));
      assert.ok(output.reviews.some((r: { reasonCode: string }) => r.reasonCode === "grid_needs_review"));
    }
  });
}
