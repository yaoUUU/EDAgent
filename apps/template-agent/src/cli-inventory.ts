import type { CliAgent } from "./cli-commands.js";
import type { TaskStartOptions } from "./inventory/tasks.js";
import type { InventoryTask } from "./inventory/task-model.js";

export const inventoryHelp = [
  "/inventory start <PDF 文件名> [--pages 起页-止页] [--batch-pages 页数] [--tokens 总数]",
  "/inventory resume <任务ID> [--batch 批次ID] [--tokens 总数]",
  "/inventory status <任务ID> 查看进度、失败和未完成批次",
  "/inventory show <任务ID> 查看清单及待复核事项的本地路径",
  "/inventory reviews <任务ID> 查看待复核事项",
].join("\n");

function invalid(): never { throw new Error("invalid_inventory_command"); }

export function inventoryCommand(text: string) {
  const match = /^\/inventory\s+(start|resume|status|show|reviews)\s+(.+)$/u.exec(text);
  if (!match) return invalid();
  const [, action, tail] = match;
  const [target, ...flags] = tail.split(/\s+--/u);
  const opts: TaskStartOptions = {};
  const seen = new Set<string>();
  for (const flag of flags) {
    const [name, value, ...extra] = flag.trim().split(/\s+/u);
    if (!value || extra.length || seen.has(name)) invalid();
    seen.add(name);
    if (name === "tokens" && (action === "start" || action === "resume") && /^\d+$/.test(value))
      opts.budget = { task: { tokens: Number(value) } };
    else if (name === "batch-pages" && action === "start" && /^[1-6]$/.test(value))
      opts.maxPagesPerBatch = Number(value);
    else if (name === "batch" && action === "resume" && /^(?:repair-\d+-)?(?:batch|boundary)-\d+$/.test(value))
      opts.batchId = value;
    else if (name === "pages" && action === "start") {
      const range = /^(\d+)-(\d+)$/u.exec(value) ?? invalid();
      opts.range = { startPage: Number(range[1]), endPage: Number(range[2]) };
    } else invalid();
  }
  return { action, target: target.trim(), opts };
}

export function taskSummary(task: InventoryTask) {
  const { startPage, endPage } = task.source.range;
  const completed = task.batches.filter(b => b.acceptedAttempt !== undefined).length;
  const pages = task.status !== "running" && task.pageProgress;
  return "编目任务 " + task.taskId + " " + task.status + (task.error ? " (" + task.error + ")" : "") +
    "\n" + task.source.name + " 物理页 " + startPage + "–" + endPage + " / " + task.source.pageCount +
    "\n已扫描 " + task.scannedPages.length + " 页，扫描失败 " + task.failedPages.length + " 页，批次 " +
    completed + "/" + task.batches.length + "。" + (pages ? " 已编目 " + pages.completedPages.length +
      " 页，未完成 " + pages.incompletePages.length + " 页。" : "");
}

export function inspectInventory(tasks: NonNullable<CliAgent["inventoryTasks"]>, action: string, id: string) {
  const task = tasks.status(id);
  if (action === "status") {
    const pending = task.batches.filter(b => b.acceptedAttempt === undefined).map(b => {
      const attempt = b.attempts.at(-1);
      return b.id + " 页 " + b.pages.join("、") + " " + (attempt?.status ?? "pending") +
        (attempt?.error ? " (" + attempt.error + ")" : "");
    });
    const failed = task.failedPages.length ? ["扫描失败物理页 " + task.failedPages.join("、")] : [];
    return [taskSummary(task), ...failed, ...pending].join("\n");
  }
  const result = tasks.output(id);
  if (!result) return taskSummary(task) + "\n汇总产物尚未生成。";
  if (action === "reviews") return [taskSummary(task), ...result.reviews.map((item: {
    reviewId: string; reasonCode: string; description: string; physicalPages: number[];
  }) => [item.reviewId, item.reasonCode, item.physicalPages.join("、"), item.description].join(" "))].join("\n");
  return [taskSummary(task),
    "已编目 " + result.coverage.completedPages.length + " 页，未完成 " + result.coverage.incompletePages.length +
    " 页，逻辑表 " + result.inventory.tables.length + " 项，待复核 " + result.reviews.length + " 项。",
    "本地结果 " + result.directory,
    "manifest.json · inventory.json · review-items.json · coverage-report.json · execution-report.json"].join("\n");
}
