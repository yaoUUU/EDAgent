import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ToolData } from "#contracts";
import { createWorkspace } from "#template-config";
import { pdf } from "./fixtures.js";

// A non-sensitive, reproducible workspace for CLI acceptance. No model calls.
await mkdir(".runtime", { recursive: true });
const root = await mkdtemp(resolve(".runtime/pdf-demo-"));
const input = join(root, "input");
await mkdir(input);
await writeFile(join(input, "01 说明.pdf"), pdf("演示说明"), { flag: "wx" });
await writeFile(join(input, "02 检查记录.pdf"), pdf("封面", { text: "检查记录", grids: 2 }, "验收意见"), { flag: "wx" });

const { registry } = createWorkspace(root, 20, text => text);
const ctx = { runId: randomUUID(), sessionId: randomUUID(), signal: new AbortController().signal };
async function run(name: string, args: ToolData) {
  const result = await registry.execute(name, args, { ...ctx, toolCallId: randomUUID() });
  if (!result.ok) throw new Error(result.error);
  return result.data;
}
const { files } = await run("list_workspace_files", { extension: "pdf" });
if (!Array.isArray(files) || files.length !== 2) throw new Error("未找到两份示例文件");
const { artifactId, summary } = await run("scan_pdf", { fileId: files[1].fileId });
const page = await run("get_pdf_page", { artifactId, page: 2 });
if (page.text !== "检查记录" || page.candidateTableCount !== 2) throw new Error("示例解析不符");
console.log(JSON.stringify({ root, artifactId, summary }, null, 2));
