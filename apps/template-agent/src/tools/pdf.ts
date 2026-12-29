import { fileURLToPath } from "node:url";
import { ToolFailure, type ToolData, type ToolDefinition, type ToolRegistry } from "@edagent/harness";
import { PythonError, PythonRunner } from "@edagent/python-runner";
import type { AuthorizedRead } from "./inspect-document.js";
import { publishGrid, publishScan, readGrid, readPage, verifiedPage, type Artifact, type GridArtifact } from "./pdf-artifacts.js";
import { matchesPage, pageModes, pageRequest, projectPage, tableLimit, textLimit, type PageCursor } from "./pdf-page.js";
import { count, digest, maxPages, parseHeader, type Candidate } from "./pdf-protocol.js";
import { gridFields, matchesGrid, projectGrid } from "./pdf-grid.js";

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
  allowsPage(args: ToolData): boolean;
  observePage(data: ToolData): void;
  scanArgs(args: ToolData): ToolData;
  find(id: unknown, sessionId: string): Artifact | undefined;
  select(fileId: string, artifact?: Artifact, cursor?: PageCursor, candidates?: Candidate[]): void;
  allowsGrid(fileId: string, extractionPage?: number): boolean;
  grid(id: unknown, sessionId: string): GridArtifact | undefined;
  cachedGrid?(scan: Artifact, candidateId: string): GridArtifact | undefined;
  selectGrid(ref: GridArtifact, query?: ToolData, result?: ToolData): void;
}

