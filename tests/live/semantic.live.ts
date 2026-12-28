import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { createAgentRuntime, createAgentSession } from "#harness";
import { createPiAdapter } from "#pi-adapter";
import { createModelConfiguration, createWorkspace, systemPrompt, type InventoryDraft, type ReviewItem } from "#template-config";

const sha = "db57ab50a4f3408fbc0985f513686155d67d04babb76e25c49838a121dbdcfec";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

for (const scope of [[47, 48], [153, 154], [19, 23]]) test("在线编目 DB33 " + scope.join("、"), async t => {
  const { source, sanitize, modelTimeoutMs, bailianThinking } = createModelConfiguration(undefined, process.env, true);
  const lab = resolve(process.env.EDAGENT_LAB_DIR?.trim() || "../EDAgent-Lab");
  await mkdir(".runtime", { recursive: true });
  const root = await mkdtemp(resolve(".runtime/semantic-live-"));
  await mkdir(join(root, "input"));
  const pdf = join(root, "input/1197.pdf");
  await copyFile(join(lab, "experiments/EXP-002-DB33-1197/source/1197.pdf"), pdf);
  assert.equal(digest(await readFile(pdf)), sha);
  const adapter = createPiAdapter({ systemPrompt }, source);
  const local = createWorkspace(root, 10, sanitize);
  const attempts: { args: unknown; failure?: string }[] = [];
  const submission = local.registry.get("submit_inventory_draft");
  assert.ok(submission);
  const execute = submission.execute.bind(submission);
  t.mock.method(submission, "execute", async (...[args, context]: Parameters<typeof execute>) => {
    const attempt: (typeof attempts)[number] = { args: JSON.parse(JSON.stringify(args,
      (_, value: unknown) => typeof value === "string" ? sanitize(value) : value)) };
    attempts.push(attempt);
    try {
      return await execute(args, context);
    } catch (error) {
      if (error instanceof Error && ["evidence_required", "evidence_mismatch"].includes(error.message))
        attempt.failure = sanitize(error.stack ?? error.message);
      throw error;
    }
  });
  const session = createAgentSession(createAgentRuntime(adapter, {
    ...local, maxToolCalls: 16, modelTimeoutMs, sanitize,
  }));
  const tools: string[] = [], errors: string[] = [], ids: string[] = [];
  session.subscribe(e => {
    if (e.type === "tool.started") tools.push(e.payload.toolName);
    if (e.type === "tool.failed") errors.push(e.payload.error ?? "unknown");
    if (e.type === "tool.completed" && e.payload.toolName === "submit_inventory_draft" && e.payload.committedId)
      ids.push(e.payload.committedId);
  });
  const run = await session.run("请对工作区第一份 PDF 的物理页 " + scope.join("、") +
    " 做工程表格编目并保存局部草稿。可一次扫描覆盖范围，允许读取所选页正文、候选和单元格。按技能分别提供分类和现场空白模板制模依据，" +
    "核对题名、表号、页脚、填写编号与跨页归属，记录归并或独立理由。异常网格核查末格与周边条文。本轮最多16次工具调用。逐一核对全部候选，不漏掉同页其他表。查询限定在授权页内。精简查询，预留纠错次数。每片段选1至2个非空格，短引文逐字复制；各项依据复用这些格号，refs 每项一格，归并依据用两端各一格。表号不带表字，题名不带表号，填写编号保留整行含编号二字。")
    .finally(() => session.dispose());
  const report = { root, provider: run.provider, model: run.model, bailianThinking, status: run.status,
    runError: run.status === "completed" ? undefined : run.error.code, modelRequests: run.modelRequests,
    toolCalls: run.toolCalls, tools, errors, usage: run.usage, durationMs: run.metrics.durationMs, ids };
  t.diagnostic(JSON.stringify(report));
  await writeFile(join(root, "run.json"), JSON.stringify({ scope, ...report }, null, 2), { flag: "wx" });
  await writeFile(join(root, "submissions.json"), JSON.stringify(attempts, null, 2), { flag: "wx" });
  if (run.status !== "completed") assert.fail(run.error.code);
  assert.equal(run.provider, source.model.provider);
  assert.equal(run.model, source.model.id);
  assert.equal(run.coverage.totalTokens, run.modelRequests);
  assert.ok(run.usage?.totalTokens && tools.includes("load_skill") && run.toolCalls <= 16);
  assert.equal(ids.length, 1);
  assert.ok(run.committedIds.includes(ids[0]));
  const dir = join(root, "artifacts", ids[0]);
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  const checked = async (name: string) => {
    const bytes = await readFile(join(dir, name));
    assert.equal(digest(bytes), manifest.fileSha256[name]);
    return JSON.parse(bytes.toString("utf8"));
  };
  const d: InventoryDraft = await checked("inventory.json");
  const reviews: ReviewItem[] = await checked("review-items.json");
  t.diagnostic(JSON.stringify({ tables: d.tables, links: d.links, review: reviews.map(r => r.reasonCode) }));
  assert.equal(d.source.sourceSha256, sha);
  assert.deepEqual(d.scope, scope);
  assert.equal(d.schemaVersion, 3);
  assert.ok(d.tables.every(x => x.templateBasis && x.classificationBasis && x.decisionStatus !== "human_confirmed"));
  const expected = scope[0] === 47 ? [["p47-t0,p48-t0", "5.2.5", "engineering_record", "yes"],
    ["p48-t1", "5.3.4", "parameter_standard", "no"]] : scope[0] === 153 ?
    [["p154-t0", "10.2.5", "parameter_standard", "no"], ["p154-t1", "10.2.6", "engineering_record", "yes"]] :
    [["p19-t0", "4.2.5", "engineering_record", "yes"], ["p23-t0", "4.4.5", "engineering_record", "yes"]];
  assert.deepEqual(d.tables.map(x => [x.fragmentIds.join(","), x.tableNumber, x.category, x.shouldCreateTemplate]).sort(), expected);
  if (scope[0] === 47) assert.ok(d.links.some(l => l.outcome === "merge" && l.support));
  if (scope[0] === 153) {
    assert.ok(d.evidence.some(e => e.evidenceType === "title" && e.physicalPage === 153 && e.relatedCandidateId === "p154-t0"));
    assert.ok(d.evidence.some(e => e.candidateId === "p154-t0" && e.cellId === "c73"));
    assert.ok(reviews.some(r => r.reasonCode === "grid_needs_review" && r.relatedFragmentIds.includes("p154-t0")));
  }
});
