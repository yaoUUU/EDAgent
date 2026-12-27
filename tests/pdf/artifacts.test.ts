import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ToolData } from "#contracts";
import { PythonRunner } from "#python-runner";
import { createTemplateSession, createWorkspace } from "#template-config";
import { workspace } from "../fixtures/workspace.js";
import { blankPdf, heavyPdf, pdf } from "./fixtures.js";

async function prepare(t: TestContext, timeout?: number) {
  const { root, names, input } = await workspace(t);
  const path = join(input, names[0]);
  await writeFile(path, timeout ? heavyPdf() : pdf("one", "two"));
  const { registry, references } = createWorkspace(root, 20, text => text, undefined, timeout);
  const owner = randomUUID();
  const run = (name: string, args: ToolData, sessionId: string = owner) => registry.execute(name, args,
    { runId: randomUUID(), sessionId, signal: new AbortController().signal, toolCallId: randomUUID() });
  const listed = await run("list_workspace_files", {});
  assert.ok(listed.ok && Array.isArray(listed.data.files));
  const fileId: string = listed.data.files[0].fileId;
  const artifacts = join(root, "artifacts");
  const scan = () => run("scan_pdf", { fileId });
  async function publish() {
    const result = await scan();
    assert.ok(result.ok && typeof result.data.artifactId === "string", JSON.stringify(result));
    return { id: result.data.artifactId, dir: join(artifacts, result.data.artifactId) };
  }
  const read = (artifactId: string, session?: string) => run("get_pdf_page", { artifactId, page: 1 }, session);
  return { fileId, run, artifacts, scan, publish, read, path, references, root };
}

test("local IDs cannot authorize another session, a path, or a new source listing", async t => {
  const { publish, read, run, root } = await prepare(t);
  const { id } = await publish();
  const denied = { ok: false, error: "stale_reference" };
  assert.deepEqual(await read(id, randomUUID()), denied);
  for (const path of ["../input", "C:\\file", "pages/0001.json", randomUUID()]) assert.deepEqual(await read(path), denied);
  assert.deepEqual(await run("get_pdf_page", { artifactId: id, page: 1, path: root }),
    { ok: false, error: "invalid_arguments" });
  assert.ok((await read(id)).ok);
  assert.ok((await run("list_workspace_files", {})).ok);
  assert.deepEqual(await read(id), denied);
});

for (const name of ["manifest.json", "summary.json", "pages/0001.json", "sameBytes", "hardLink", "source"])
test("reject substituted " + name, async t => {
  const { publish, read, path, root } = await prepare(t);
  const { id, dir } = await publish();
  const file = name === "source" ? path : join(dir, name.endsWith(".json") ? name : "pages/0001.json");
  const original = await readFile(file);
  if (name === "hardLink") await link(file, join(root, "outside"));
  else if (name.endsWith(".json")) await writeFile(file, Buffer.alloc(original.length, 32));
  else {
    await rename(file, join(root, "saved"));
    await writeFile(file, original);
  }
  assert.deepEqual(await read(id), { ok: false, error: name === "source" ? "stale_reference" : "artifact_invalid" });
});

for (const level of ["root", "artifact", "pages"]) test("reject " + level + " redirected through a junction", async t => {
  const { publish, read, artifacts, root } = await prepare(t);
  const { id, dir } = await publish();
  const from = level === "root" ? artifacts : level === "artifact" ? dir : join(dir, "pages");
  const outside = join(root, "outside");
  await rename(from, outside);
  await symlink(outside, from, "junction");
  assert.deepEqual(await read(id), { ok: false, error: "artifact_invalid" });
});

test("scan cannot write through an artifact junction", async t => {
  const { artifacts, root, scan } = await prepare(t);
  const outside = join(root, "outside");
  await mkdir(outside);
  await symlink(outside, artifacts, "junction");
  assert.deepEqual(await scan(), { ok: false, error: "workspace_error" });
  assert.deepEqual(await readdir(outside), []);
});

for (const mode of ["source", "digest", "pageCount", "extraField"])
test("no publication on invalid " + mode + " during scan", async t => {
  const { scan, artifacts, path, references } = await prepare(t);
  const runner = PythonRunner.prototype.run;
  t.mock.method(PythonRunner.prototype, "run", async function(this: PythonRunner, ...args: Parameters<typeof runner>) {
    const reply = await runner.apply(this, args);
    if (mode === "source") await writeFile(path, pdf("changed"));
    if (mode === "digest") reply.data.streamSha256 = "0".repeat(64);
    if (mode === "pageCount") reply.data.pageCount = 3;
    if (mode === "extraField") reply.data.extra = "unapproved";
    return reply;
  });
  assert.deepEqual(await scan(), { ok: false, error: mode === "source" ? "stale_reference" :
    mode === "extraField" ? "invalid_result" : "artifact_invalid" });
  assert.deepEqual(await readdir(artifacts), []);
  references.settle(true);
  assert.doesNotMatch(references.context(), /artifactId/);
});

test("scan deadline kills the actual process, releases the source and cleans staging", async t => {
  const { scan, artifacts, path } = await prepare(t, 1000);
  const kill = t.mock.method(ChildProcess.prototype, "kill");
  assert.deepEqual(await scan(), { ok: false, error: "tool_timeout" });
  const child = kill.mock.calls[0]?.this;
  assert.ok(child instanceof ChildProcess && child.pid);
  const pid = child.pid;
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.deepEqual(await readdir(artifacts), []);
  await rename(path, path + ".closed");
  assert.throws(() => createTemplateSession("mock", { EDAGENT_PDF_SCAN_TIMEOUT_MS: "0" }),
    { code: "config_error" });
});

test("abort after Python has exited interrupts page publication and removes staged JSON", async t => {
  const { root, input, names } = await workspace(t);
  await writeFile(join(input, names[0]), blankPdf(300));
  const { registry } = createWorkspace(root, 20, s => s);
  const controller = new AbortController();
  const ctx = { runId: randomUUID(), sessionId: randomUUID(), signal: controller.signal };
  const list = await registry.execute("list_workspace_files", {}, { ...ctx, toolCallId: randomUUID() });
  assert.ok(list.ok && Array.isArray(list.data.files));
  const args = { fileId: list.data.files[0].fileId };
  const pending = registry.execute("scan_pdf", args, { ...ctx, toolCallId: randomUUID() });
  const parent = join(root, "artifacts");
  const deadline = Date.now() + 10000;
  try {
    while (Date.now() < deadline) {
      const stage = (await readdir(parent)).find(s => s.endsWith(".tmp"));
      if (stage && (await readdir(join(parent, stage, "pages")).catch(() => [])).length) {
        controller.abort();
        break;
      }
      await delay(5);
    }
    assert.ok(controller.signal.aborted);
  } finally {
    controller.abort();
    assert.deepEqual(await pending, { ok: false, error: "cancelled" });
  }
  assert.deepEqual(await readdir(parent), []);
});
