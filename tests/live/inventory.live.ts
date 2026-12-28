import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { AgentEvent, ToolContext, ToolData, ToolResult } from "#contracts";
import { createAgentRuntime, createAgentSession } from "#harness";
import { createDeepSeekProvider, createPiAdapter } from "#pi-adapter";
import { createWorkspace, skills, systemPrompt, type InventoryDraft, type Proposal, type ReviewItem } from "#template-config";
import { workspace } from "../fixtures/workspace.js";
import { assertBusinessSuggestion, assertCorrectedReference, assertReplyPhysicalPage, examples, inventoryAcceptancePrompt,
  seededCell, submitTool as submit, type InventoryTrace } from "../inventory/acceptance.js";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

for (const example of examples) test("DeepSeek " + example.label, async t => {
  // Never use EDAGENT_WORKSPACE_DIR or the Lab reference PDFs in this paid test.
  const { root, input, names } = await workspace(t);
  const file = join(input, names[0]);
  const source = example.source();
  await writeFile(file, source);
  await unlink(join(input, names[1]));
  const sourceSha256 = digest(source);
  const key = process.env.DEEPSEEK_API_KEY?.trim() ?? "";
  const provider = createDeepSeekProvider(key, process.env.EDAGENT_MODEL?.trim());
  const local = createWorkspace(root, 10, text => text.replaceAll(key, "[已隐藏]"));
  const { registry } = local;
  const trace: InventoryTrace[] = [];
  const execute = registry.execute.bind(registry);
  // Record the model's proposal and forward its arguments unchanged.
  t.mock.method(registry, "execute", (name: string, args: unknown, ctx: ToolContext, timeout?: number) => {
    if (name === submit && registry.accepts(name, args))
      trace.push({ type: "proposal", callId: ctx.toolCallId, args: structuredClone(args) as ToolData & Proposal });
    return execute(name, args, ctx, timeout);
  });

  // Observe the actual ToolResults passed back to DeepSeek, independently of
  // the terminal text and any final answer rendered from a committed artifact.
  const responses = new Map<string, { name: string; result: ToolResult }>();
  const adapter = createPiAdapter({ systemPrompt }, { ...provider, streamFn(model, request, options) {
    for (const msg of request.messages) {
      if (msg.role !== "toolResult" || msg.content[0]?.type !== "text" || responses.has(msg.toolCallId)) continue;
      const result: ToolResult = JSON.parse(msg.content[0].text);
      responses.set(msg.toolCallId, { name: msg.toolName, result });
      trace.push({ type: "result", callId: msg.toolCallId, name: msg.toolName, result });
    }
    return provider.streamFn(model, request, options);
  } });
  const raw = t.mock.method(adapter, "run");
  const session = createAgentSession(createAgentRuntime(adapter, { ...local, maxToolCalls: example.maxToolCalls, modelTimeoutMs: 120000 }));
  t.after(() => session.dispose());
  const events: AgentEvent[] = [];
  session.subscribe(e => { events.push(e); });
  const run = await session.run(inventoryAcceptancePrompt(example.correction, true));
  const starts = events.filter(e => e.type === "tool.started");
  const ends = events.filter(e => e.type === "tool.completed");
  const loads = ends.filter(e => e.payload.toolName === "load_skill" && e.payload.metadata?.alreadyLoaded === false);
  const failures = events.filter(e => e.type === "tool.failed");
  const draftSuggestions = [...responses.values()].flatMap(({ name, result }) =>
    name === submit && result.ok ? [result.data.tables] : []);
  t.diagnostic(JSON.stringify({ model: run.model, status: run.status, modelRequests: run.modelRequests,
    toolCalls: run.toolCalls, tools: starts.map(e => e.payload.toolName), errors: failures.map(e => e.payload.error),
    skillLoads: loads.length, proposalCount: trace.filter(event => event.type === "proposal").length, draftSuggestions,
    usage: run.usage, durationMs: run.metrics.durationMs }));
  if (run.status !== "completed") assert.fail(run.error.code);
  assert.equal(run.provider, "deepseek");
  assert.equal(starts.length, run.toolCalls);
  assert.equal(run.coverage.totalTokens, run.modelRequests);
  assert.ok(run.usage?.totalTokens && run.toolCalls <= example.maxToolCalls);
  assert.ok(events.every(e => e.runId === run.runId));
  assert.equal(events.at(-1)?.type, "run.completed");
  assert.equal(loads.length, 1);
  const skill = skills.find(s => s.name === "engineering-form-inventory")!;
  assert.partialDeepStrictEqual(loads[0].payload, { sessionId: session.snapshot().sessionId,
    metadata: { skillName: skill.name, skillVersion: skill.version, sourceHash: skill.sourceHash } });
  const successful = (tool: string) => [...responses.values()].flatMap(({ name, result }) =>
    name === tool && result.ok ? [result.data] : []);
  const loaded = successful("load_skill")[0];
  assert.ok(typeof loaded?.instructions === "string" && loaded.instructions.includes(submit));
  assert.equal(loaded.sourceHash, skill.sourceHash);
  for (const tool of skill.requiredTools) assert.ok(successful(tool).length, tool);
  const submissions = successful(submit);
  assert.equal(submissions.length, 1);
  const result = submissions[0];
  const { inventoryArtifactId } = result;
  assert.ok(typeof inventoryArtifactId === "string" && run.committedIds.includes(inventoryArtifactId));
  const write = ends.find(e => e.payload.toolName === submit && e.payload.committedId === inventoryArtifactId);
  assert.ok(write);
  let correction;
  if (example.correction) {
    assert.ok(failures.some(e => e.payload.toolName === submit && e.payload.error === "evidence_mismatch"));
    correction = assertCorrectedReference(trace, write.payload.toolCallId);
    t.diagnostic(JSON.stringify({ correction, error: "evidence_mismatch", verifiedAgainstReadAfterRejection: true }));
  } else {
    assert.equal(trace.filter(event => event.type === "proposal").length, 1);
    assert.ok(!failures.some(event => event.payload.toolName === submit));
  }
  assert.deepEqual(run.committedIds, ends.flatMap(e => e.payload.committedId ?? []));
  const reply = await raw.mock.calls[0].result;
  assert.ok(reply?.status === "completed");
  assert.ok(reply.message.text.includes(inventoryArtifactId));
  assertReplyPhysicalPage(reply.message.text, 1);
  assert.match(reply.message.text, /题名|标题/);
  assert.ok(/复核|待核|未决|待确认|待查/.test(run.message.text));

  const artifacts = join(root, "artifacts");
  assert.deepEqual((await readdir(artifacts)).sort(), [...run.committedIds].sort());
  const checked = async (id: string, name: string, hash: string) => {
    const bytes = await readFile(join(artifacts, id, name));
    assert.equal(digest(bytes), hash);
    return JSON.parse(bytes.toString("utf8"));
  };
  const manifest = JSON.parse(await readFile(join(artifacts, inventoryArtifactId, "manifest.json"), "utf8"));
  assert.partialDeepStrictEqual(manifest, { schemaVersion: 2, inventoryArtifactId, sourceSha256, requestedScope: [1],
    scope: [1], missingPages: [], status: "draft",
    skillName: skill.name, skillVersion: skill.version, skillSourceHash: skill.sourceHash });
  const draft: InventoryDraft = await checked(inventoryArtifactId, "inventory.json", manifest.fileSha256["inventory.json"]);
  const reviews: ReviewItem[] = await checked(inventoryArtifactId, "review-items.json", manifest.fileSha256["review-items.json"]);
  assert.partialDeepStrictEqual(result, { scope: [1], status: "draft", tableCount: 1, fragmentCount: 1, reviewCount: reviews.length });
  assert.equal(reviews.every(r => r.status === "pending"), true);
  assert.ok(reviews.some(r => r.reasonCode === "missing_title"));
  assert.ok(!reviews.some(r => r.reasonCode === "insufficient_classification_evidence"), "the chosen quote must support the classification");
  assert.equal(draft.tables.length, 1);
  assert.equal(draft.tables[0].decisionStatus, "needs_review");
  assertBusinessSuggestion(draft.tables[0], example);
  const { scanArtifactId } = draft.source;
  const scan = await checked(scanArtifactId, "manifest.json", manifest.scanManifestSha256);
  assert.equal(scan.sourceSha256, sourceSha256);
  const page = await checked(scanArtifactId, "pages/0001.json", scan.pageSha256["0001.json"]);
  const cell = draft.evidence.find(e => e.evidenceType === "cell");
  assert.ok(cell?.gridArtifactId && cell.cellId && cell.quote && cell.cellId !== seededCell);
  if (correction) assert.equal(cell.cellId, correction.after);
  assert.ok(draft.tables[0].evidenceRefs.includes(cell.evidenceId));
  assert.equal(cell.candidateId, page.candidateTables[0].candidateId);
  const id = cell.gridArtifactId;
  const gridManifest = await checked(id, "manifest.json", manifest.gridManifestSha256[id]);
  assert.partialDeepStrictEqual(gridManifest, { scanArtifactId, sourceSha256, candidateId: cell.candidateId });
  const grid = await checked(id, "grid.json", gridManifest.fileSha256["grid.json"]);
  const original = grid.cells.find((c: ToolData) => c.cellId === cell.cellId);
  assert.equal(typeof cell.textOffset, "number");
  assert.equal(Array.from(String(original.text)).slice(cell.textOffset,
    cell.textOffset! + Array.from(cell.quote).length).join(""), cell.quote);
  assert.ok(successful("get_pdf_grid").some(g => g.gridArtifactId === id && Array.isArray(g.cells) &&
    g.cells.some(c => c.cellId === cell.cellId && c.text.includes(cell.quote))));
  assert.equal(digest(await readFile(file)), sourceSha256);
  t.diagnostic(JSON.stringify({ category: draft.tables[0].category, decision: draft.tables[0].shouldCreateTemplate,
    correction, reviewCodes: reviews.map(r => r.reasonCode), verifiedCell: cell.cellId, quote: cell.quote }));
});
