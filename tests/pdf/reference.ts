import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { ToolData } from "#contracts";
import { createWorkspace } from "#template-config";

const lab = resolve(process.env.EDAGENT_LAB_DIR?.trim() || "../EDAgent-Lab");
const tag = "exp-002.4";
const first = "experiments/EXP-001-DB33-1192";
const second = "experiments/EXP-002-DB33-1197";
const run = promisify(execFile);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const samples = [
  { base: first, name: "DB33-T1192-2020.pdf", focus: [9],
    hash: "8d27a7c966a290a1cc9ba0ed034b42d8f3be66e7a9c012958da8c96cc6de8c8f" },
  { base: second, name: "1197.pdf", focus: [19, 23, 153, 154, 155],
    hash: "db57ab50a4f3408fbc0985f513686155d67d04babb76e25c49838a121dbdcfec" },
];

interface LabPage {
  page: number;
  size: number[];
  text: string;
  has_text: boolean;
  edges: number;
  tables: { box: number[]; count: number }[];
}
interface LabScan { sha256: string; total: number; pages: LabPage[] }
interface Page {
  physicalPage: number;
  width: number;
  height: number;
  status: string;
  text: string;
  hasText: boolean;
  edgeCount: number;
  candidateTableCount: number;
  candidateTables: { boundingBox: number[]; cellCount: number }[];
  warnings: string[];
}

