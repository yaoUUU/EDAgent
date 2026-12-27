import assert from "node:assert/strict";
import { ChildProcess, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fstatSync } from "node:fs";
import { link, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolData } from "#contracts";
import { PythonRunner } from "#python-runner";
import { createWorkspace } from "#template-config";
import { workspace } from "../fixtures/workspace.js";
import { agent } from "../pdf/agent-fixture.js";
import { pdf } from "../pdf/fixtures.js";

const invalid = { ok: false, error: "invalid_arguments" };
const stale = { ok: false, error: "stale_reference" };
const damaged = { ok: false, error: "artifact_invalid" };
const target = { physicalPage: 1, candidateId: "p1-t0" };
const gridFiles = ["evidence.json", "grid.json", "manifest.json", "summary.json"];
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function prepare(t: TestContext) {
  const { root, names, input } = await workspace(t);
  const source = join(input, names[0]);
  const bytes = pdf({ text: "first", grids: 2 }, { broken: true, grids: 1 }, { grids: 1 });
  await writeFile(source, bytes);
  await writeFile(join(input, names[1]), pdf({ text: "other", grids: 1, origin: [5, 9] }));
  const { registry, references } = createWorkspace(root, 20, s => s, undefined, 30000);
  const owner = randomUUID();
  const run = (name: string, args: ToolData, sessionId: string = owner, signal = new AbortController().signal) =>
    registry.execute(name, args, { runId: randomUUID(), sessionId, toolCallId: randomUUID(), signal });
  const listed = await run("list_workspace_files", {});
  assert.ok(listed.ok && Array.isArray(listed.data.files));
  const [first, second] = listed.data.files;
  const scan = await run("scan_pdf", { fileId: first.fileId, endPage: 2 });
  assert.ok(scan.ok && scan.data.status === "partial" && typeof scan.data.artifactId === "string");
  const artifactId = scan.data.artifactId;
  const args = { artifactId, ...target };
  const extract = (changes: ToolData = {}, signal?: AbortSignal) =>
    run("extract_pdf_grid", { ...args, ...changes }, owner, signal);
  const read = (gridArtifactId: string, session?: string) =>
    run("get_pdf_grid", { gridArtifactId, mode: "summary" }, session);
  const artifacts = join(root, "artifacts");
  const parent = join(artifacts, artifactId);
  async function publish() {
    const result = await extract();
    assert.ok(result.ok && typeof result.data.gridArtifactId === "string", JSON.stringify(result));
    const id = result.data.gridArtifactId;
    assert.equal(result.committedId, id);
    assert.notEqual(id, artifactId);
    return { id, dir: join(artifacts, id) };
  }
  references.settle(true);
  return { root, bytes, source, registry, references, args, first, second, parent, artifacts,
    run, extract, read, publish };
}

test("reject untrusted selectors, unscanned or failed pages and unknown candidates before starting Python", async t => {
  const { root, run, args, extract, artifacts } = await prepare(t);
  const runner = t.mock.method(PythonRunner.prototype, "run");
  for (const input of [{ path: root }, { workspaceDir: root }, { script: "other.py" }, { command: "test" },
    { readFd: 3 }, { writeFd: 4 }, { boundingBox: [36, 96, 116, 132] }, { candidateIndex: 0 },
    { candidateId: "p1-t2" }, { candidateId: "p1-t00" }, { candidateId: "p2-t0" }, { physicalPage: "1" },
    { physicalPage: 0 }, { physicalPage: 3, candidateId: "p3-t0" }]) assert.deepEqual(await extract(input), invalid);
  assert.deepEqual(await extract({ physicalPage: 2, candidateId: "p2-t0" }), { ok: false, error: "pdf_parse_failed" });
  assert.deepEqual(await extract({ artifactId: randomUUID() }), stale);
  assert.deepEqual(await run("extract_pdf_grid", args, randomUUID()), stale);
  assert.equal(runner.mock.calls.length, 0);
  assert.deepEqual(await readdir(artifacts), [args.artifactId]);
});

