import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { evaluate, type Approval } from "./evaluate.js";
import { isBox, isSha256, json, pagesIn, readPinned, sha256, sortedPages, unique, type Reference } from "./model.js";
import { samples, sources } from "./plan.js";
import { checkReferencePath, readPrediction, requireDigest } from "./read-prediction.js";
import { summarizeReports, writeReport, type Report } from "./report.js";

const manifestPath = fileURLToPath(new URL("../reference/benchmark-manifest.json", import.meta.url));
type SourceId = keyof typeof sources;
type Manifest = { schemaVersion: 1; version: string; references: Record<SourceId, { file: string; sha256: string }>;
  samples: typeof samples };

export async function loadReference(path: string, source: SourceId) {
  const data = await readFile(path);
  const manifest: Manifest = JSON.parse(data.toString("utf8"));
  const entry = manifest.references[source];
  checkReferencePath(entry.file);
  const reference = await readPinned<Reference>(join(dirname(path), entry.file), entry.sha256);
  if (reference.schemaVersion !== 1 || manifest.schemaVersion !== 1 || reference.version !== manifest.version ||
      JSON.stringify(manifest.samples) !== JSON.stringify(samples) ||
      reference.source.sha256 !== sources[source].sha256 || reference.source.number !== sources[source].number ||
      reference.pages.length !== reference.source.pageCount ||
      reference.pages.some((page, i) => page.physicalPage !== i + 1) ||
      unique(reference.tables.map(row => row.id)).length !== reference.tables.length ||
      reference.tables.some(t => !t.fragments.length || !t.physicalPages.includes(t.titlePage) ||
        t.fragments.some(f => !t.physicalPages.includes(f.physicalPage) || f.boundingBox !== null && !isBox(f.boundingBox))) ||
      unique(reference.tables.flatMap(t => t.fragments.map(f => f.id))).length !==
        reference.tables.reduce((n, t) => n + t.fragments.length, 0))
    throw new Error("参考集版本、范围或源资料不一致");
  return { manifest, manifestSha256: sha256(data), reference, referenceSha256: entry.sha256 };
}

async function approvalsFrom(path: string | undefined): Promise<Approval[]> {
  if (!path) return [];
  const content: { schemaVersion: number; approvals: Approval[] } = JSON.parse(await readFile(path, "utf8"));
  if (content.schemaVersion !== 1 || !Array.isArray(content.approvals) || content.approvals.some(a =>
    ![a.referenceId, a.tableId, a.reviewer, a.basis].every(value => typeof value === "string" && value.trim()) ||
    !Array.isArray(a.reviewedItemIds) || a.reviewedItemIds.some(id => typeof id !== "string" || !id.trim()) ||
    !isSha256(a.referenceSha256) || !isSha256(a.resultSha256) || !Number.isFinite(Date.parse(a.reviewedAt))))
    throw new Error("人工确认文件格式不符");
  const keys = unique(content.approvals.map(a => [a.referenceId, a.tableId, a.resultSha256, a.referenceSha256].join("/")));
  if (keys.length !== content.approvals.length) throw new Error("人工确认记录重复");
  return content.approvals;
}

async function one(source: SourceId, path: string, directory: string, digest: string, artifacts: string,
  pdf: string, out: string, approvals: Approval[], sampleId?: string) {
  const { manifest, manifestSha256, reference, referenceSha256 } = await loadReference(path, source);
  const prediction = await readPrediction(directory, artifacts, pdf, reference.source, requireDigest(digest));
  const sample = sampleId && manifest.samples.find(s => s.id === sampleId && s.source === source);
  if (sampleId && !sample) throw new Error("固定抽样 ID 与标准不符");
  const scope = sortedPages(sample ? pagesIn(sample) : prediction.coverage.requested);
  if (sample && prediction.coverage.requested.some(p => !scope.includes(p))) throw new Error("任务请求页超出固定样本");
  const report = evaluate(reference, referenceSha256, prediction, scope, approvals);
  await writeReport(out, report);
  return { report, manifestSha256 };
}