export function registerPdf(registry: ToolRegistry, access: Access) {
  const { schema, idField, authorizedRead, scanTimeoutMs } = access;
  const runner = new PythonRunner({ executable: access.executable,
    directory: fileURLToPath(new URL("../../python", import.meta.url)), scripts: { pdf: "pdf_scan.py" } });
  const physical = { type: "integer", minimum: 1, maximum: maxPages } as const;

  function parse(args: ToolData, signal: AbortSignal, writeFd?: number, grid?: { candidate: Candidate; sourceSha256: string }) {
    return authorizedRead(args.fileId, signal, async (readFd, size) => {
      const scan = writeFd !== undefined;
      try {
        const { data } = await runner.run("pdf", { size, scan, startPage: args.startPage, endPage: args.endPage, ...grid },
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
      args = access.scanArgs(args);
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

  registry.register({
    name: "get_pdf_page", awaitCleanup: true,
    description: "读取已扫描的一个物理页。指定 mode 为 summary（候选数量）、text（文字）、tables（候选网格）或 all（两者，默认）。" +
      "仅传所选范围的分页参数。文字 offset/limit 按 Unicode 码点计，候选 candidateOffset/candidateLimit 按片段计，偏移从 0 起。",
    parameters: schema({ artifactId: idField, page: physical, mode: { type: "string", enum: pageModes },
      offset: { type: "integer", minimum: 0, maximum: 200000 }, limit: { type: "integer", minimum: 1, maximum: textLimit },
      candidateOffset: { type: "integer", minimum: 0, maximum: 1000 },
      candidateLimit: { type: "integer", minimum: 1, maximum: tableLimit } }, "artifactId", "page"),
    async execute(args, { sessionId, signal }) {
      const request = pageRequest(args);
      if (!request || !access.allowsPage(args)) throw new ToolFailure("invalid_arguments");
      const artifact = access.find(args.artifactId, sessionId);
      if (!artifact) throw new ToolFailure("stale_reference");
      await access.lookup(artifact.fileId);
      const page = await readPage(access.parent, artifact, Number(args.page), signal);
      await access.lookup(artifact.fileId);
      signal.throwIfAborted();
      const cursor: PageCursor = { fileId: artifact.fileId, artifactId: artifact.artifactId,
        physicalPage: page.physicalPage, mode: request.mode };
      const data = projectPage(page, cursor, request, access.sanitize);
      access.observePage(data);
      if (page.status === "completed") access.select(artifact.fileId, artifact, cursor, data.candidateTables as Candidate[] | undefined);
      return data;
    },
    validateResult: matchesPage,
  });

  function parentScan(id: unknown, sessionId: string, extractionPage?: number) {
    const scan = access.find(id, sessionId);
    if (!scan || !access.allowsGrid(scan.fileId, extractionPage)) throw new ToolFailure("stale_reference");
    return scan;
  }

  registry.register({
    name: "extract_pdf_grid", timeoutMs: scanTimeoutMs, awaitCleanup: true,
    description: "先用 get_pdf_page 的 tables 模式定位候选。按同一文件的扫描 artifactId、物理页和实际 candidateId 提取单个网格并保存原稿证据。只返回摘要。候选不匹配需重扫。",
    parameters: schema({ artifactId: idField, physicalPage: physical, candidateId: idField },
      "artifactId", "physicalPage", "candidateId"),
    async execute(args, { sessionId, signal }) {
      const scan = parentScan(args.artifactId, sessionId, Number(args.physicalPage));
      const { fileId, sourceSha256 } = scan;
      await access.lookup(fileId);
      const page = await readPage(access.parent, scan, Number(args.physicalPage), signal);
      if (page.status !== "completed") throw new ToolFailure("pdf_parse_failed");
      const target = page.candidateTables.find(c => c.candidateId === args.candidateId);
      if (!target) throw new ToolFailure("invalid_arguments");
      const cached = access.cachedGrid?.(scan, target.candidateId);
      if (cached) {
        const { summary } = await readGrid(access.parent, cached, "summary", signal);
        await access.lookup(fileId);
        signal.throwIfAborted();
        access.selectGrid(cached);
        return summary;
      }
      const result = await publishGrid(access.parent, scan, target, signal, async fd => {
        const { header, stream } = await parse({ fileId }, signal, fd, { candidate: target, sourceSha256 });
        if (header.sourceSha256 !== sourceSha256) throw new ToolFailure("stale_reference");
        if (!stream || header.pageCount !== scan.pageCount) throw new ToolFailure("candidate_mismatch");
        return stream;
      }, async () => {
        await verifiedPage(access.parent, scan, page.physicalPage, signal);
        await access.lookup(fileId);
      });
      access.selectGrid(result.artifact);
      return result.data;
    },
    committedId: data => String(data.gridArtifactId),
    validateResult: (d, a) => typeof d.gridArtifactId === "string" && d.scanArtifactId === a.artifactId &&
      d.physicalPage === a.physicalPage && d.candidateId === a.candidateId && digest(d.sourceSha256) &&
      count(d.cellCount) && d.cellCount > 0 && (d.validationStatus === "valid" || d.validationStatus === "needs_review"),
  });

  registry.register({
    name: "get_pdf_grid", awaitCleanup: true,
    description: "按网格 gridArtifactId 查询。summary 默认摘要，structure 仅几何，cells 含文字，evidence 按字形、边线、图片依次分页。行列零基含两端，offset 从0起，limit 默认20最多100。可按 cellId 或行列筛选，相交合并格只返回一次。超长文字按 cellId 与 textOffset 续读。",
    parameters: schema({ gridArtifactId: idField, ...gridFields }, "gridArtifactId"),
    async execute(args, { sessionId, signal }) {
      const ref = access.grid(args.gridArtifactId, sessionId);
      if (!ref) throw new ToolFailure("stale_reference");
      const scan = parentScan(ref.scanArtifactId, sessionId);
      await access.lookup(ref.fileId);
      await verifiedPage(access.parent, scan, ref.physicalPage, signal);
      const result = await readGrid(access.parent, ref, String(args.mode ?? "summary"), signal);
      const data = projectGrid(result, args, access.sanitize);
      await access.lookup(ref.fileId);
      signal.throwIfAborted();
      access.selectGrid(ref, args, data);
      return data;
    },
    validateResult: matchesGrid,
  });
}
