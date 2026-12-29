import { createHash } from "node:crypto";
import { COPYFILE_EXCL } from "node:constants";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInventoryTasks, createModelConfiguration, skills } from "#template-config";
import { liveBudget, liveModel, samples, sources } from "./plan.js";

async function main() {
  const [sampleId, directoryArg, resumeId, batchId, ...extra] = process.argv.slice(2);
  const sample = samples.find(item => item.id === sampleId);
  if (!sample || !directoryArg || extra.length)
    throw new Error("用法 inventory:benchmark:live <固定样本 ID> <新工作目录> [续跑任务 ID] [批次 ID]");
  const directory = resolve(directoryArg);
  const lab = resolve(process.env.EDAGENT_LAB_DIR?.trim() || "../EDAgent-Lab");
  const input = sources[sample.source];
  const filename = sample.source + ".pdf";
  const destination = join(directory, "input", filename);
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const env: NodeJS.ProcessEnv = { ...process.env, EDAGENT_MODEL: liveModel.model, EDAGENT_BAILIAN_THINKING: String(liveModel.thinking),
    EDAGENT_TIMEOUT_MS: "120000" };
  const { source, sanitize, modelTimeoutMs, bailianThinking } = createModelConfiguration(liveModel.provider, env, true);
  const budget = liveBudget(sample.endPage - sample.startPage + 1);
  const skill = skills.find(item => item.name === "engineering-form-inventory");
  if (!skill || skill.version !== "1.3.0" ||
      skill.sourceHash !== "a10b6076cdc63c4b099c05eae34c67c55a90133d92748293fa1cf837fc045b4f")
    throw new Error("编目 Skill 与固定方案不一致");
  if (!resumeId) {
    await mkdir(directory);
    await mkdir(join(directory, "input"));
    await copyFile(join(lab, input.path), destination, COPYFILE_EXCL);
  }
  if (hash(await readFile(destination)) !== input.sha256) throw new Error("输入 PDF 摘要不符");
  const tasks = createInventoryTasks({ directory, model: source, sanitize, modelTimeoutMs,
    thinking: bailianThinking, executable: env.EDAGENT_PYTHON_EXECUTABLE });
  const range = { startPage: sample.startPage, endPage: sample.endPage };
  const seal = JSON.stringify({ sample, pdfSha256: input.sha256, model: liveModel, modelTimeoutMs,
    skill: { version: skill.version, sha256: skill.sourceHash }, budget }, null, 2);
  const sealPath = join(directory, "run-plan.json");
  if (resumeId) {
    if (await readFile(sealPath, "utf8") !== seal) throw new Error("续跑方案与首次执行不一致");
    const previous = tasks.status(resumeId);
    if (previous.source.sha256 !== input.sha256 || previous.source.range.startPage !== range.startPage ||
        previous.source.range.endPage !== range.endPage) throw new Error("续跑任务范围不符");
  } else {
    await writeFile(sealPath, seal, { flag: "wx" });
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  const options = { signal: controller.signal, onProgress: (event: object) => console.log(JSON.stringify(event)) };
  try {
    const task = resumeId ? await tasks.resume(resumeId, { ...options, batchId })
      : await tasks.start(filename, { ...options, range, budget, maxPagesPerBatch: sample.batchPages });
    const result = tasks.output(task.taskId);
    console.log(JSON.stringify({ taskId: task.taskId, directory: result?.directory, status: task.status,
      error: task.error, usage: result?.execution.usage, usageCoverage: result?.execution.usageCoverage,
      modelRequests: result?.execution.modelRequests, toolCalls: result?.execution.toolCalls, durationMs: task.durationMs }));
    if (task.status !== "completed") process.exitCode = 1;
  } finally {
    process.off("SIGINT", stop);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error && "code" in error ? String(error.code)
    : error instanceof Error ? error.message : "benchmark_run_failed");
  process.exitCode = 1;
});
