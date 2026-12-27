import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { isDeepStrictEqual, promisify } from "node:util";
import type { ToolData } from "#contracts";
import { createWorkspace } from "#template-config";

const lab = resolve(process.env.EDAGENT_LAB_DIR?.trim() || "../EDAgent-Lab");
const tag = "exp-002.4";
const commit = "3b9e3bce4a727a3e604ea610ec55921d3e154884";
const second = "experiments/EXP-002-DB33-1197";
const probes = second + "/EXP-002.4/checks/probes-final/pdf/";
const samples = [
  { base: "experiments/EXP-001-DB33-1192", name: "DB33-T1192-2020.pdf",
    hash: "8d27a7c966a290a1cc9ba0ed034b42d8f3be66e7a9c012958da8c96cc6de8c8f",
    pages: [{ page: 9, counts: [69], body: "1192-3.0.1-body" }] },
  { base: second, name: "1197.pdf",
    hash: "db57ab50a4f3408fbc0985f513686155d67d04babb76e25c49838a121dbdcfec",
    pages: [{ page: 19, counts: [80] }, { page: 23, counts: [74], body: "1197-4.4.5-body" },
      { page: 154, counts: [73, 89] }, { page: 155, counts: [29, 53] }] },
];
const run = promisify(execFile);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const tolerance = 0.01;
type Box = [number, number, number, number];
type Glyph = { box: Box; text: string; size: number; font: string; color: unknown; color_space: unknown };
type Table = { box: Box; count: number; cells: { box: Box; text: string }[] };
type Details = { sha256: string; pages: { page: number; tables: Table[]; glyphs: Glyph[];
  edge_boxes: { box: Box; orientation: string }[]; image_boxes: Box[] }[] };
type Layout = { X: number[]; Y: number[]; layout: { i: number; j: number; p: number; q: number; s: string }[] };
type Raw = [[number, number, number, string, number][], { box: Box; cells: Box[] }[], unknown];
type Evidence = { glyphs: (ToolData & { boundingBox: Box; text: string })[]; edges: ToolData[]; images: ToolData[] };
type Grid = { X: number[]; Y: number[]; boundingBox: Box; rowCount: number; columnCount: number;
  cells: ToolData[]; validation: { status: string; warnings: ToolData[]; errors: ToolData[];
    mappedCellCount: number; rawCellCount: number } };

