import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolData } from "#contracts";
import { createWorkspace } from "#template-config";
import { workspace } from "../fixtures/workspace.js";
import { blankPdf, encryptedPdf, heavyPdf, pdf } from "./fixtures.js";

async function sample(t: TestContext, bytes: Buffer, options: { oversized?: boolean; noPdf?: boolean } = {}) {
  const { root, input, names } = await workspace(t);
  const path = join(input, names[0]);
  await writeFile(path, bytes);
  if (options.oversized) await truncate(path, 256 * 1024 * 1024 + 1);
  let executable: string | undefined;
  if (options.noPdf) {
    const bin = process.platform === "win32" ? "Scripts/python.exe" : "bin/python";
    const python = process.env.EDAGENT_PYTHON_EXECUTABLE?.trim() || join(".venv", bin);
    const target = join(root, "empty");
    execFileSync(python, ["-I", "-B", "-m", "venv", "--without-pip", target], {
      windowsHide: true, stdio: "pipe", timeout: 15000,
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
    });
    executable = join(target, bin);
  }
  const { registry } = createWorkspace(root, 20, s => s, executable);
  const sessionId = randomUUID();
  const run = (name: string, args: ToolData) => registry.execute(name, args, {
    sessionId, runId: randomUUID(), toolCallId: randomUUID(), signal: new AbortController().signal,
  });
  async function success(name: string, args: ToolData) {
    const result = await run(name, args);
    assert.ok(result.ok, JSON.stringify(result));
    return result.data;
  }
  const { files } = await success("list_workspace_files", { extension: "pdf" });
  assert.ok(Array.isArray(files));
  assert.equal(files[0].name, names[0]);
  const fileId: string = files[0].fileId;
  return { root, fileId, fileName: names[0], registry, run, success,
    inspect: () => success("inspect_pdf", { fileId }),
    scan: (range: ToolData = {}) => success("scan_pdf", { fileId, ...range }),
    page: (artifactId: unknown, page: number, range: ToolData = {}) =>
      success("get_pdf_page", { artifactId, page, ...range }),
  };
}