export async function latestTaskResult(workspace: string) {
  const taskRoot = join(workspace, "inventory-tasks");
  const directories = (await readdir(taskRoot, { withFileTypes: true })).filter(d => d.isDirectory() && /^[a-f0-9]{32}$/u.test(d.name));
  if (directories.length !== 1) throw new Error("样本工作区需要恰好一个任务检查点 " + workspace);
  const directory = join(taskRoot, directories[0].name);
  const { task, sha256: digest } = JSON.parse(await readFile(join(directory, "task.json"), "utf8"));
  if (digest !== sha256(JSON.stringify(task, null, 2)) || task.taskId !== directories[0].name ||
      !/^result-[a-f0-9-]{36}$/u.test(task.output?.directory ?? "") || !isSha256(task.output?.manifestSha256))
    throw new Error("任务检查点或结果收据无效 " + workspace);
  return { directory: join(directory, task.output.directory), digest: task.output.manifestSha256 as string };
}

async function main() {
  const { values: args } = parseArgs({ options: {
    source: { type: "string" }, sample: { type: "string" }, result: { type: "string" },
    "result-sha256": { type: "string" }, artifacts: { type: "string" }, pdf: { type: "string" },
    out: { type: "string" }, "reference-manifest": { type: "string" }, approvals: { type: "string" },
    suite: { type: "string" }, help: { type: "boolean" },
  } });
  if (args.help) {
    console.log("inventory:benchmark --source 1197|1192 --result <产物目录> --result-sha256 <摘要> --artifacts <取证目录> --pdf <原稿> --out <新目录> [--sample <固定范围>] [--approvals <人工记录>]");
    console.log("inventory:benchmark --suite <含五个样本工作区的目录> --out <新目录> [--approvals <人工记录>]");
    return;
  }
  if (!args.out) throw new Error("请提供 --out 新目录");
  const approvals = await approvalsFrom(args.approvals);
  const path = args["reference-manifest"] ?? manifestPath;
  const out = resolve(args.out);
  if (!args.suite) {
    if ((args.source !== "1197" && args.source !== "1192") || !args.result || !args["result-sha256"] || !args.artifacts || !args.pdf)
      throw new Error("请提供标准、结果目录、结果清单摘要、取证目录及 PDF。用 --help 查看参数。");
    await one(args.source, path, resolve(args.result), args["result-sha256"], resolve(args.artifacts), resolve(args.pdf),
      out, approvals, args.sample);
    console.log(out);
    return;
  }
  const root = resolve(args.suite);
  const { manifest, manifestSha256 } = await loadReference(path, "1197");
  const inputs = await Promise.all(manifest.samples.map(async sample => {
    const workspace = join(root, sample.id);
    const latest = await latestTaskResult(workspace);
    return { sample, workspace, latest };
  }));
  await mkdir(out);
  const reports: { sampleId: string; report: Report; resultDirectory: string }[] = [];
  for (const { sample, workspace, latest } of inputs) {
    const { report } = await one(sample.source, path, latest.directory, latest.digest, join(workspace, "artifacts"),
      join(workspace, "input", sample.source + ".pdf"), join(out, sample.id), approvals, sample.id);
    reports.push({ sampleId: sample.id, report, resultDirectory: latest.directory });
  }
  const performance = Object.fromEntries(Object.entries(sources).map(([id, source]) => [id, summarizeReports(
    reports.filter(row => row.report.source.sha256 === source.sha256).map(row => row.report))]));
  const list = reports.flatMap(({ sampleId, report }) => report.templateCandidates.map(candidate => ({
    ...candidate, sampleId, resultSha256: report.resultSha256, referenceSha256: report.referenceSha256,
  })));
  const headline = "# P0.7.4 固定样本编目评估\n\n" + reports.map(({ sampleId, report }) => {
    const coverage = report.metrics.coverage;
    return `- [${sampleId}](${sampleId}/evaluation-report.md) 任务状态 ${report.execution.status}，完成页 ${coverage.completedPages.length}/${report.physicalPages.length}，${report.execution.usage?.totalTokens ?? "未取得"} Token。`;
  }).join("\n") + "\n\n[汇总数据](suite-summary.json) · [待制模清单](template-candidates.json)\n";
  await Promise.all([
    writeFile(join(out, "evaluation-report.md"), headline, { flag: "wx" }),
    writeFile(join(out, "suite-summary.json"), json({ schemaVersion: 1, manifestSha256,
      samples: reports.map(({ sampleId, report, resultDirectory }) => ({ sampleId, resultDirectory,
        resultSha256: report.resultSha256, metrics: report.metrics, execution: report.execution })),
      performance, execution: summarizeReports(reports.map(row => row.report)).execution }), { flag: "wx" }),
    writeFile(join(out, "template-candidates.json"), json({ schemaVersion: 1, manifestSha256, candidates: list }), { flag: "wx" }),
  ]);
  console.log(out);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  });
}