async function baseline(path: string) {
  const { stdout } = await run("git", ["--no-replace-objects", "-C", lab, "cat-file", "blob", commit + ":" + path],
    { encoding: "buffer", windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

async function replayDirectory(root: string) {
  const cwd = join(root, "replay");
  await mkdir(cwd);
  for (const [name, hash] of Object.entries({
    "forms.py": "5cdaa544af401968076e80a67a692ea356641e9e727a70654dccb8040ee15fcd",
    "layout.py": "17de04e8fd27e92b050e0560a346f4aaea4544e086876726ee1ee7c79ead067c",
  })) {
    const script = await baseline("tools/" + name);
    assert.equal(sha(script), hash);
    await writeFile(join(cwd, name), script, { flag: "wx" });
  }
  const python = resolve(process.env.EDAGENT_PYTHON_EXECUTABLE?.trim() ||
    (process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python"));
  // fragment imports layout.py from the checked script directory, so keep that one import path.
  async function replay(...args: string[]) {
    await run(python, ["-E", "-s", "-B", "-X", "utf8", "forms.py", ...args],
      { cwd, windowsHide: true, timeout: 120000, env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } });
  }
  return { cwd, replay };
}

// Lab refuses to emit a partial layout. Recover only the observed boundaries for
// this comparison and count the holes independently, without inserting cells.
function incomplete(table: Table) {
  function axis(index: 0 | 1) {
    const coordinates = table.cells.flatMap(({ box }) => [box[index], box[index + 2]]);
    const values = [...new Set(coordinates)].sort((a, b) => a - b);
    assert.ok(values.every((v, i) => !i || v - values[i - 1] > tolerance));
    return values;
  }
  const X = axis(0), Y = axis(1);
  const layout = table.cells.map(({ box: [x, y, r, b], text: s }) =>
    ({ i: X.indexOf(x), j: Y.indexOf(y), p: X.indexOf(r), q: Y.indexOf(b), s }));
  const holes = [];
  for (let row = 0; row < Y.length - 1; row++) {
    for (let column = 0; column < X.length - 1; column++) {
      const owners = layout.filter(c => c.i <= column && column < c.p && c.j <= row && row < c.q);
      assert.ok(owners.length <= 1);
      if (!owners.length) holes.push({ code: "missing_slot", row, column, columnSpan: 1 });
    }
  }
  assert.ok(holes.length);
  return { X, Y, layout, holes };
}

function comparison() {
  const differences: { field: string; lab: unknown; edagent: unknown }[] = [];
  function check(field: string, lab: unknown, edagent: unknown) {
    if (!isDeepStrictEqual(lab, edagent)) differences.push({ field, lab, edagent });
  }
  function coords(field: string, lab: number[], edagent: unknown, epsilon = 1e-6) {
    if (!Array.isArray(edagent) || edagent.length !== lab.length ||
        !lab.every((n, i) => Number.isFinite(edagent[i]) && Math.abs(n - edagent[i]) <= epsilon))
      differences.push({ field, lab, edagent });
  }
  return { differences, check, coords };
}

function compareEvidence({ check, coords }: ReturnType<typeof comparison>, page: Details["pages"][number],
  table: Table, evidence: Evidence, raw?: Raw) {
  const containsCenter = (g: Glyph, [l, t, r, b]: Box) => {
    const [x, y, x1, y1] = g.box;
    return l <= (x + x1) / 2 && (x + x1) / 2 < r && t <= (y + y1) / 2 && (y + y1) / 2 < b;
  };
  const [l, t, r, b] = table.box;
  const glyphs = page.glyphs.filter(g => containsCenter(g, table.box));
  const edges = page.edge_boxes.filter(({ box: [x, y, x1, y1] }) => x <= r && x1 >= l && y <= b && y1 >= t);
  const images = page.image_boxes.filter(([x, y, x1, y1]) => x < r && x1 > l && y < b && y1 > t);
  check("glyphCount", glyphs.length, evidence.glyphs.length);
  check("edgeCount", edges.length, evidence.edges.length);
  check("imageCount", images.length, evidence.images.length);
  const unassigned: { code: string; glyphIndex: number }[] = [];
  glyphs.forEach((g, i) => {
    const owner = table.cells.findIndex(c => containsCenter(g, c.box));
    if (owner < 0) unassigned.push({ code: "unassigned_glyph", glyphIndex: i });
    const actual = evidence.glyphs[i];
    const key = "glyphs[" + i + "]";
    coords(key + ".boundingBox", g.box, actual?.boundingBox);
    check(key, [g.text, g.font, g.size, g.color, g.color_space, owner < 0 ? null : "c" + (owner + 1)],
      [actual?.text, actual?.fontName, actual?.fontSize, actual?.color, actual?.colorSpace, actual?.cellId]);
  });
  edges.forEach((e, i) => {
    coords("edges[" + i + "].boundingBox", e.box, evidence.edges[i]?.boundingBox);
    check("edges[" + i + "].orientation", e.orientation, evidence.edges[i]?.orientation);
  });
  images.forEach((box, i) => coords("images[" + i + "]", box, evidence.images[i]?.boundingBox));
  if (raw) {
    // Earlier inventory/raw stores non-space glyphs rounded to 0.01 pt.
    const archived = raw[0].filter(([x, x1, y]) => l <= (x + x1) / 2 && (x + x1) / 2 < r && t <= y && y < b);
    const actual = evidence.glyphs.filter(g => g.text.trim());
    check("inventory.glyphCount", archived.length, actual.length);
    archived.forEach(([x, right, middle, text, size], i) => {
      const g = actual[i];
      if (!g) return;
      const [x0, y0, x1, y1] = g.boundingBox;
      check("inventory.glyphs[" + i + "].text", text, g.text);
      coords("inventory.glyphs[" + i + "]", [x, right, middle, size],
        [x0, x1, (y0 + y1) / 2, g.fontSize], 0.005001);
    });
  }
  return unassigned;
}

// Cross-check the paginated ToolResults as well as the complete data on disk.
async function compareDelivery({ check }: ReturnType<typeof comparison>, grid: Grid, evidence: Evidence,
  query: (args: ToolData) => Promise<ToolData>) {
  for (const mode of ["structure", "cells", "evidence"]) {
    const fields = mode === "evidence" ? ["glyphs", "edges", "images"] as const : ["cells"] as const;
    for (const field of fields) {
      const source = field === "cells" ? grid.cells : evidence[field];
      let offset = 0;
      do {
        const request: ToolData = { mode, offset, limit: 100 };
        if (field !== "cells") request.kind = field;
        const result = await query(request);
        const items = result[field];
        assert.ok(Array.isArray(items) && (items.length > 0 || !source.length));
        check(field + ".total", source.length, result.total);
        for (const [i, item] of items.entries()) {
          const index = offset + i;
          const key = mode + "." + field + "[" + index + "]";
          if (field !== "cells") check(key, { ...source[index], sourceIndex: index }, item);
          else {
            const { text, isEmpty, ...structure } = grid.cells[index];
            check(key, mode === "structure" ? structure : { ...structure, text, isEmpty, redacted: false,
              textOffset: 0, textTruncated: false, nextTextOffset: null }, item);
          }
        }
        offset += items.length;
        check(field + ".nextOffset", offset < source.length ? offset : null, result.nextOffset);
      } while (offset < source.length);
    }
  }
}

test("Lab exp-002.4 历史快照与原版工具重放", async t => {
  const revision = await run("git", ["--no-replace-objects", "-C", lab, "rev-parse", tag + "^{commit}"],
    { windowsHide: true });
  assert.equal(revision.stdout.trim(), commit, "Lab 标签指向已变化");
  await mkdir(".runtime", { recursive: true });
  const root = await mkdtemp(resolve(".runtime/grid-reference-"));
  t.diagnostic("保留原件副本、重放及逐格差异报告 " + root);
  await mkdir(join(root, "input"));
  const { cwd, replay } = await replayDirectory(root);
  const report: ToolData[] = [];
  t.after(() => writeFile(join(root, "comparison.json"), JSON.stringify({ tag, commit, tolerance, report }, null, 2),
    { flag: "wx" }));
  for (const { base, name, hash, pages } of samples) {
    const pdf = join(root, "input", name);
    await copyFile(join(lab, base, "source", name), pdf);
    assert.equal(sha(await readFile(pdf)), hash);
    const { registry } = createWorkspace(root, 20, text => text);
    const ctx = { sessionId: randomUUID(), runId: randomUUID(), signal: new AbortController().signal };
    async function call(tool: string, args: ToolData) {
      const result = await registry.execute(tool, args, { ...ctx, toolCallId: randomUUID() });
      assert.ok(result.ok, tool + " " + (result.ok ? "" : result.error));
      return result.data;
    }
    const list = await call("list_workspace_files", { extension: "pdf" });
    assert.ok(Array.isArray(list.files));
    const fileId = list.files.find(f => f.name === name)?.fileId;
    for (const { page, counts, body } of pages) {
      const gridPath = join(cwd, name + "-" + page + ".json");
      const plainPath = join(cwd, name + "-" + page + "-plain.json");
      await replay("grid", pdf, "--page", String(page), "--sha256", hash, "-o", plainPath);
      const plain = JSON.parse(await readFile(plainPath, "utf8"));
      assert.equal(plain.sha256, hash);
      assert.equal(plain.pages[0].page, page);
      const tables: Table[] = plain.pages[0].tables;
      assert.deepEqual(tables.map(t => t.count), counts);
      const archivePath = body && probes + body + "-grid.json";
      if (archivePath) await writeFile(gridPath, await baseline(archivePath), { flag: "wx" });
      else await replay("grid", pdf, "--page", String(page), "--details", "--sha256", hash, "-o", gridPath);
      const details: Details = JSON.parse(await readFile(gridPath, "utf8"));
      assert.equal(details.sha256, hash);
      const expected = details.pages[0];
      assert.equal(expected.page, page);
      assert.deepEqual(expected.tables.map(c => c.count), counts);
      const rawPath = base === second && second + "/inventory/raw/" + page + ".json";
      const raw: Raw | undefined = rawPath ? JSON.parse((await baseline(rawPath)).toString("utf8")) : undefined;
      const model: Layout | undefined = body ?
        JSON.parse((await baseline(probes + body + ".json")).toString("utf8")).sheets[0] : undefined;
      const scan = await call("scan_pdf", { fileId, startPage: page, endPage: page });
      assert.equal(scan.sourceSha256, hash);
      const lookup = await call("get_pdf_page", { artifactId: scan.artifactId, page, mode: "tables" });
      const candidates = lookup.candidateTables;
      assert.ok(Array.isArray(candidates) && candidates.length === counts.length);
      for (const [index, table] of expected.tables.entries()) await t.test(name + " p" + page + "-t" + index, async sub => {
        const candidate = candidates[index];
        const { candidateId } = candidate;
        assert.equal(candidateId, "p" + page + "-t" + index);
        const output = join(cwd, candidateId + "-fragment.json");
        let fragment: Layout, holes: ToolData[] = [];
        try {
          await replay("fragment", gridPath, "--table", String(index), "--tolerance", String(tolerance), "-o", output);
          fragment = JSON.parse(await readFile(output, "utf8"));
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === 2 && "stderr" in error &&
            JSON.parse(String(error.stderr)).message === "Missing cells: keep blank regions explicit")) throw error;
          const fallback = incomplete(table);
          fragment = fallback;
          holes = fallback.holes;
        }
        const args = { artifactId: scan.artifactId, physicalPage: page, candidateId };
        const summary = await call("extract_pdf_grid", args);
        const { gridArtifactId } = summary;
        assert.ok(typeof gridArtifactId === "string" && /^[a-f0-9-]{36}$/.test(gridArtifactId));
        const query = await call("get_pdf_grid", { gridArtifactId, mode: "summary" });
        const dir = join(root, "artifacts", gridArtifactId);
        const grid: Grid = JSON.parse(await readFile(join(dir, "grid.json"), "utf8"));
        const evidence: Evidence = JSON.parse(await readFile(join(dir, "evidence.json"), "utf8"));
        const diff = comparison();
        const { check, coords } = diff;
        const { X, Y, layout } = fragment;
        const count = table.cells.length;
        const unassigned = compareEvidence(diff, expected, table, evidence, raw);
        const warnings = [...holes, ...unassigned];
        const status = warnings.length ? "needs_review" : "valid";
        const empty = table.cells.filter(c => !c.text).length;
        const merged = layout.filter(c => c.p - c.i > 1 || c.q - c.j > 1).length;
        for (const [tool, result] of [["extract", summary], ["summary", query]] as const) {
          for (const [key, value] of Object.entries({ gridArtifactId, scanArtifactId: scan.artifactId, sourceSha256: hash,
            physicalPage: page, candidateId, cellCount: count, rowCount: Y.length - 1, columnCount: X.length - 1,
            emptyCellCount: empty, mergedCellCount: merged, validationStatus: status })) check(tool + "." + key, value, result[key]);
          coords(tool + ".boundingBox", table.box, result.boundingBox);
        }
        coords("candidate.boundingBox", table.box, candidate.boundingBox);
        check("candidate.cellCount", count, candidate.cellCount);
        coords("plainGrid.boundingBox", tables[index].box, grid.boundingBox);
        check("plainGrid.cellCount", tables[index].cells.length, grid.cells.length);
        coords("grid.boundingBox", table.box, grid.boundingBox);
        coords("grid.X", X, grid.X);
        coords("grid.Y", Y, grid.Y);
        if (model) {
          coords("历史表体.X", model.X, grid.X);
          coords("历史表体.Y", model.Y.map(n => n + table.box[1]), grid.Y);
        }
        if (raw) {
          const archived = raw[1][index];
          coords("inventory.box", archived.box, grid.boundingBox);
          check("inventory.cellCount", archived.cells.length, grid.cells.length);
          [...archived.cells].sort((a, b) => a[1] - b[1] || a[0] - b[0]).forEach((box, i) =>
            coords("inventory.c" + (i + 1), box, grid.cells[i]?.boundingBox));
        }
        check("dimensions", [Y.length - 1, X.length - 1, count], [grid.rowCount, grid.columnCount, grid.cells.length]);
        check("validation", [status, count, count, [], warnings], [grid.validation.status, grid.validation.rawCellCount,
          grid.validation.mappedCellCount, grid.validation.errors, grid.validation.warnings]);
        table.cells.forEach(({ box, text }, i) => {
          const c = grid.cells[i], id = "c" + (i + 1);
          coords(id + ".boundingBox", box, c?.boundingBox);
          coords(id + ".plainGridBox", tables[index].cells[i].box, c?.boundingBox);
          check(id + ".plainGridText", tables[index].cells[i].text, c?.text);
          check(id + ".source", [id, i, page, candidateId], [c?.cellId, c?.sourceCellIndex, c?.physicalPage, c?.candidateId]);
          check(id + ".text", [text, !text], [c?.text, c?.isEmpty]);
          const actual = [c?.column, c?.row, c?.columnSpan, c?.rowSpan, c?.text];
          const compare = (name: string, ref: Layout["layout"][number]) =>
            check(id + "." + name, [ref.i, ref.j, ref.p - ref.i, ref.q - ref.j, ref.s], actual);
          compare(holes.length ? "原始矩形" : "fragment", layout[i]);
          if (model) compare("历史表体", model.layout[i]);
        });
        await compareDelivery(diff, grid, evidence, args => call("get_pdf_grid", { gridArtifactId, ...args }));
        const record = { name, ...summary, glyphs: evidence.glyphs.length, edges: evidence.edges.length,
          images: evidence.images.length, plainGrid: "grid 工具重放", grid: archivePath || "grid --details 工具重放",
          inventory: rawPath || undefined,
          body: body && probes + body + ".json", fragment: holes.length ? "工具重放拒绝缺格" : "工具重放通过",
          holes, unassigned, differenceCount: diff.differences.length };
        report.push({ ...record, differences: diff.differences });
        sub.diagnostic(JSON.stringify(record));
        assert.equal(diff.differences.length, 0, "详见 " + join(root, "comparison.json"));
      });
    }
  }
  assert.equal(report.length, 7);
});
