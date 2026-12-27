import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { AgentEvent } from "#contracts";
import { ToolRegistry } from "#harness";
import { createTemplateSession } from "#template-config";
import { workspace } from "../fixtures/workspace.js";

test("DeepSeek selects inspection and reports the actual SHA-256", async t => {
  const { root, input, names, size } = await workspace(t);
  const hash = createHash("sha256").update(await readFile(join(input, names[1]))).digest("hex");
  const { session } = createTemplateSession("deepseek", { ...process.env, EDAGENT_WORKSPACE_DIR: root });
  t.after(() => session.dispose());
  const events: AgentEvent[] = [];
  session.subscribe(e => { events.push(e); });
  // With no replacement implementation the spy invokes the original registry.
  const spy = t.mock.method(ToolRegistry.prototype, "execute");
  const result = await session.run("请列出工作空间中的 PDF 文件，然后计算第二份文件的 SHA-256，给出完整的 64 位十六进制值。");
  if (result.status !== "completed") assert.fail(result.error.code);
  assert.equal(result.provider, "deepseek");
  const call = spy.mock.calls.find(c => c.arguments[0] === "inspect_document");
  assert.ok(call);
  const reply = await call.result;
  assert.ok(reply?.ok);
  const ctx = call.arguments[2];
  assert.equal(ctx.runId, result.runId);
  assert.equal(ctx.sessionId, session.snapshot().sessionId);
  assert.deepEqual(call.arguments[1], { fileId: reply.data.fileId });
  assert.equal(reply.data.fileName, names[1]);
  assert.equal(reply.data.sizeBytes, size);
  assert.equal(reply.data.sha256, hash);
  assert.ok(events.some(e => e.type === "tool.completed" && e.payload.toolName === "list_workspace_files"));
  assert.deepEqual(events.filter(e => e.runId === result.runId && "toolName" in e.payload &&
    e.payload.toolName === "inspect_document" && e.payload.toolCallId === ctx.toolCallId).map(e => e.type),
    ["tool.started", "tool.completed"]);
  assert.ok(result.modelRequests >= 3 && result.usage?.totalTokens);
  assert.ok(result.message.text.toLowerCase().includes(hash));
});