test("a repeated candidate ID cannot bind a different selected document", async t => {
  const { run, first, second, bytes, extract } = await prepare(t);
  const other = await run("scan_pdf", { fileId: second.fileId });
  assert.ok(other.ok);
  assert.deepEqual(await extract(), stale);
  const authorized = await extract({ artifactId: other.data.artifactId });
  assert.ok(authorized.ok);
  assert.equal(authorized.data.sourceSha256, other.data.sourceSha256);
  assert.notEqual(authorized.data.sourceSha256, sha(bytes));
  assert.ok((await run("get_document_info", { fileId: first.fileId })).ok);
  const selected = await extract();
  assert.ok(selected.ok);
  assert.equal(selected.data.sourceSha256, sha(bytes));
  assert.notDeepEqual(selected.data.boundingBox, authorized.data.boundingBox);
});

test("a grid has independent digests, leaves the scan immutable and expires with session authorization", async t => {
  const { root, run, parent, args, read, publish, references } = await prepare(t);
  const scanManifest = await readFile(join(parent, "manifest.json"));
  const { id, dir } = await publish();
  assert.deepEqual((await readdir(dir)).sort(), gridFiles);
  assert.deepEqual(await readFile(join(parent, "manifest.json")), scanManifest);
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  assert.equal(manifest.scanManifestSha256, sha(scanManifest));
  assert.equal(manifest.scanArtifactId, args.artifactId);
  assert.equal(manifest.gridArtifactId, id);
  for (const file of gridFiles.filter(n => n !== "manifest.json"))
    assert.equal(manifest.fileSha256[file], sha(await readFile(join(dir, file))));
  assert.ok((await read(id)).ok);
  for (const unknown of [args.artifactId, "../pages", "C:\\input", randomUUID()])
    assert.deepEqual(await read(unknown), stale);
  assert.deepEqual(await read(id, randomUUID()), stale);
  for (const params of [{ path: root }, { mode: "all" }, { mode: "cells", offset: -1 },
    { mode: "cells", offset: 5 }, { mode: "structure", limit: 0 }, { mode: "evidence", limit: 101 },
    { mode: "summary", offset: 0 }, { mode: "structure", textOffset: 0 }, { mode: "cells", cellId: "c5" },
    { mode: "cells", rowStart: 1, rowEnd: 0 }, { mode: "cells", columnEnd: 2 },
    { mode: "evidence", cellId: "c2", rowStart: 0 }])
    assert.deepEqual(await run("get_pdf_grid", { gridArtifactId: id, ...params }), invalid);
  references.settle(true);
  assert.ok(references.context().includes(id));
  assert.ok((await run("list_workspace_files", {})).ok);
  assert.deepEqual(await read(id), stale);
  references.settle(false);
  assert.ok((await read(id)).ok);
  references.reset();
  assert.deepEqual(await read(id), stale);
  assert.deepEqual((await readdir(dir)).sort(), gridFiles);
});

for (const file of [...gridFiles, "sameBytes", "hardLink", "junction"]) test(
  "summary rejects grid tampering even outside its projection: " + file, async t => {
    const { publish, read, root } = await prepare(t);
    const { id, dir } = await publish();
    const path = join(dir, file.endsWith(".json") ? file : "grid.json");
    const outside = join(root, "outside");
    const original = await readFile(path);
    if (file === "junction") {
      await rename(dir, outside);
      await symlink(outside, dir, "junction");
    } else if (file === "hardLink") await link(path, outside);
    else if (file === "sameBytes") {
      await rename(path, outside);
      await writeFile(path, original);
    } else await writeFile(path, Buffer.alloc(original.length, 32));
    assert.deepEqual(await read(id), damaged);
  });

test("a replaced source invalidates both tools even with byte-identical content", async t => {
  const { publish, read, extract, source, bytes } = await prepare(t);
  const { id } = await publish();
  await rename(source, source + ".saved");
  await writeFile(source, bytes);
  assert.deepEqual(await read(id), stale);
  assert.deepEqual(await extract(), stale);
});