test("inspect_pdf reads the page tree and source digest without asserting content validity", async t => {
  const bytes = pdf("工程验收记录");
  const { fileId, fileName, inspect } = await sample(t, bytes);
  const info = await inspect();
  assert.equal(info.fileId, fileId);
  assert.equal(info.fileName, fileName);
  assert.equal(info.extension, "pdf");
  assert.equal(info.sourceSha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(info.sizeBytes, bytes.length);
  assert.equal(info.parserName, "pdfplumber");
  assert.equal(info.parserVersion, "0.11.9");
  assert.equal(info.pageCount, 1);
  assert.deepEqual(info.firstPageSize, [612, 792]);
  assert.equal(info.encrypted, false);
  assert.equal(info.hasPdfHeader, true);
  assert.equal(info.canOpen, true);
  assert.equal(info.hasParseError, false);
  assert.equal(info.errorCode, null);
  assert.equal(info.allPagesParsed, false);
  assert.doesNotMatch(JSON.stringify(info), /工程验收记录/);
});

for (const [kind, bytes, header, error] of [
  ["empty", Buffer.alloc(0), false, "pdf_empty"],
  ["plain text", Buffer.from("renamed text"), false, "pdf_invalid"],
  ["bad structure", Buffer.from("%PDF-1.7\nnot a document"), true, "pdf_invalid"],
  ["password required", encryptedPdf(), true, "pdf_password_required"],
] as const) test(`inspect_pdf distinguishes ${kind} from readable PDFs`, async t => {
  const { inspect, run, fileId } = await sample(t, bytes);
  const info = await inspect();
  assert.equal(info.extension, "pdf");
  assert.equal(info.hasPdfHeader, header);
  assert.equal(info.canOpen, false);
  assert.equal(info.hasParseError, true);
  assert.equal(info.errorCode, error);
  assert.equal(info.allPagesParsed, false);
  assert.equal(info.sourceSha256, createHash("sha256").update(bytes).digest("hex"));
  if (kind === "password required") assert.equal(info.encrypted, true);
  assert.deepEqual(await run("scan_pdf", { fileId }), { ok: false, error });
});

test("PDF tools enforce existing source authorization and byte limits", async t => {
  const { run, fileId } = await sample(t, pdf("oversized"), { oversized: true });
  for (const tool of ["inspect_pdf", "scan_pdf"]) {
    assert.deepEqual(await run(tool, { fileId }), { ok: false, error: "file_too_large" });
    assert.deepEqual(await run(tool, { fileId: randomUUID() }), { ok: false, error: "stale_reference" });
    assert.deepEqual(await run(tool, { fileId, path: "../" }), { ok: false, error: "invalid_arguments" });
  }
});

test("a document above the page cap cannot produce a successful inspection or subset scan", async t => {
  const { fileId, run, root, inspect } = await sample(t, blankPdf(5001));
  assert.equal((await inspect()).errorCode, "pdf_limit");
  assert.deepEqual(await run("scan_pdf", { fileId, endPage: 1 }), { ok: false, error: "pdf_limit" });
  assert.deepEqual(await readdir(join(root, "artifacts")), []);
});

test("a clean --without-pip venv reports missing PDF support and preserves all four older tools", async t => {
  const { run, success, fileId } = await sample(t, pdf("hello"), { noPdf: true });
  for (const name of ["inspect_pdf", "scan_pdf"])
    assert.deepEqual(await run(name, { fileId }), { ok: false, error: "pdf_dependency_missing" });
  assert.equal((await success("get_document_info", { fileId })).readable, true);
  assert.equal((await success("inspect_document", { fileId })).hasPdfHeader, true);
  const task = await success("create_template_task", { sourceFileId: fileId, requestedTableCount: 1 });
  assert.equal(task.status, "pending");
});

test("full scan persists ordered pages, text, blank cells, rotation and verified totals", async t => {
  const bytes = pdf("工程验收记录", "", { text: "Title", grids: 2 }, { grids: 1, rotate: 90 });
  const { root, fileId, fileName, inspect, scan, page } = await sample(t, bytes);
  assert.equal((await inspect()).pageCount, 4);
  const result = await scan();
  const { artifactId, summary } = result;
  assert.equal(result.status, "completed");
  assert.equal(result.pageCount, 4);
  assert.ok(typeof artifactId === "string");
  assert.doesNotMatch(JSON.stringify(result), /工程验收记录|Title/);
  const dir = join(root, "artifacts", artifactId);
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  assert.ok(manifest.schemaVersion && manifest.algorithmVersion && Number.isFinite(Date.parse(manifest.createdAt)));
  assert.equal(manifest.artifactId, artifactId);
  assert.equal(manifest.sourceFileId, fileId);
  assert.equal(manifest.sourceFileName, fileName);
  assert.equal(manifest.sourceSha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(manifest.sourceSha256, result.sourceSha256);
  assert.equal(manifest.sourceSizeBytes, bytes.length);
  assert.equal(manifest.parserName, "pdfplumber");
  assert.equal(manifest.parserVersion, "0.11.9");
  assert.equal(manifest.status, "completed");
  const counts = { pageCount: 4, requestedRange: { startPage: 1, endPage: 4 }, scannedPages: 4, failedPages: 0 };
  for (const [key, value] of Object.entries(counts)) assert.deepEqual(manifest[key], value);
  const disk = JSON.parse(await readFile(join(dir, "summary.json"), "utf8"));
  assert.deepEqual(summary, disk);
  assert.deepEqual(disk, { ...counts, pagesWithText: 2, pagesWithoutText: 2, candidateTableCount: 3,
    pagesWithCandidates: 2, warnings: disk.warnings });
  assert.equal(disk.warnings.no_text, 2);
  const paths = await readdir(join(dir, "pages"));
  assert.deepEqual(paths.sort(), ["0001.json", "0002.json", "0003.json", "0004.json"]);
  for (const [index, file] of paths.entries()) {
    const payload = await readFile(join(dir, "pages", file));
    assert.equal(manifest.pageSha256[file], createHash("sha256").update(payload).digest("hex"));
    const saved = JSON.parse(payload.toString("utf8"));
    assert.equal(saved.physicalPage, index + 1);
    assert.equal(saved.status, "completed");
    assert.equal(saved.candidateTableCount, saved.candidateTables.length);
  }
  const textOnly = await page(artifactId, 1);
  assert.equal(textOnly.text, "工程验收记录");
  assert.equal(textOnly.hasText, true);
  assert.equal(textOnly.edgeCount, 0);
  assert.ok(Array.isArray(textOnly.warnings) && textOnly.warnings.includes("no_edges"));
  const blank = await page(artifactId, 2);
  assert.equal(blank.text, "");
  assert.equal(blank.hasText, false);
  assert.deepEqual(blank.candidateTables, []);
  assert.ok(Array.isArray(blank.warnings) && blank.warnings.includes("no_text"));
  const grid = await page(artifactId, 3);
  assert.deepEqual([grid.width, grid.height, grid.edgeCount, grid.candidateTableCount], [612, 792, 12, 2]);
  const tables = grid.candidateTables;
  assert.ok(Array.isArray(tables));
  assert.equal(new Set(tables.map(c => c.candidateId)).size, 2);
  assert.deepEqual(tables.map(c => [c.physicalPage, c.candidateIndex, c.cellCount, c.boundingBox]), [
    [3, 0, 4, [36, 96, 116, 132]], [3, 1, 4, [146, 96, 226, 132]],
  ]);
  const rotated = await page(artifactId, 4);
  assert.deepEqual([rotated.width, rotated.height, rotated.rotation], [792, 612, 90]);
  assert.ok(Array.isArray(rotated.candidateTables));
  assert.deepEqual(rotated.candidateTables[0].boundingBox, [660, 36, 696, 116]);
});

test("candidate bounds use the physical top left even with a non-zero MediaBox origin", async t => {
  const { scan, page } = await sample(t, pdf({ origin: [5, 9], grids: 1 }));
  const { artifactId } = await scan();
  const { candidateTables, width, height } = await page(artifactId, 1);
  assert.deepEqual([width, height], [612, 792]);
  assert.ok(Array.isArray(candidateTables));
  assert.deepEqual(candidateTables[0].boundingBox, [31, 105, 111, 141]);
});

test("scan_pdf uses a bounded inclusive physical range and rejects malformed requests", async t => {
  const { scan, run, fileId, page } = await sample(t, pdf("first", "second", "third"));
  for (const args of [{ startPage: 0 }, { startPage: -1 }, { startPage: 1.2 }, { endPage: "3" },
    { endPage: 4 }, { startPage: 4 }, { startPage: 3, endPage: 2 }, { output: ".." }]) {
    assert.deepEqual(await run("scan_pdf", { fileId, ...args }), { ok: false, error: "invalid_arguments" });
  }
  const { artifactId, summary } = await scan({ startPage: 2, endPage: 2 });
  assert.deepEqual((summary as ToolData).requestedRange, { startPage: 2, endPage: 2 });
  assert.equal((summary as ToolData).scannedPages, 1);
  assert.equal((await page(artifactId, 2)).text, "second");
  for (const args of [{ page: 0 }, { page: "2" }, { page: 1 }, { page: 3 }, { page: 2, offset: -1 },
    { page: 2, limit: 4001 }, { page: 2, candidateLimit: 21 }, { page: 2, candidateOffset: -1 },
    { page: 2, offset: 7 }, { page: 2, candidateOffset: 1 }]) {
    assert.deepEqual(await run("get_pdf_page", { artifactId, ...args }), { ok: false, error: "invalid_arguments" });
  }
});

test("page tree mismatch never renumbers or publishes a missing page", async t => {
  const bytes = pdf("first", "second", "third");
  const replaced = Buffer.from(bytes.toString("ascii").replace("5 0 R 7 0 R 9 0 R", "5 0 R 5 0 R 9 0 R"));
  const { inspect, run, fileId, root } = await sample(t, replaced);
  assert.equal((await inspect()).errorCode, "pdf_invalid");
  assert.deepEqual(await run("scan_pdf", { fileId }), { ok: false, error: "pdf_invalid" });
  assert.deepEqual(await readdir(join(root, "artifacts")), []);
});

test("physical page and candidate units are points even when UserUnit differs", async t => {
  const { inspect, scan, page } = await sample(t, pdf({ grids: 1, unit: 2 }));
  assert.deepEqual((await inspect()).firstPageSize, [1224, 1584]);
  const grid = await page((await scan()).artifactId, 1);
  assert.deepEqual([grid.width, grid.height], [1224, 1584]);
  assert.ok(Array.isArray(grid.candidateTables));
  assert.deepEqual(grid.candidateTables[0].boundingBox, [72, 192, 232, 264]);
});

test("broken compressed content and excessive edge counts are explicit page failures", async t => {
  const { scan, page } = await sample(t, pdf({ text: "bad", broken: "flate" }, { grids: 1700 }, "ok"));
  const result = await scan();
  assert.equal(result.status, "partial");
  assert.equal((result.summary as ToolData).failedPages, 2);
  for (const [number, reason] of [[1, "page_parse_failed"], [2, "page_limit"]] as const) {
    const item = await page(result.artifactId, number);
    assert.equal(item.status, "failed");
    assert.deepEqual(item.warnings, [reason]);
    const summary = await page(result.artifactId, number, { mode: "summary" });
    assert.deepEqual(summary, { mode: "summary", artifactId: result.artifactId, physicalPage: number,
      status: "failed", warnings: [reason] });
  }
});

test("a corrupt content stream fails only its page and never yields a complete scan", async t => {
  const { inspect, scan, run, root, fileId, page } = await sample(t,
    pdf("first", { text: "unreadable", broken: true }, "third"));
  assert.equal((await inspect()).canOpen, true);
  const { artifactId, status, summary } = await scan();
  assert.equal(status, "partial");
  assert.equal((summary as ToolData).failedPages, 1);
  assert.equal((summary as ToolData).scannedPages, 2);
  const dir = join(root, "artifacts", String(artifactId));
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  const failed = JSON.parse(await readFile(join(dir, "pages", "0002.json"), "utf8"));
  assert.equal(manifest.status, "partial");
  assert.equal(failed.status, "failed");
  assert.ok(failed.warnings.includes("page_parse_failed"));
  assert.equal((await page(artifactId, 3)).text, "third");
  assert.deepEqual(await run("scan_pdf", { fileId, startPage: 2, endPage: 2 }), { ok: false, error: "pdf_parse_failed" });
  assert.deepEqual(await readdir(join(root, "artifacts")), [artifactId]);
});

test("get_pdf_page projects exactly the requested fields before returning a ToolResult", async t => {
  const { scan, page } = await sample(t, pdf({ text: "检查记录", grids: 3 }));
  const { artifactId } = await scan();
  const source = { artifactId, physicalPage: 1, status: "completed", warnings: [] };
  const dimensions = { width: 612, height: 792, rotation: 0 };
  const counts = { candidateTableCount: 3 };
  const text = { text: "查记", hasText: true, offset: 1, textLength: 4, truncated: true, nextOffset: 3, redacted: false };
  const tables = { ...counts, edgeCount: 18, candidateOffset: 1, candidatesTruncated: true, nextCandidateOffset: 2,
    candidateTables: [{ candidateId: "p1-t1", candidateIndex: 1, physicalPage: 1,
      boundingBox: [146, 96, 226, 132], cellCount: 4 }] };
  const letters = { offset: 1, limit: 2 };
  const grids = { candidateOffset: 1, candidateLimit: 1 };
  assert.deepEqual(await page(artifactId, 1, { mode: "summary" }),
    { ...source, mode: "summary", ...dimensions, ...counts });
  assert.deepEqual(await page(artifactId, 1, { mode: "text", ...letters }),
    { ...source, mode: "text", ...text });
  assert.deepEqual(await page(artifactId, 1, { mode: "tables", ...grids }),
    { ...source, mode: "tables", ...tables });
  const all = await page(artifactId, 1, { mode: "all", ...letters, ...grids });
  assert.deepEqual(all, { ...source, mode: "all", ...dimensions, ...text, ...tables });
  assert.deepEqual(await page(artifactId, 1, { ...letters, ...grids }), all);
});

test("get_pdf_page rejects unknown modes and pagination outside the chosen scope", async t => {
  const { scan, run, page } = await sample(t, pdf("abc", { grids: 1 }));
  const { artifactId } = await scan();
  for (const request of [{ mode: "other" }, { mode: null }, { mode: "summary", offset: 0 },
    { mode: "summary", candidateLimit: 1 }, { mode: "text", candidateOffset: 0 },
    { mode: "text", candidateLimit: 1 }, { mode: "tables", offset: 0 }, { mode: "tables", limit: 1 },
    { mode: "text", offset: "1" }, { mode: "text", limit: 0 }, { mode: "tables", candidateOffset: 1 }]) {
    assert.deepEqual(await run("get_pdf_page", { artifactId, page: 1, ...request }),
      { ok: false, error: "invalid_arguments" });
  }
  assert.deepEqual((await page(artifactId, 1, { mode: "text" })).warnings, []);
  assert.deepEqual((await page(artifactId, 2, { mode: "tables" })).warnings, []);
});

test("get_pdf_page rejects mismatched scope, page, cursor and candidate order before delivery", async t => {
  const { registry, scan, run, page } = await sample(t, pdf({ text: "abcd", grids: 3 }));
  const { artifactId } = await scan();
  const args = { artifactId, page: 1, limit: 2, candidateLimit: 2 };
  const data = await page(artifactId, 1, args);
  assert.ok(Array.isArray(data.candidateTables));
  const tool = registry.get("get_pdf_page")!;
  for (const changed of [{ artifactId: randomUUID() }, { physicalPage: 2 }, { mode: "summary" },
    { offset: 1 }, { text: "abcd" }, { nextOffset: null }, { candidateOffset: 1 },
    { candidateTables: [...data.candidateTables].reverse() },
    { candidateTables: data.candidateTables.map(c => ({ ...c, text: "private" })) }, { nextCandidateOffset: null }]) {
    tool.execute = async () => ({ ...data, ...changed });
    assert.deepEqual(await run("get_pdf_page", args), { ok: false, error: "invalid_result" });
  }
});

test("get_pdf_page exposes complete independent text and candidate pagination", async t => {
  const text = "A".repeat(4000) + "tail";
  const { scan, page } = await sample(t, pdf({ text, grids: 23 }));
  const { artifactId } = await scan();
  const first = await page(artifactId, 1);
  assert.equal(first.truncated, true);
  assert.equal(first.nextOffset, 4000);
  assert.equal(first.candidatesTruncated, true);
  assert.equal(first.nextCandidateOffset, 20);
  assert.equal(first.candidateTableCount, 23);
  const next = await page(artifactId, 1, { offset: first.nextOffset, candidateOffset: first.nextCandidateOffset });
  assert.equal(String(first.text) + next.text, text);
  assert.equal(next.truncated, false);
  assert.equal(next.nextOffset, null);
  assert.equal(next.candidatesTruncated, false);
  assert.equal(next.nextCandidateOffset, null);
  assert.ok(Array.isArray(first.candidateTables) && Array.isArray(next.candidateTables));
  const candidates = [...first.candidateTables, ...next.candidateTables];
  assert.deepEqual(candidates.map(c => c.candidateIndex), Array.from({ length: 23 }, (_, i) => i));
  const custom = await page(artifactId, 1, { offset: 3998, limit: 3, candidateOffset: 5, candidateLimit: 2 });
  assert.equal(custom.text, "AAt");
  assert.equal(custom.nextOffset, 4001);
  assert.deepEqual(custom.candidateTables, candidates.slice(5, 7));
  assert.equal(custom.nextCandidateOffset, 7);
});

test("more than 65536 bytes of real page JSON stay on disk with a bounded model summary", async t => {
  const { root, scan, page } = await sample(t, heavyPdf(36));
  const result = await scan();
  assert.equal(result.status, "completed");
  assert.ok(JSON.stringify(result).length < 32768);
  const dir = join(root, "artifacts", String(result.artifactId), "pages");
  let size = 0;
  for (const name of await readdir(dir)) size += (await readFile(join(dir, name))).length;
  assert.ok(size > 65536);
  assert.match(String((await page(result.artifactId, 36)).text), /^Page 36/);
});
