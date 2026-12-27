import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolData } from "#contracts";
import { PythonRunner } from "#python-runner";
import { createWorkspace } from "#template-config";
import { workspace } from "../fixtures/workspace.js";
import { pdf } from "../pdf/fixtures.js";
import { formPdf } from "./fixtures.js";

type Grid = { X: number[]; Y: number[]; cells: (ToolData & { boundingBox: number[] })[];
  boundingBox: number[]; validation: ToolData };
type Glyph = ToolData & { boundingBox: number[] };
type Evidence = { glyphs: Glyph[]; edges: Glyph[]; images: ToolData[] };

async function scanned(t: TestContext, bytes: Buffer) {
  const { root, input, names } = await workspace(t);
  await writeFile(join(input, names[0]), bytes);
  const { registry } = createWorkspace(root, 20, text => text);
  const sessionId = randomUUID();
  async function call(tool: string, args: ToolData) {
    const result = await registry.execute(tool, args, {
      sessionId, runId: randomUUID(), toolCallId: randomUUID(), signal: new AbortController().signal,
    });
    assert.ok(result.ok, tool + " " + JSON.stringify(result));
    return result.data;
  }
  const { files } = await call("list_workspace_files", { extension: "pdf" });
  assert.ok(Array.isArray(files));
  const { artifactId } = await call("scan_pdf", { fileId: files[0].fileId });
  return async (physicalPage: number) => {
    const { candidateTables } = await call("get_pdf_page", { artifactId, page: physicalPage, mode: "tables" });
    assert.ok(Array.isArray(candidateTables) && candidateTables.length === 1);
    const { candidateId, boundingBox, cellCount } = candidateTables[0];
    const result = await call("extract_pdf_grid", { artifactId, physicalPage, candidateId });
    assert.ok(typeof result.gridArtifactId === "string");
    const dir = join(root, "artifacts", result.gridArtifactId);
    const summary: ToolData = JSON.parse(await readFile(join(dir, "summary.json"), "utf8"));
    const grid: Grid = JSON.parse(await readFile(join(dir, "grid.json"), "utf8"));
    const evidence: Evidence = JSON.parse(await readFile(join(dir, "evidence.json"), "utf8"));
    assert.deepEqual(result, summary);
    assert.equal(summary.physicalPage, physicalPage);
    assert.equal(summary.scanArtifactId, artifactId);
    assert.equal(summary.candidateId, candidateId);
    assert.equal(summary.sourceSha256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(summary.validationStatus, grid.validation.status);
    assert.equal(summary.cellCount, cellCount);
    assert.equal(summary.cellCount, grid.cells.length);
    assert.deepEqual(grid.boundingBox, boundingBox);
    assert.deepEqual(summary.boundingBox, boundingBox);
    return { summary, grid, evidence };
  };
}

// Inject states that detection may normalize away before a real PDF reaches validation.
const runner = new PythonRunner({ directory: resolve("tests/grid"), executable: process.env.EDAGENT_PYTHON_EXECUTABLE,
  scripts: { geometry: "geometry_fixture.py" } });
async function probe(input: ToolData) {
  return (await runner.run("geometry", input)).data;
}

function char(x: number, y: number, text: string) {
  return { x0: x - 1, top: y - 1, x1: x + 1, bottom: y + 1, doctop: y - 1, text,
    size: 2, upright: true, width: 2, height: 2 };
}

test("alignment retains original evidence, ambiguous glyphs and real narrow cells", async () => {
  const { grid, evidence } = await probe({
    boxes: [[0, 0, 9.998, 10], [10.002, 0, 16, 10], [0, 10, 16, 20]], chars: [char(10.001, 2, "X")],
  }) as { grid: Grid; evidence: Evidence };
  assert.deepEqual(grid.X, [0, 10, 16]);
  assert.deepEqual(grid.cells[0].boundingBox, [0, 0, 9.998, 10]);
  assert.equal(grid.cells[2].columnSpan, 2);
  // The glyph lies in the original gap even though alignment closes it.
  assert.equal(evidence.glyphs[0].cellId, null);
  assert.deepEqual(grid.validation.warnings, [{ code: "unassigned_glyph", glyphIndex: 0 }]);
  const thin = await probe({ boxes: [[0, 0, 10, 8], [10, 0, 10.004, 8], [10.004, 0, 15, 8]] });
  assert.deepEqual((thin.grid as Grid).X, [0, 10, 10.004, 15]);
  assert.equal((thin.grid as Grid).validation.status, "valid");
});

test("alignment tolerance is bounded and cannot chain indefinitely", async () => {
  const boxes = [[0, 0, 10, 1], [0, 1, 10.008, 2], [0, 2, 10.016, 3]];
  const { axis } = await probe({ boxes, tolerance: 0.01 });
  assert.ok(Array.isArray(axis) && axis.length === 3);
  for (const tolerance of [-1, 0.5]) assert.deepEqual(await probe({ boxes, tolerance }), { error: "invalid_tolerance" });
});

test("duplicate anchors and overlapping merges retain every original cell", async () => {
  const { grid, evidence } = await probe({
    boxes: [[0, 0, 20, 10], [0, 0, 20, 10], [10, 0, 20, 20]], chars: [char(15, 5, "A")],
  }) as { grid: Grid; evidence: Evidence };
  assert.equal(grid.validation.status, "needs_review");
  assert.equal(grid.validation.rawCellCount, 3);
  assert.deepEqual(grid.cells.map(c => c.text), ["A", "A", "A"]);
  assert.equal(evidence.glyphs[0].cellId, null);
  assert.ok(Array.isArray(grid.validation.warnings));
  assert.deepEqual([...new Set(grid.validation.warnings.map(w => w.code))].sort(),
    ["duplicate_cell", "missing_slot", "overlap", "unassigned_glyph"]);
});

test("mapping and text corruption fail validation independently of geometry warnings", async () => {
  const grid = { boundingBox: [0, 0, 20, 10], X: [0, 10, 20], Y: [10, 0], rowCount: 1, columnCount: 2,
    cells: [{ cellId: "c1", sourceCellIndex: 0, boundingBox: [-1, 0, 10, 10], row: 0, column: 0,
      columnSpan: 0, rowSpan: 1, text: "B", isEmpty: false }] };
  const source = [[[0, 0, 10, 10], "A"], [[10, 0, 20, 10], ""]];
  const result = await probe({ grid, source, glyphs: [{ cellId: "c1", text: "A" }] });
  assert.equal(result.status, "failed");
  assert.ok(Array.isArray(result.errors) && Array.isArray(result.warnings));
  assert.deepEqual(result.errors.map(i => i.code).sort(), ["blank_cell_lost", "cell_text_mismatch", "invalid_span",
    "invalid_y_axis", "outside_candidate", "raw_count_mismatch", "source_mismatch"]);
  assert.ok(result.warnings.some(i => i.code === "glyph_text_loss" && i.sourceCellIndex === 0));
  grid.cells[0].columnSpan = 1;
  grid.cells[0].boundingBox = [0, 0, 0, 10];
  const { errors } = await probe({ grid, source, glyphs: [] });
  assert.ok(Array.isArray(errors) && errors.some(i => i.code === "invalid_cell_box"));
});

test("glyph midpoints use half-open rectangles and missing style values stay unknown", async () => {
  const { grid, evidence } = await probe({
    boxes: [[1, 2, 11, 12], [11, 2, 21, 12]],
    chars: [char(11, 4, "A"), char(21, 4, "B"), char(1, 2, "C"), char(5, 12, "D")],
    images: [{ x0: 2, top: 3, x1: 10, bottom: 6 }, { x0: 0, top: 0, x1: 30, bottom: 30 },
      { x0: 15, top: 5, x1: 30, bottom: 7 }, { x0: 21, top: 3, x1: 31, bottom: 5 }],
  }) as { grid: Grid; evidence: Evidence };
  assert.deepEqual(grid.cells.map(c => c.text), ["C", "A"]);
  assert.deepEqual(evidence.glyphs.map(g => g.cellId), ["c2", "c1"]);
  assert.ok(evidence.glyphs.every(g => g.fontName === null && g.color === null && g.colorSpace === null));
  assert.deepEqual(evidence.images.map(i => i.relation), ["inside", "contains", "intersects"]);
});

test("excessive slot counts fail before allocating a coverage map", async () => {
  const boxes = Array.from({ length: 1001 }, (_, i) => [i, i, i + 1, i + 1]);
  assert.deepEqual(await probe({ boxes }), { error: "grid_limit" });
});

test("a vector form retains spans, text, blank rectangles, styled glyphs, strokes and an inline image", async t => {
  const extract = await scanned(t, formPdf());
  const { grid, evidence, summary } = await extract(1);
  assert.deepEqual([summary.rowCount, summary.columnCount, summary.cellCount, summary.emptyCellCount,
    summary.mergedCellCount, summary.validationStatus], [6, 6, 30, 13, 4, "valid"]);
  assert.deepEqual(grid.X, [45.125, 104, 172.25, 248, 340, 425.75, 540.5]);
  assert.deepEqual(grid.Y, [75.5, 106.25, 142, 185, 227, 263, 300.75]);
  assert.deepEqual(grid.validation, { status: "valid", errors: [], warnings: [], rawCellCount: 30, mappedCellCount: 30 });
  assert.deepEqual(grid.cells[0], { cellId: "c1", sourceCellIndex: 0, physicalPage: 1, candidateId: "p1-t0",
    boundingBox: [45.125, 75.5, 172.25, 142], row: 0, column: 0, rowSpan: 2, columnSpan: 2,
    text: "检查项目", isEmpty: false });
  assert.deepEqual(grid.cells.slice(1, 6).map(c => [c.row, c.column, c.rowSpan, c.columnSpan, c.text]), [
    [0, 2, 1, 2, "实测值"], [0, 4, 2, 1, "结论"], [0, 5, 2, 1, "签名"], [1, 2, 1, 1, "正偏差"], [1, 3, 1, 1, "负偏差"],
  ]);
  assert.deepEqual(grid.cells.slice(6, 12).map(c => c.text), ["标高\n(mm)", "A-01", "±2.5 mm", "-1.0 mm", "合格", ""]);
  assert.equal(grid.cells[11].isEmpty, true);
  assert.deepEqual(evidence.glyphs[0], { text: "检", boundingBox: [51.125, 83.5, 61.125, 93.5],
    fontName: "STSong-Light", fontSize: 10, color: [1, 0, 0], colorSpace: "DeviceRGB", cellId: "c1" });
  const [m, superscript] = evidence.glyphs.filter(g => g.cellId === "c14");
  const [h, subscript, o] = evidence.glyphs.filter(g => g.cellId === "c15");
  assert.deepEqual([m.text, superscript.text, h.text, subscript.text, o.text], ["m", "2", "H", "2", "O"]);
  assert.deepEqual([m.fontSize, superscript.fontSize, h.fontSize, subscript.fontSize], [10, 6, 10, 6]);
  assert.ok(superscript.boundingBox[3] < m.boundingBox[3] && subscript.boundingBox[3] > h.boundingBox[3]);
  assert.doesNotMatch(evidence.glyphs.map(g => g.text).join(""), /Outside/);
  assert.equal(evidence.edges.length, 14);
  assert.deepEqual(evidence.edges[0], { boundingBox: [45.125, 75.5, 45.125, 300.75],
    orientation: "v", length: 225.25, lineWidth: 0.25, color: [0, 0, 1] });
  assert.deepEqual(evidence.images, [{ boundingBox: [450, 284, 462, 292], width: 12, height: 8, relation: "inside" }]);
});

test("physical points use rotated MediaBox with nonzero origin and UserUnit for all four rotations", async t => {
  const rotations = [undefined, 90, 180, 270] as const;
  const extract = await scanned(t, pdf(...rotations.map(rotate => ({
    rotate, origin: [5, 9] as [number, number], unit: 2, grids: 1, commands: "BT /F 10 Tf 40 684 Td (A) Tj ET",
  }))));
  for (const [page, X, Y, anchor] of [
    [1, [62, 142, 222], [210, 246, 282], 0],
    [2, [1302, 1338, 1374], [62, 142, 222], 1],
    [3, [1002, 1082, 1162], [1302, 1338, 1374], 3],
    [4, [210, 246, 282], [1002, 1082, 1162], 2],
  ] as const) {
    const { grid, evidence, summary } = await extract(page);
    assert.deepEqual([grid.X, grid.Y], [X, Y]);
    assert.deepEqual([summary.cellCount, summary.emptyCellCount, summary.mergedCellCount], [4, 3, 0]);
    assert.equal(grid.cells[anchor].text, "A");
    assert.equal(evidence.glyphs.length, 1);
    assert.equal(evidence.glyphs[0].cellId, grid.cells[anchor].cellId);
    const [l, top, r, b] = grid.cells[anchor].boundingBox;
    const [x, y, right, bottom] = evidence.glyphs[0].boundingBox;
    assert.ok(l < x && top < y && r > right && b > bottom);
    assert.equal(evidence.edges[0].length, 72);
    if (page === 1) assert.equal(evidence.glyphs[0].fontSize, 20);
  }
});

test("raw misaligned strokes survive snapping, and a missing rectangle stays uncovered", async t => {
  const extract = await scanned(t, pdf({
    commands: "40 600 160 90 re S\n40 647 m 200 647 l S\n119.999 600 m 119.999 647 l S\n120.001 647 m 120.001 690 l S",
  }, {
    commands: "40 600 m 40 690 l 200 690 l 200 647 l 120 647 l 120 600 l h S\n" +
      "40 647 m 120 647 l S\n120 647 m 120 690 l S\nBT /F 10 Tf 135 620 Td (Z) Tj ET",
  }));
  const aligned = await extract(1);
  assert.deepEqual(aligned.grid.X, [40, 120, 200]);
  assert.equal(aligned.summary.emptyCellCount, 4);
  assert.equal(aligned.summary.validationStatus, "valid");
  assert.deepEqual(aligned.evidence.edges.filter(e => e.orientation === "v").map(e => e.boundingBox[0]).sort((a, b) => a - b),
    [40, 119.999, 120.001, 200]);
  const { grid, summary, evidence } = await extract(2);
  assert.deepEqual([summary.validationStatus, summary.cellCount, summary.emptyCellCount], ["needs_review", 3, 3]);
  assert.deepEqual(grid.validation.warnings, [
    { code: "missing_slot", row: 1, column: 1, columnSpan: 1 }, { code: "unassigned_glyph", glyphIndex: 0 },
  ]);
  assert.equal(evidence.glyphs[0].cellId, null);
  assert.equal(evidence.glyphs[0].text, "Z");
});