test("a substituted parent page invalidates extraction and existing grid references", async t => {
  const { parent, args, extract, artifacts, publish, read } = await prepare(t);
  const { id } = await publish();
  await writeFile(join(parent, "pages", "0001.json"), "{}");
  assert.deepEqual(await extract(), damaged);
  assert.deepEqual(await read(id), damaged);
  assert.deepEqual((await readdir(artifacts)).sort(), [args.artifactId, id].sort());
});

test("do not publish mismatched parser responses, damaged streams or results with a changed parent", async t => {
  const { extract, parent, artifacts, args } = await prepare(t);
  const original = PythonRunner.prototype.run;
  let change: ToolData = {};
  t.mock.method(PythonRunner.prototype, "run", async function(this: PythonRunner, ...params: Parameters<typeof original>) {
    const result = await original.apply(this, params);
    if (change.parent) await writeFile(join(parent, "manifest.json"), "{}");
    else Object.assign(result.data, change);
    return result;
  });
  for (const [fault, error] of [
    [{ parserVersion: "0.0.0" }, "invalid_result"],
    [{ sourceSha256: "0".repeat(64) }, "stale_reference"],
    [{ pageCount: 4 }, "candidate_mismatch"],
    [{ streamSha256: "0".repeat(64) }, "artifact_invalid"],
    [{ parent: true }, "artifact_invalid"],
  ] as const) {
    change = fault;
    assert.deepEqual(await extract(), { ok: false, error });
    assert.deepEqual(await readdir(artifacts), [args.artifactId]);
  }
});

test("real re-detection checks the source digest, index, bounds and count without choosing another grid", async t => {
  const { args, artifacts, bytes, extract } = await prepare(t);
  const original = PythonRunner.prototype.run;
  let change: ToolData = {};
  const runner = t.mock.method(PythonRunner.prototype, "run", function(this: PythonRunner, ...params: Parameters<typeof original>) {
    const [name, request, options] = params;
    const modified = change.sourceSha256 ? change : { candidate: { ...request.candidate as ToolData, ...change } };
    return original.call(this, name, { ...request, ...modified }, options);
  });
  for (change of [{ candidateIndex: 1 }, { boundingBox: [146, 96, 226, 132] }, { cellCount: 5 },
    { sourceSha256: "0".repeat(64) }]) {
    assert.deepEqual(await extract(), change.sourceSha256 ? stale : { ok: false, error: "candidate_mismatch" });
    assert.deepEqual(await readdir(artifacts), [args.artifactId]);
    const [name, payload, options] = runner.mock.calls.at(-1)!.arguments;
    assert.equal(name, "pdf");
    assert.equal(payload.sourceSha256, sha(bytes));
    assert.deepEqual(payload.candidate, { ...target, candidateIndex: 0, boundingBox: [36, 96, 116, 132], cellCount: 4 });
    assert.ok(Number.isInteger(options?.readFd) && Number.isInteger(options?.writeFd));
    assert.equal(options?.timeoutMs, "parent");
  }
});

test("loss of the parser after a scan fails closed with a real empty venv", async t => {
  const { root, args, artifacts, extract } = await prepare(t);
  const bin = process.platform === "win32" ? "Scripts/python.exe" : "bin/python";
  const env = join(root, "empty");
  execFileSync(process.env.EDAGENT_PYTHON_EXECUTABLE?.trim() || join(".venv", bin),
    ["-I", "-B", "-m", "venv", "--without-pip", env], { windowsHide: true, timeout: 15000,
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } });
  const isolated = new PythonRunner({ directory: resolve("apps/template-agent/python"),
    executable: join(env, bin), scripts: { pdf: "pdf_scan.py" } });
  t.mock.method(PythonRunner.prototype, "run", PythonRunner.prototype.run.bind(isolated));
  assert.deepEqual(await extract(), { ok: false, error: "pdf_dependency_missing" });
  assert.deepEqual(await readdir(artifacts), [args.artifactId]);
});

