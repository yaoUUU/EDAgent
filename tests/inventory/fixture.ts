import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ToolContext, ToolData } from "#contracts";
import { createWorkspace, type InventoryDraft, type ReviewItem } from "#template-config";
import { workspace } from "../fixtures/workspace.js";
import { pdf } from "../pdf/fixtures.js";

export const name = "engineering-form-inventory";
export const submit = "submit_inventory_draft";
export const sample = () => pdf(
  { text: "Table R7 Quality Record\nCode A-3", grids: 2, commands:
    "BT /F 7 Tf 149 716 Td (Table R7 Limits) Tj ET\n" +
    "BT /F 7 Tf 40 684 Td (Project) Tj 40 0 Td (Date) Tj 70 0 Td (Test) Tj ET\n" +
    "BT /F 7 Tf 300 30 Td (ix) Tj ET" },
  { text: "Table R8 Measurements", grids: 1, commands:
    "BT /F 7 Tf 40 684 Td (Value) Tj ET\nBT /F 7 Tf 300 30 Td (xii) Tj ET" },
  "Continuation notes",
);

export async function prepare(t: TestContext, bytes = sample()) {
  const { root, names, input } = await workspace(t);
  const source = join(input, names[0]);
  await writeFile(source, bytes);
  await writeFile(join(input, names[1]), bytes);
  const ws = createWorkspace(root, 20, s => s.replaceAll("FAKE-SECRET", "[redacted]"));
  const context = { runId: randomUUID(), sessionId: randomUUID(), signal: new AbortController().signal };
  function execute(tool: string, args: unknown, change: Partial<ToolContext> = {}, timeout?: number) {
    return ws.registry.execute(tool, args, { ...context, toolCallId: randomUUID(), ...change }, timeout);
  }
  async function call(tool: string, args: unknown) {
    const result = await execute(tool, args);
    assert.ok(result.ok, tool + " " + JSON.stringify(result.ok ? {} : result.error));
    return result.data;
  }
  const { files } = await call("list_workspace_files", {});
  assert.ok(Array.isArray(files));
  const scan = async (file = 0) => String((await call("scan_pdf", { fileId: files[file].fileId })).artifactId);
  const artifactId = await scan();
  async function page(page: number, options: ToolData = {}) {
    return call("get_pdf_page", { artifactId, page, mode: "all", ...options });
  }
  async function extract(physicalPage = 1, candidateId = "p1-t0") {
    return String((await call("extract_pdf_grid", { artifactId, physicalPage, candidateId })).gridArtifactId);
  }
  const cells = (gridArtifactId: string, options: ToolData = {}) =>
    call("get_pdf_grid", { gridArtifactId, mode: "cells", limit: 2, ...options });
  async function fragment(n = 1, index = 0) {
    const candidateId = "p" + n + "-t" + index;
    const gridArtifactId = await extract(n, candidateId);
    const rows = (await cells(gridArtifactId)).cells;
    assert.ok(Array.isArray(rows));
    return { candidateId, gridArtifactId, cellId: rows[0].cellId as string, quote: rows[0].text as string };
  }
  const parent = join(root, "artifacts");
  async function saved(args: unknown) {
    const result = await execute(submit, args);
    assert.ok(result.ok && result.committedId, JSON.stringify(result));
    assert.equal(result.committedId, result.data.inventoryArtifactId);
    const path = join(parent, result.committedId);
    const read = async (name: string) => JSON.parse(await readFile(join(path, name + ".json"), "utf8"));
    const draft: InventoryDraft = await read("inventory");
    const reviews: ReviewItem[] = await read("review-items");
    return { draft, reviews, path, result, manifest: await read("manifest") };
  }
  return { ...ws, execute, call, root, source, parent, context, files, scan, artifactId, page, extract, cells,
    fragment, saved, load: () => call("load_skill", { name }) };
}

export function suggestion(scanArtifactId: string, gridArtifactId: string) {
  return { scanArtifactId, pages: [{ physicalPage: 1 }], tables: [
    { category: "engineering_record", shouldCreateTemplate: "yes", title: "Quality Record",
      fragments: [{ candidateId: "p1-t0", gridArtifactId, cellId: "c1", quote: "Project" }] },
  ] };
}
