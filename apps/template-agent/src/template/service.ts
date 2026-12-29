import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { PythonError, PythonRunner } from "@edagent/python-runner";
import { createAdmission, checkedBytes, requireTemplate } from "./admission.js";
import type { ReconstructionPlan, TemplateDocument } from "./model.js";

const runIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const outputFiles = { structure: "structure.json", workbook: "template.xlsx", comparison: "comparison.html" };

export interface TemplateResult {
  schemaVersion: 1;
  runId: string;
  logicalTableId: string;
  physicalPages: number[];
  durationMs: number;
  pythonDurationMs: number;
  modelCalls: 0;
  inputTokens: 0;
  outputTokens: 0;
  status: "passed" | "failed" | "cancelled";
  errors: string[];
  counts: Record<string, number>;
  files: Partial<typeof outputFiles>;
}

interface TemplateRunView { report: TemplateResult; folder: string; structure?: TemplateDocument }

export function createTemplateService(options: { directory: string; admission?: string; executable?: string }) {
  const admission = createAdmission(options.admission);
  const runner = new PythonRunner({ directory: resolve(import.meta.dirname, "../../python"),
    scripts: { generate: "template_run.py" }, executable: options.executable, stdoutBytes: 2 * 1024 * 1024 });
  const root = resolve(options.directory, "template-runs");

  function checkDir(path: string) {
    const stat = lstatSync(path);
    requireTemplate(stat.isDirectory() && !stat.isSymbolicLink() && !relative(path, realpathSync.native(path)),
      "template_output_path_invalid");
  }
  function runPath(runId: string) {
    requireTemplate(runIdPattern.test(runId), "template_invalid_run_id");
    const path = join(root, runId);
    checkDir(path);
    return path;
  }

  async function generate(logicalTableId: string, plan: ReconstructionPlan = {}, signal?: AbortSignal): Promise<TemplateRunView> {
    const start = performance.now();
    const authorized = await admission.read(logicalTableId, signal);
    signal?.throwIfAborted();
    mkdirSync(root, { recursive: true });
    checkDir(root);
    const runId = randomUUID();
    const folder = join(root, runId);
    mkdirSync(folder, { mode: 0o700 });
    checkDir(folder);
    const inputPath = join(folder, "evidence-input.json");
    const { source, table, item, fragments } = authorized;
    const physicalPages = [...new Set([...item.physicalPages, ...fragments.flatMap(f => f.lines.map(l => l.physicalPage))])]
      .sort((a, b) => a - b);
    const tableIdentity = { logicalTableId, predictionId: table.tableId,
      physicalPages,
      printedPages: item.printedPages.map(p => ({ physicalPage: p.physicalPage, verified: p.verified })),
      title: table.title ?? null, tableNumber: table.tableNumber ?? null,
      fillingCode: table.fillingCode ?? null, codePlaceholder: table.codePlaceholder ?? null };
    const errors: string[] = [];
    let counts: Record<string, number> = {};
    let pythonDurationMs = 0;
    let written = false;
    try {
      await writeFile(inputPath, JSON.stringify({ source, table: tableIdentity, admission: authorized.admission,
        fragments, evidence: item.evidence, plan }), { flag: "wx", mode: 0o600 });
      written = true;
      const { data, durationMs } = await runner.run("generate", { folder, pdfPath: authorized.pdfPath },
        { signal, timeoutMs: 60000 });
      pythonDurationMs = durationMs;
      requireTemplate(Array.isArray(data.errors) && data.errors.every(e => typeof e === "string") &&
        typeof data.counts === "object" && data.counts !== null && Object.values(data.counts).every(Number.isSafeInteger),
      "template_runner_protocol");
      errors.push(...data.errors);
      counts = data.counts as Record<string, number>;
      await authorized.verifyPdf();
    } catch (e) {
      if (e instanceof PythonError) pythonDurationMs = e.durationMs;
      errors.push(e instanceof Error ? e.message.slice(0, 500) : "template_generation_failed");
    } finally {
      if (written) await unlink(inputPath).catch(() => { errors.push("template_input_cleanup_failed"); });
    }
    checkDir(folder);
    const files = Object.fromEntries(Object.entries(outputFiles).filter(([, file]) => existsSync(join(folder, file))));
    if (!errors.length && Object.keys(files).length !== Object.keys(outputFiles).length)
      errors.push("template_output_incomplete");
    const status = signal?.aborted ? "cancelled" : errors.length ? "failed" : "passed";
    if (status === "cancelled" && !errors.length) errors.push("cancelled");
    const report: TemplateResult = { schemaVersion: 1, runId, logicalTableId,
      physicalPages: tableIdentity.physicalPages, status, errors, counts, files,
      durationMs: Math.round(performance.now() - start), pythonDurationMs, modelCalls: 0, inputTokens: 0, outputTokens: 0 };
    const stagedReport = join(folder, ".validation.tmp");
    await writeFile(stagedReport, JSON.stringify(report, null, 2), { flag: "wx", mode: 0o600 });
    checkDir(folder);
    renameSync(stagedReport, join(folder, "validation.json"));
    return { report, folder };
  }

  async function show(runId: string, includeStructure = false): Promise<TemplateRunView> {
    const folder = runPath(runId);
    const report = JSON.parse((await checkedBytes(join(folder, "validation.json"))).toString("utf8")) as TemplateResult;
    requireTemplate(report.schemaVersion === 1 && report.runId === runId, "template_result_invalid");
    const structure = includeStructure && report.files.structure ?
      JSON.parse((await checkedBytes(join(folder, outputFiles.structure))).toString("utf8")) as TemplateDocument : undefined;
    return { folder, report, structure };
  }

  return { generate, show, read: admission.read, list: admission.list };
}

export type TemplateService = ReturnType<typeof createTemplateService>;