for (const error of ["cancelled", "tool_timeout"]) test("real Python terminates and cleans up on " + error, async t => {
  const { registry, args, artifacts, extract, source } = await prepare(t);
  assert.equal(registry.get("extract_pdf_grid")?.timeoutMs, 30000);
  const abort = new AbortController();
  const kill = t.mock.method(ChildProcess.prototype, "kill");
  if (error === "tool_timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
  const original = PythonRunner.prototype.run;
  const runner = t.mock.method(PythonRunner.prototype, "run", function(this: PythonRunner, ...params: Parameters<typeof original>) {
    const pending = original.apply(this, params);
    // The interpreter has spawned and registered its real AbortSignal listener.
    if (error === "tool_timeout") t.mock.timers.tick(30000);
    else abort.abort();
    return pending;
  });
  assert.deepEqual(await extract({}, abort.signal), { ok: false, error });
  assert.ok(runner.mock.calls[0].arguments[2]?.signal?.aborted);
  const child = kill.mock.calls[0]?.this;
  assert.ok(child instanceof ChildProcess && child.pid);
  const pid = child.pid;
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.deepEqual(await readdir(artifacts), [args.artifactId]);
  await rename(source, source + ".closed");
});

test("cancellation after Python finished writing cannot publish a partial grid", async t => {
  const { args, artifacts, extract, references } = await prepare(t);
  const before = references.context();
  const abort = new AbortController();
  let size = 0;
  const original = PythonRunner.prototype.run;
  t.mock.method(PythonRunner.prototype, "run", async function(this: PythonRunner, ...params: Parameters<typeof original>) {
    const response = await original.apply(this, params);
    size = fstatSync(params[2]!.writeFd!).size;
    abort.abort();
    return response;
  });
  assert.deepEqual(await extract({}, abort.signal), { ok: false, error: "cancelled" });
  assert.ok(size > 0);
  assert.deepEqual(await readdir(artifacts), [args.artifactId]);
  references.settle(true);
  assert.equal(references.context(), before);
});

for (const status of ["failed", "cancelled"]) test("published grid survives a " + status + " Pi run without granting access", async t => {
  const { root, names, input } = await workspace(t);
  await writeFile(join(input, names[0]), pdf({ grids: 1 }));
  const { turn, session, steps, events } = agent(t, root);
  const { data: { files } } = await turn("列举", "list_workspace_files", {}, "完成");
  assert.ok(Array.isArray(files));
  const { data: { artifactId } } = await turn("扫描", "scan_pdf", { fileId: files[0].fileId }, "完成");
  assert.ok(typeof artifactId === "string");
  const history = session.history();
  steps.push({ calls: [{ name: "extract_pdf_grid", id: "extract", arguments: { artifactId, ...target } }], tokens: 2 });
  if (status === "failed") steps.push({ error: "model failure", tokens: 3 });
  const unsubscribe = session.subscribe(e => {
    if (status === "cancelled" && e.type === "tool.completed") session.cancel();
  });
  const run = await session.run("执行操作");
  unsubscribe();
  assert.equal(run.status, status);
  assert.equal(run.modelRequests, status === "failed" ? 2 : 1);
  assert.equal(run.toolCalls, 1);
  assert.equal(run.committedIds.length, 1);
  const [gridArtifactId] = run.committedIds;
  const trace = events.filter(e => e.runId === run.runId);
  assert.deepEqual(trace.map(e => e.type), ["run.started", "message.started", "tool.started", "tool.completed", "run." + status]);
  const completed = trace.find(e => e.type === "tool.completed");
  assert.equal(completed?.payload.committedId, gridArtifactId);
  assert.deepEqual(session.history(), history);
  assert.deepEqual((await readdir(join(root, "artifacts", gridArtifactId))).sort(), gridFiles);
  const retry = await turn("执行操作", "get_pdf_grid", { gridArtifactId, mode: "summary" }, "已失效", "denied");
  assert.ok(!retry.prompt.includes(gridArtifactId));
});
