import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolData } from "#contracts";
import { PythonRunner } from "#python-runner";
import { createWorkspace } from "#template-config";
import { workspace } from "../fixtures/workspace.js";
import { pdf } from "../pdf/fixtures.js";
import { formPdf } from "./fixtures.js";

async function extract(t: TestContext, bytes = formPdf(), sanitize = (s: string) => s) {
  const { root, input, names } = await workspace(t);
  await writeFile(join(input, names[0]), bytes);
  const { registry } = createWorkspace(root, 20, sanitize);
  const sessionId = randomUUID();
  async function run(name: string, args: ToolData) {
    const result = await registry.execute(name, args, { sessionId, runId: randomUUID(),
      signal: new AbortController().signal, toolCallId: randomUUID() });
    assert.ok(result.ok, JSON.stringify(result));
    assert.ok(JSON.stringify(result).length < 32768);
    return result.data;
  }
  const list = await run("list_workspace_files", {});
  assert.ok(Array.isArray(list.files));
  const { artifactId } = await run("scan_pdf", { fileId: list.files[0].fileId });
  const runner = t.mock.method(PythonRunner.prototype, "run");
  const summary = await run("extract_pdf_grid", { artifactId, physicalPage: 1, candidateId: "p1-t0" });
  const { gridArtifactId } = summary;
  assert.equal(runner.mock.calls.length, 1);
  assert.ok(typeof gridArtifactId === "string");
  const dir = join(root, "artifacts", gridArtifactId);
  const query = (mode: string, args: ToolData = {}) => run("get_pdf_grid", { gridArtifactId, mode, ...args });
  return { query, runner, dir, summary };
}

test("grid projections respect merged slot intersection, cell filters and original evidence association", async t => {
  const { summary, query, runner } = await extract(t);
  assert.deepEqual(await query("summary"), { ...summary, mode: "summary" });
  assert.doesNotMatch(JSON.stringify(summary), /检查项目|Outside|glyphs|cells/);
  const structure = await query("structure", { rowStart: 1, rowEnd: 1, columnStart: 1, columnEnd: 2 });
  assert.ok(Array.isArray(structure.cells));
  assert.deepEqual(structure.cells.map(c => c.cellId), ["c1", "c5"]);
  assert.doesNotMatch(JSON.stringify(structure), /text|isEmpty|glyphs|检查项目|Outside/);
  const merged = await query("structure", { filter: "merged" });
  assert.ok(Array.isArray(merged.cells));
  assert.deepEqual(merged.cells.map(c => c.cellId), ["c1", "c2", "c3", "c4"]);
  const second = await query("cells", { cellId: "c7" });
  assert.ok(Array.isArray(second.cells) && second.cells.length === 1);
  assert.equal(second.cells[0].text, "标高\n(mm)");
  const glyphs = await query("evidence", { cellId: "c1", kind: "glyphs", limit: 3 });
  assert.ok(Array.isArray(glyphs.glyphs));
  assert.deepEqual(glyphs.glyphs.map(g => [g.text, g.color]), ["检", "查", "项"].map(c => [c, [1, 0, 0]]));
  assert.equal(glyphs.nextOffset, 3);
  assert.ok(!("edges" in glyphs) && !("images" in glyphs));
  const cell = await query("evidence", { cellId: "c1", offset: 3 });
  assert.ok(Array.isArray(cell.glyphs) && cell.glyphs.length === 1 && cell.glyphs[0].text === "目");
  assert.ok(Array.isArray(cell.edges) && cell.edges.some(e => e.orientation === "v" && e.lineWidth === 0.25));
  assert.deepEqual(cell.images, []);
  const photo = await query("evidence", { rowStart: 5, columnStart: 5, kind: "images" });
  assert.deepEqual(photo.images, [{ sourceIndex: 0, boundingBox: [450, 284, 462, 292],
    width: 12, height: 8, relation: "inside" }]);
  assert.equal(runner.mock.calls.length, 1, "queries never start a parser");
});

test("a 600-cell PDF stays local, oversized result windows advance without repetition", async t => {
  const strokes = [];
  for (let i = 0; i <= 20; i++) strokes.push((20 + i * 25) + " 40 m " + (20 + i * 25) + " 700 l S");
  for (let i = 0; i <= 30; i++) strokes.push("20 " + (40 + i * 22) + " m 520 " + (40 + i * 22) + " l S");
  const { query, summary, dir, runner } = await extract(t, pdf({ commands: strokes.join("\n") }));
  assert.equal(summary.cellCount, 600);
  assert.equal(summary.emptyCellCount, 600);
  assert.ok((await stat(join(dir, "grid.json"))).size > 65536);
  const result = await runner.mock.calls[0].result;
  assert.ok(result && JSON.stringify(result.data).length < 1024 && Number(result.data.streamBytes) > 65536);
  const ids = [];
  while (ids.length < 600) {
    const page = await query("cells", { offset: ids.length, limit: 100 });
    assert.ok(Array.isArray(page.cells) && page.cells.length > 0 && page.cells.length < 100);
    ids.push(...page.cells.map(c => c.cellId));
    assert.equal(page.truncated, ids.length < 600);
    assert.equal(page.nextOffset, ids.length < 600 ? ids.length : null);
  }
  assert.deepEqual(ids, Array.from({ length: 600 }, (_, i) => "c" + (i + 1)));
  assert.deepEqual((await query("cells", { offset: 600 })).cells, []);
});

test("long cell text has an independent Unicode cursor and glyphs cannot reconstruct a redacted value", async t => {
  const letters = "A".repeat(2050);
  const source = pdf({ grids: 1, commands: "BT /F 0.02 Tf 38 685 Td (" + letters + ") Tj ET\n" +
    "BT /F 5 Tf 80 685 Td (SECRET) Tj ET" });
  const { query, dir } = await extract(t, source, s => s.replaceAll("SECRET", "[已隐藏]"));
  const first = await query("cells", { limit: 2 });
  assert.ok(Array.isArray(first.cells));
  assert.equal(first.cells[0].textTruncated, true);
  assert.equal(first.cells[0].nextTextOffset, 2000);
  assert.equal(first.cells[1].text, "[已隐藏]");
  assert.equal(first.cells[1].redacted, true);
  const next = await query("cells", { cellId: "c1", textOffset: 2000 });
  assert.ok(Array.isArray(next.cells));
  assert.equal(first.cells[0].text + next.cells[0].text, letters);
  assert.equal(next.cells[0].nextTextOffset, null);
  const slice = await query("evidence", { kind: "glyphs", cellId: "c2", limit: 3 });
  assert.ok(Array.isArray(slice.glyphs) && slice.glyphs.length === 3 && slice.glyphs.every(g => g.redacted && g.text === "�"));
  const grid = JSON.parse(await readFile(join(dir, "grid.json"), "utf8"));
  assert.equal(grid.cells[1].text, "SECRET");
});