async function baseline(path: string) {
  const { stdout } = await run("git", ["--no-replace-objects", "-C", lab, "cat-file", "blob", tag + ":" + path],
    { encoding: "buffer", windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

// EXP-001 archived the full text and the p.9 grid, but no full scan.json.
// Replay the verified, unmodified Lab CLI on the test copy for the other geometry.
async function replay1192(root: string, pdf: string, hash: string): Promise<LabScan> {
  const script = await baseline("tools/forms.py");
  assert.equal(sha(script), "5cdaa544af401968076e80a67a692ea356641e9e727a70654dccb8040ee15fcd");
  await writeFile(join(root, "forms.py"), script, { flag: "wx" });
  const python = resolve(process.env.EDAGENT_PYTHON_EXECUTABLE?.trim() ||
    (process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python"));
  await run(python, ["-I", "-B", "-X", "utf8", "forms.py", "scan", pdf, "--sha256", hash, "-o", "lab.json"],
    { cwd: root, timeout: 120000, windowsHide: true, env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } });
  const scan: LabScan = JSON.parse(await readFile(join(root, "lab.json"), "utf8"));
  const history = (await baseline(first + "/intermediate/text.txt")).toString("utf8").replaceAll("\r\n", "\n");
  const texts = history.split(/^===\n/m).slice(1);
  assert.equal(texts.length, scan.total);
  for (const [index, text] of texts.entries()) {
    const number = index + 1;
    assert.equal(text.split("\n", 1)[0], String(number));
    const archived = text.slice(text.indexOf("\n") + 1).replace(/\n$/, "");
    assert.ok(scan.pages[index].text === archived, `Lab 重放与 EXP-001 第 ${number} 页历史文字不符`);
  }
  const grid: LabScan = JSON.parse((await baseline(second +
    "/EXP-002.4/checks/probes-final/pdf/1192-3.0.1-body-grid.json")).toString("utf8"));
  assert.equal(grid.sha256, hash);
  assert.equal(grid.total, scan.total);
  const archived = grid.pages[0];
  assert.equal(archived.page, 9);
  assert.deepEqual(scan.pages[8], { page: 9, size: archived.size, edges: archived.edges,
    text: archived.text, has_text: archived.has_text, tables: archived.tables.map(({ box, count }) => ({ box, count })) });
  return scan;
}

function compare(p: Page, ref: LabPage) {
  const changed: string[] = [];
  const close = (a: number[], b: number[]) =>
    a.length === b.length && a.every((n, i) => Math.abs(n - b[i]) <= 1e-6);
  if (p.status !== "completed") changed.push(p.status, ...p.warnings);
  if (p.physicalPage !== ref.page) changed.push("physicalPage");
  if (!close([p.width, p.height], ref.size)) changed.push("size");
  if (p.text !== ref.text || p.hasText !== ref.has_text) changed.push("text");
  if (p.edgeCount !== ref.edges) changed.push(`edges ${ref.edges} → ${p.edgeCount}`);
  if (p.candidateTableCount !== ref.tables.length || p.candidateTables.length !== ref.tables.length)
    changed.push(`candidates ${ref.tables.length} → ${p.candidateTableCount}`);
  for (const [index, expected] of ref.tables.entries()) {
    const actual = p.candidateTables[index];
    if (actual && (!close(actual.boundingBox, expected.box) || actual.cellCount !== expected.count))
      changed.push(`#${index} ${expected.box}/${expected.count} → ${actual.boundingBox}/${actual.cellCount}`);
  }
  return changed;
}

for (const { base, name, hash, focus } of samples) test("Lab " + tag + " " + name, async t => {
  const source = join(lab, base, "source", name);
  assert.equal(sha(await readFile(source)), hash, "真实样本的 SHA-256 不一致：" + source);
  await mkdir(".runtime", { recursive: true });
  const root = await mkdtemp(resolve(".runtime/pdf-reference-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "input"));
  const pdf = join(root, "input", name);
  await copyFile(source, pdf);
  const ref: LabScan = base === first ? await replay1192(root, pdf, hash) :
    JSON.parse((await baseline(second + "/inventory/scan.json")).toString("utf8"));
  const total = ref.pages.reduce((n, p) => n + p.tables.length, 0);
  assert.equal(ref.sha256, hash);
  assert.equal(ref.pages.length, ref.total);
  assert.deepEqual([ref.total, total], base === first ? [49, 30] : [201, 213]);

  const { registry } = createWorkspace(root, 20, text => text);
  const ctx = { sessionId: randomUUID(), runId: randomUUID(), signal: new AbortController().signal };
  async function call(tool: string, args: ToolData) {
    const result = await registry.execute(tool, args, { ...ctx, toolCallId: randomUUID() });
    assert.ok(result.ok, tool + " " + (result.ok ? "" : result.error));
    return result.data;
  }
  const list = await call("list_workspace_files", { extension: "pdf" });
  assert.ok(Array.isArray(list.files) && list.files.length === 1);
  const fileId = list.files[0].fileId;
  const info = await call("inspect_pdf", { fileId });
  assert.equal(info.sourceSha256, hash);
  assert.equal(info.pageCount, ref.total);
  const scan = await call("scan_pdf", { fileId });
  assert.equal(scan.sourceSha256, hash);
  assert.equal(scan.pageCount, ref.total);
  const summary = scan.summary as ToolData;
  t.diagnostic(JSON.stringify({ source, hash, summary, baseline: base === first ?
    "历史全文和第 9 页 grid，其他几何由 exp-002.4 scan 重放" : "历史 inventory/scan.json" }));
  const differences: string[] = [];
  for (const [i, reference] of ref.pages.entries()) {
    const page = i + 1;
    assert.equal(reference.page, page);
    const path = join(root, "artifacts", String(scan.artifactId), "pages", String(page).padStart(4, "0") + ".json");
    const p: Page = JSON.parse(await readFile(path, "utf8"));
    const changes = compare(p, reference);
    if (changes.length) differences.push(`物理页 ${page}：${changes.join(", ")}`);
    if (focus.includes(page) && p.status === "completed") {
      const actual = await call("get_pdf_page", { artifactId: scan.artifactId, page });
      assert.equal(actual.physicalPage, page);
      assert.ok(typeof actual.text === "string" && actual.text.length > 0 && p.text.startsWith(actual.text));
      assert.deepEqual(actual.candidateTables, p.candidateTables);
      t.diagnostic(JSON.stringify({ page, size: [p.width, p.height], textLength: p.text.length,
        titles: p.text.split("\n").filter(s => /^表\s*\d/.test(s)), candidates: p.candidateTables, warnings: p.warnings }));
    }
  }
  assert.deepEqual(differences, [], "逐页差异（Lab → EDAgent）\n" + differences.join("\n"));
  assert.equal(scan.status, "completed");
  assert.equal(summary.scannedPages, ref.total);
  assert.equal(summary.failedPages, 0);
  assert.equal(summary.pagesWithText, ref.pages.filter(p => p.has_text).length);
  assert.equal(summary.pagesWithCandidates, ref.pages.filter(p => p.tables.length > 0).length);
  assert.equal(summary.candidateTableCount, total);
});
