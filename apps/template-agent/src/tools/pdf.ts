import { fileURLToPath } from "node:url";
import { ToolFailure, type ToolData, type ToolDefinition, type ToolRegistry } from "@edagent/harness";
import { PythonError, PythonRunner } from "@edagent/python-runner";
import type { AuthorizedRead } from "./inspect-document.js";
import { publishScan, readPage, type Artifact } from "./pdf-artifacts.js";
import { maxPages, parseHeader } from "./pdf-protocol.js";

type Parameters = ToolDefinition["parameters"];
interface Access {
  executable?: string;
  scanTimeoutMs: number;
  schema(properties: Parameters["properties"], ...required: string[]): Parameters;
  idField: { type: "string"; maxLength: number };
  authorizedRead: AuthorizedRead;
  lookup(id: string): Promise<unknown>;
  parent(): string;
  sanitize(text: string): string;
  find(id: unknown, sessionId: string): Artifact | undefined;
  select(fileId: string, artifact?: Artifact, page?: number): void;
}

export function registerPdf(registry: ToolRegistry, access: Access) {
  const { schema, idField, authorizedRead, scanTimeoutMs } = access;
  const runner = new PythonRunner({ executable: access.executable,
    directory: fileURLToPath(new URL("../../python", import.meta.url)), scripts: { pdf: "pdf_scan.py" } });
  const physical = { type: "integer", minimum: 1, maximum: maxPages } as const;

  function parse(args: ToolData, signal: AbortSignal, writeFd?: number) {
    return authorizedRead(args.fileId, signal, async (readFd, size) => {
      const scan = writeFd !== undefined;
      try {
        const { data } = await runner.run("pdf", { size, scan, startPage: args.startPage, endPage: args.endPage },
          { signal, readFd, writeFd, timeoutMs: "parent" });
        return parseHeader(data, size, scan);
      } catch (error) {
        if (error instanceof PythonError) throw new ToolFailure(error.code);
        throw error;
      }
    });
  }

  registry.register({
    name: "inspect_pdf", parameters: schema({ fileId: idField }, "fileId"), awaitCleanup: true,
    description: "用解析器打开授权 PDF，读取物理页数、首页尺寸和文件摘要。未解析每页内容。",
    async execute(args, { signal }) {
      const { header, fileId, fileName, extension } = await parse(args, signal);
      signal.throwIfAborted();
      access.select(fileId);
      return { ...header, fileId, fileName, extension };
    },
    validateResult: d => typeof d.fileId === "string" && typeof d.canOpen === "boolean" &&
      d.allPagesParsed === false && Number.isSafeInteger(d.pageCount),
  });

  registry.register({
    name: "scan_pdf", timeoutMs: scanTimeoutMs, awaitCleanup: true,
    description: "逐页扫描授权 PDF，返回本地解析产物 ID、统计和候选网格片段数。物理页从 1 起，含两端，默认全篇。无正文。",
    parameters: schema({ fileId: idField, startPage: physical, endPage: physical }, "fileId"),
    async execute(args, { signal, sessionId }) {
      const startPage = Number(args.startPage ?? 1);
      if (args.endPage !== undefined && Number(args.endPage) < startPage) throw new ToolFailure("invalid_arguments");
      const result = await publishScan(access.parent, sessionId, signal, async fd => {
        const { header, stream, fileId, fileName } = await parse(args, signal, fd);
        const endPage = Number(args.endPage ?? header.pageCount);
        if (!stream || startPage > endPage || endPage > header.pageCount) throw new ToolFailure("invalid_result");
        return { source: { ...header, fileId, fileName }, stream, requestedRange: { startPage, endPage } };
      }, access.lookup);
      access.select(result.artifact.fileId, result.artifact);
      return result.data;
    },
    committedId: data => String(data.artifactId),
    validateResult: d => typeof d.artifactId === "string" && (d.status === "completed" || d.status === "partial"),
  });

  const textLimit = 4000;
  const tableLimit = 20;
  registry.register({
    name: "get_pdf_page", awaitCleanup: true,
    description: "读取已扫描的一个物理页并向模型返回正文、候选网格。文字 offset/limit、候选 candidateOffset/candidateLimit 从偏移 0 分页。",
    parameters: schema({ artifactId: idField, page: physical,
      offset: { type: "integer", minimum: 0, maximum: 200000 }, limit: { type: "integer", minimum: 1, maximum: textLimit },
      candidateOffset: { type: "integer", minimum: 0, maximum: 1000 },
      candidateLimit: { type: "integer", minimum: 1, maximum: tableLimit } }, "artifactId", "page"),
    async execute(args, { sessionId, signal }) {
      const artifact = access.find(args.artifactId, sessionId);
      if (!artifact) throw new ToolFailure("stale_reference");
      await access.lookup(artifact.fileId);
      const page = await readPage(access.parent, artifact, Number(args.page), signal);
      await access.lookup(artifact.fileId);
      signal.throwIfAborted();
      const safe = access.sanitize(page.text);
      const chars = Array.from(safe);
      const offset = Number(args.offset ?? 0);
      const candidateOffset = Number(args.candidateOffset ?? 0);
      if (offset > chars.length || candidateOffset > page.candidateTableCount) throw new ToolFailure("invalid_arguments");
      const end = offset + Number(args.limit ?? textLimit);
      const last = candidateOffset + Number(args.candidateLimit ?? tableLimit);
      access.select(artifact.fileId, artifact, page.physicalPage);
      return { ...page, artifactId: artifact.artifactId, text: chars.slice(offset, end).join(""),
        redacted: safe !== page.text, offset, textLength: chars.length, truncated: end < chars.length,
        nextOffset: end < chars.length ? end : null,
        candidateTables: page.candidateTables.slice(candidateOffset, last), candidateOffset,
        candidatesTruncated: last < page.candidateTableCount,
        nextCandidateOffset: last < page.candidateTableCount ? last : null };
    },
    validateResult: d => typeof d.artifactId === "string" && typeof d.text === "string" &&
      Array.isArray(d.candidateTables) && d.candidateTables.length <= tableLimit,
  });
}
