import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { detection, rate, type evaluate } from "./evaluate.js";
import { json } from "./model.js";

export type Report = ReturnType<typeof evaluate>;
type Rate = ReturnType<typeof rate>;
const metric = (r: Rate) => `${r.numerator}/${r.denominator}${r.value === null ? "（不适用）" : "（" + (r.value * 100).toFixed(1) + "%）"}`;
const usage = (value: number | undefined) => value ?? "未取得";

function csv(headers: string[], rows: unknown[][]) {
  const escape = (value: unknown) => {
    const text = typeof value === "object" && value !== null ? JSON.stringify(value) : String(value ?? "");
    const safe = /^[=+@\-\t\r]/u.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  return "\uFEFF" + [headers, ...rows].map(row => row.map(escape).join(",")).join("\r\n") + "\r\n";
}

export async function writeReport(directory: string, report: Report) {
  await mkdir(directory);
  const { metrics: m, execution: x } = report;
  const labels: Record<string, string> = { tableNumber: "表号", title: "题名", fillingCode: "填写编号",
    titlePage: "题名位置", printedPage: "印刷页" };
  const comparisons = report.comparisons.map(c => [c.referenceId, c.historicalRow, c.physicalPages, c.status, c.tableNumber,
    c.title, c.fillingCode, c.category, c.shouldCreateTemplate, c.tableId, c.overlappingTables, c.predictedNumber,
    c.predictedTitle, c.predictedFillingCode, c.predictedPlaceholder, c.predictedCategory, c.predictedDecision,
    c.expectedFragments, c.matchedFragments, c.identityFields]);
  for (const t of report.unmatchedPredictions) comparisons.push([undefined, undefined, t.physicalPages, "extra_or_unresolved_prediction",
    undefined, undefined, undefined, undefined, undefined, t.tableId, t.overlappingReferenceIds ?? [], t.tableNumber,
    t.title, t.fillingCode, t.codePlaceholder, t.category, t.shouldCreateTemplate, [], t.fragmentIds,
    { tableNumber: null, title: null, fillingCode: null, titlePage: null, printedPage: null }]);
  const markdown = [
    "# 工程规范编目评估", "",
    `标准 ${report.source.number}《${report.source.name}》，物理页 ${report.physicalPages.join("、")}。`,
    `原稿 SHA-256 \`${report.source.sha256}\`。`,
    `参考版本 ${report.referenceVersion}，参考 SHA-256 \`${report.referenceSha256}\`，结果 SHA-256 \`${report.resultSha256}\`。`,
    "参考标签来自历史清单，当前逐表人工核验数为 0。指标为历史对照结果。", "",
    "| 指标 | 结果 |", "| --- | --- |",
    ...[["候选检出", m.candidates], ["逻辑表识别", m.logicalTables], ["制模建议", m.templateRecommendation]].flatMap(([label, scores]) => {
      const score = scores as typeof m.candidates;
      return [`| ${label}精确率 / 召回率 / F1 | ${metric(score.precision)} / ${metric(score.recall)} / ${metric(score.f1)} |`];
    }),
    `| 分类准确率 | ${metric(m.classification.accuracy)} |`,
    `| 正确归并 / 有效证据支持的归并 / 续表类型 | ${metric(m.crossPage.mergeAccuracy)} / ${metric(m.crossPage.evidencedAccuracy)} / ${metric(m.crossPage.continuationTypeAccuracy)} |`,
    `| 错误拆分 / 错误合并 | ${m.crossPage.splits} / ${m.crossPage.merges} |`,
    ...Object.entries(m.identity).map(([label, r]) => `| ${labels[label]}正确率 | ${metric(r)} |`),
    `| 原稿证据有效率 / 表级证据完整率 | ${metric(m.evidence.validity)} / ${metric(m.evidence.completeTableEvidence)} |`,
    `| 未完成页 | ${m.coverage.incompletePages.join("、") || "0"} |`,
    `| 未归属候选 | ${m.coverage.unassignedCandidates.length} |`,
    `| unknown / undecided / 待复核 | ${metric(m.unresolved.unknown)} / ${metric(m.unresolved.undecided)} / ${metric(m.unresolved.pendingReview)} |`,
    `| 参考逻辑表无精确匹配 / 未决候选 | ${metric(m.unresolved.referenceTablesWithoutExactMatch)} / ${metric(m.unresolved.ambiguousReferenceCandidates)} |`,
    "", "## 运行统计", "",
    `状态 ${x.status}。模型 ${x.model ? [x.model.provider, x.model.model, "thinking=" + x.model.thinking].join(" / ") : "未提供"}。`,
    `累计 Token ${usage(x.usage?.totalTokens)}（有计量的请求 ${usage(x.usageCoverage?.totalTokens)} / ${usage(x.modelRequests)}），模型请求 ${usage(x.modelRequests)}，工具调用 ${usage(x.toolCalls)}，任务耗时 ${usage(x.durationMs)} ms。`,
    "", "| 批次 | 物理页 | 尝试 | 状态 | Token | 耗时 ms | 错误 |",
    "| --- | --- | ---: | --- | ---: | ---: | --- |",
    ...(x.batches ?? []).flatMap(b => b.attempts.map((a, i) =>
      `| ${b.id} | ${b.pages.join("、")} | ${i + 1} | ${a.status} | ${usage(a.usage?.totalTokens)} | ${a.durationMs} | ${a.error ?? ""} |`)),
    "", "详细分类混淆矩阵、候选匹配和原稿对照见 [JSON 报告](evaluation-report.json) 与 [逐表对照](table-comparison.csv)。",
    "执行和数据差异见 [错误分析](error-analysis.csv)，准入记录见 [待制模清单](template-candidates.json)。",
    "评分和人工核验方法见项目 P0.7.4 阶段文档。", "",
  ].join("\n");
  const files = {
    "evaluation-report.json": json(report),
    "evaluation-report.md": markdown,
    "table-comparison.csv": csv(["参考ID", "历史CSV行", "物理页", "匹配状态", "原表号", "参考题名", "参考填写编号",
      "参考分类", "参考制模建议", "预测ID", "相交项", "预测表号", "预测题名", "预测填写编号", "预测占位符", "预测分类",
      "预测制模建议", "参考片段", "匹配片段", "准确性"], comparisons),
    "error-analysis.csv": csv(["错误或待核类型", "说明", "物理页", "参考ID", "预测ID"],
      report.errors.map(e => [e.kind, e.detail, e.physicalPages, e.referenceId, e.tableId])),
    "template-candidates.json": json({ schemaVersion: 1, referenceVersion: report.referenceVersion,
      referenceSha256: report.referenceSha256, resultSha256: report.resultSha256, candidates: report.templateCandidates }),
  };
  await Promise.all(Object.entries(files).map(([name, content]) => writeFile(join(directory, name), content, { flag: "wx" })));
}

export function summarizeReports(reports: Report[]) {
  const scores = reports.map(r => r.metrics);
  const addRates = (items: Rate[]) => rate(items.reduce((n, item) => n + item.numerator, 0),
    items.reduce((n, item) => n + item.denominator, 0));
  const combine = (items: ReturnType<typeof detection>[]) => detection(
    items.reduce((n, item) => n + item.truePositive, 0),
    items.reduce((n, item) => n + item.precision.denominator, 0),
    items.reduce((n, item) => n + item.recall.denominator, 0));
  const statistics = (measure: (x: Report["execution"]) => number | undefined) => {
    const found = reports.flatMap(r => measure(r.execution) ?? []);
    return { value: found.length ? found.reduce((a, b) => a + b, 0) : null, reportedRuns: found.length, runs: reports.length };
  };
  const confusionMatrix: Record<string, Record<string, number>> = {};
  for (const score of scores) for (const [expected, row] of Object.entries(score.classification.confusionMatrix)) {
    const target = confusionMatrix[expected] ??= {};
    for (const [actual, count] of Object.entries(row)) target[actual] = (target[actual] ?? 0) + count;
  }
  return {
    pages: reports.reduce((n, r) => n + r.physicalPages.length, 0),
    coverage: scores.map(r => r.coverage),
    candidates: combine(scores.map(m => m.candidates)), logicalTables: combine(scores.map(m => m.logicalTables)),
    classification: { accuracy: addRates(scores.map(m => m.classification.accuracy)), confusionMatrix },
    templateRecommendation: combine(scores.map(m => m.templateRecommendation)),
    crossPage: { mergeAccuracy: addRates(scores.map(m => m.crossPage.mergeAccuracy)),
      evidencedAccuracy: addRates(scores.map(m => m.crossPage.evidencedAccuracy)),
      continuationTypeAccuracy: addRates(scores.map(m => m.crossPage.continuationTypeAccuracy)),
      splits: scores.reduce((sum, m) => sum + m.crossPage.splits, 0), merges: scores.reduce((sum, m) => sum + m.crossPage.merges, 0) },
    identity: Object.fromEntries(Object.keys(scores[0]?.identity ?? {}).map(key =>
      [key, addRates(scores.map(m => m.identity[key]))])),
    evidence: { validity: addRates(scores.map(m => m.evidence.validity)),
      completeTableEvidence: addRates(scores.map(m => m.evidence.completeTableEvidence)) },
    unresolved: Object.fromEntries(Object.entries(scores[0]?.unresolved ?? {}).map(([key]) =>
      [key, addRates(scores.map(m => m.unresolved[key as keyof typeof m.unresolved]))])),
    execution: { totalTokens: statistics(x => x.usage?.totalTokens), cacheReadTokens: statistics(x => x.usage?.cacheReadTokens),
      inputTokens: statistics(x => x.usage?.inputTokens), outputTokens: statistics(x => x.usage?.outputTokens),
      meteredRequests: statistics(x => x.usageCoverage?.totalTokens), modelRequests: statistics(x => x.modelRequests),
      toolCalls: statistics(x => x.toolCalls), cumulativeTaskDurationMs: statistics(x => x.durationMs),
      attempts: reports.flatMap(r => r.execution.batches ?? []).flatMap(b => b.attempts).reduce<Record<string, number>>((counts, a) => {
        counts[a.status] = (counts[a.status] ?? 0) + 1;
        return counts;
      }, {}) },
  };
}
