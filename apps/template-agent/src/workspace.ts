import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { registerTemplateTools } from "./template/tools.js";
import type { TemplateService } from "./template/service.js";
import { inspectionTool, type AuthorizedRead } from "./tools/inspect-document.js";
import { registerPdf } from "./tools/pdf.js";
import { registerSkills, type SkillInfo } from "./skills/index.js";
import { draftDelivery, inventoryTool } from "./inventory/tool.js";
import { observePage, observeGrid, type Observations } from "./inventory/observations.js";
import type { BoundaryContext } from "./inventory/task-context.js";
import type { PageCursor } from "./tools/pdf-page.js";
import { allowsPage, inventoryPages, pageIntent, pageNumber, type PageIntent } from "./pdf-page-intent.js";
import { requirePage } from "./pdf-page-query.js";
import { makeGridCursor, requireGrid, type GridCursor } from "./pdf-grid-query.js";
import { artifactReceipt, type Artifact, type ArtifactReceipt, type GridArtifact } from "./tools/pdf-artifacts.js";
import type { Candidate } from "./tools/pdf-protocol.js";
import { linkSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { access, constants, lstat, open, opendir, unlink } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { ToolFailure, ToolRegistry, type ToolData, type ToolDefinition } from "@edagent/harness";

const maxFiles = 50;

function sameFile(a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) {
  return a.dev === b.dev && a.ino === b.ino;
}
interface Entry {
  fileId: string;
  name: string;
  extension: string;
  size: number;
  modifiedAt: string;
  fingerprint: string;
}
interface Snapshot {
  observations?: Observations;
  files: Entry[];
  listed?: true;
  selected?: string;
  artifacts?: Artifact[];
  cursor?: PageCursor;
  candidates?: Candidate[];
  grids?: GridArtifact[];
  gridCursor?: GridCursor;
}

function metadata({ fileId, name, extension, size, modifiedAt }: Entry) {
  return { fileId, name, extension, size, modifiedAt };
}

function schema(properties: ToolDefinition["parameters"]["properties"], ...required: string[]): ToolDefinition["parameters"] {
  return { type: "object", properties, required, additionalProperties: false };
}

function fingerprint(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join("/");
}

export function createWorkspace(directory: string, maxTables: number, sanitize: (text: string) => string,
  executable = process.env.EDAGENT_PYTHON_EXECUTABLE, scanTimeoutMs = 180000, templateService?: TemplateService) {
  const root = resolve(directory);
  const registry = new ToolRegistry();
  let saved: Snapshot = { files: [] };
  let current = saved;
  let optionalRead: PageIntent | undefined;
  let scope: number[] | undefined;
  let request: { text: string; write: boolean; listing?: readonly Entry[] } | undefined;
  let batch: { scan: Artifact; candidates: ReadonlySet<string>; receipt?: ArtifactReceipt;
    boundarySources: BoundaryContext["sources"] } | undefined;
  const inventoryGrids = new Map<string, GridArtifact>();
  const inScope = (page: number) => !scope || scope.includes(page);

  // Resolve ordinals against the prior listing, or the first list of this turn
  // for requests that do not explicitly refer to a prior listing.
  function allowedSource(id: unknown) {
    if (batch) return id === batch.scan.fileId;
    if (!scope || !request) return true;
    const { text, listing = [] } = request;
    const file = current.files.find(f => f.fileId === id && f.extension === "pdf");
    if (!file) return false;
    const sameSource = (entry?: Entry) => entry?.name === file.name && entry.fingerprint === file.fingerprint;
    const listedPdfs = listing.filter(f => f.extension === "pdf");
    const named = listedPdfs.filter(f => text.includes(f.name));
    if (named.length) return named.length === 1 && sameSource(named[0]);
    const ordinal = /第\s*([0-9一二两三四五六七八九十]+)\s*(?:份|个文件|个\s*PDF)/i.exec(text);
    if (ordinal) return sameSource(listing[Number(pageNumber(ordinal[1])) - 1]);
    const namedNow = current.files.filter(f => f.extension === "pdf" && text.includes(f.name));
    if (namedNow.length) return namedNow.length === 1 && sameSource(namedNow[0]);
    const selected = saved.files.find(f => f.fileId === saved.selected);
    if (selected) return sameSource(selected);
    return listedPdfs.length === 1 && sameSource(listedPdfs[0]);
  }
  let resumeMode: PageCursor["mode"] | undefined;
  const writes = new Map<string, { signature: string; task: ToolData }>();

  function select(selected: string, artifact?: Artifact, cursor?: PageCursor, candidates?: Candidate[]) {
    const artifacts = artifact ? [artifact, ...(current.artifacts ?? []).filter(a => a !== artifact)].slice(0, 8)
      : current.artifacts;
    const previous = current.cursor;
    // A scan (artifact without a read) invalidates both positions. Metadata for the same file does not.
    if (previous?.fileId === selected) {
      if (!artifact) {
        cursor = previous;
        candidates = current.candidates;
      }
      else if (cursor && cursor.artifactId === previous.artifactId && cursor.physicalPage === previous.physicalPage)
        // The last chunk may contain just one unfinished stream of an explicit "all" read.
        cursor = { ...previous, ...cursor, mode: resumeMode ?? cursor.mode };
    }
    const grids = current.grids?.filter(ref => artifacts?.some(a => a.artifactId === ref.scanArtifactId));
    const gridCursor = selected === current.selected && !artifact ? current.gridCursor : undefined;
    current = { ...current, selected, artifacts, cursor, candidates, grids, gridCursor };
  }

  function folder(name: "input" | "tasks" | "temp" | "output" | "artifacts" | "inventory-tasks") {
    try {
      mkdirSync(root, { recursive: true });
      if (lstatSync(root).isSymbolicLink()) throw new Error();
      const path = join(root, name);
      try { mkdirSync(path); } catch (e) {
        if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
      }
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.isSymbolicLink() ||
          relative(realpathSync.native(root), realpathSync.native(path)) !== name) throw new Error();
      return path;
    } catch {
      throw new ToolFailure("workspace_error");
    }
  }

  function verifyInputPath(name: string, path: string) {
    if (relative(realpathSync.native(folder("input")), realpathSync.native(path)) !== name)
      throw new ToolFailure("stale_reference");
  }

  function sourceFingerprint(stat: BigIntStats) {
    if (!stat.isFile() || stat.nlink !== 1n || stat.isSymbolicLink()) throw new ToolFailure("stale_reference");
    return fingerprint(stat);
  }

  async function inspect(name: string, fileId: string): Promise<Entry> {
    const path = join(folder("input"), name);
    const stat = await lstat(path, { bigint: true });
    const stamp = sourceFingerprint(stat);
    verifyInputPath(name, path);
    return { fileId, name, size: Number(stat.size), extension: extname(name).slice(1).toLowerCase(),
      modifiedAt: stat.mtime.toISOString(),
      fingerprint: stamp };
  }

  function verifySourceIdentity(fileId: string) {
    const entry = current.files.find(f => f.fileId === fileId);
    if (entry) {
      try {
        const path = join(folder("input"), entry.name);
        verifyInputPath(entry.name, path);
        const stat = lstatSync(path, { bigint: true });
        if (sourceFingerprint(stat) === entry.fingerprint) return;
      } catch { /* The source is missing or its path changed. */ }
    }
    throw new ToolFailure("stale_reference");
  }

  async function lookup(id: unknown) {
    const entry = current.files.find(f => f.fileId === id);
    if (!entry) throw new ToolFailure("stale_reference");
    try {
      const fresh = await inspect(entry.name, entry.fileId);
      if (fresh.fingerprint === entry.fingerprint) return entry;
    } catch { /* A deleted, replaced or inaccessible source invalidates the reference. */ }
    throw new ToolFailure("stale_reference");
  }

  registry.register({
    name: "list_workspace_files", description: "按文件名顺序列出授权输入文件，可用 extension 过滤扩展名（如 pdf）。",
    parameters: schema({ extension: { type: "string", maxLength: 20 } }),
    async execute({ extension }, { signal }) {
      const filter = String(extension ?? "").toLowerCase().replace(/^\./, "");
      if (extension !== undefined && !/^[a-z0-9]+$/.test(filter)) throw new ToolFailure("invalid_arguments");
      folder("tasks");
      folder("temp");
      folder("output");
      const files: Entry[] = [];
      let truncated = false;
      for await (const item of await opendir(folder("input"))) {
        signal.throwIfAborted();
        const name = item.name;
        if (!item.isFile() || item.isSymbolicLink() || name.startsWith(".") || sanitize(name) !== name ||
            /[\\/:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|[. ]$/.test(name) ||
            (filter && extname(name).slice(1).toLowerCase() !== filter)) continue;
        if (files.length === maxFiles && name > files[maxFiles - 1].name && truncated) continue;
        let entry: Entry;
        try { entry = await inspect(name, randomUUID()); }
        catch (e) {
          if (e instanceof ToolFailure && e.code === "workspace_error") throw e;
          continue;
        }
        files.push(entry);
        files.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        if (files.length > maxFiles) {
          files.pop();
          truncated = true;
        }
      }
      signal.throwIfAborted();
      current = { files, listed: true };
      if (scope && request && request.listing === undefined) request.listing = files;
      return { files: files.map(metadata), truncated, limit: maxFiles };
    },
    validateResult: data => Array.isArray(data.files) && data.files.length <= maxFiles && typeof data.truncated === "boolean",
  });

  const idField = { type: "string", maxLength: 36 } as const;
  registry.register({
    name: "get_document_info", description: "按列表中的 fileId 核实文件大小（字节）、类型、修改时间和可读性。",
    parameters: schema({ fileId: idField }, "fileId"),
    async execute({ fileId }, { signal }) {
      const entry = await lookup(fileId);
      const readable = await access(join(folder("input"), entry.name), constants.R_OK).then(() => true, () => false);
      await lookup(fileId);
      signal.throwIfAborted();
      select(entry.fileId);
      return { ...metadata(entry), readable };
    },
    validateResult: data => typeof data.readable === "boolean" && typeof data.fileId === "string" && Number.isSafeInteger(data.size),
  });

  registry.register({
    name: "create_template_task", description: "仅在用户明确要求时按已确认的文件 ID 创建待处理任务，不制作 Excel。",
    parameters: schema({ sourceFileId: idField, requestedTableCount: { type: "integer", minimum: 1, maximum: maxTables },
      standardNumber: { type: "string", maxLength: 100 }, instructions: { type: "string", maxLength: 1000 } },
      "sourceFileId", "requestedTableCount"),
    async execute(args, { runId, toolCallId, signal }) {
      const key = JSON.stringify([runId, toolCallId]);
      const signature = JSON.stringify(args, Object.keys(args).sort());
      const previous = writes.get(key);
      if (previous) {
        if (previous.signature !== signature) throw new ToolFailure("call_conflict");
        return previous.task;
      }
      const source = await lookup(args.sourceFileId);
      const taskId = randomUUID();
      if (Object.values(args).some(value => typeof value === "string" && sanitize(value) !== value))
        throw new ToolFailure("invalid_arguments");
      const task = { ...args, taskId, sourceFileName: source.name, createdAt: new Date().toISOString(), status: "pending" };
      const target = folder("tasks");
      const staging = join(target, "." + taskId + ".tmp");
      const parent = lstatSync(target, { bigint: true });
      function verifyParent() {
        if (!sameFile(parent, lstatSync(folder("tasks"), { bigint: true })))
          throw new ToolFailure("workspace_error");
      }
      signal.throwIfAborted();
      const handle = await open(staging, "wx", 0o600);
      let identity;
      try {
        try {
          identity = await handle.stat({ bigint: true });
          verifyParent();
          await handle.writeFile(JSON.stringify(task, null, 2), { signal });
          await handle.sync();
        } finally { await handle.close(); }
        await lookup(source.fileId);
        signal.throwIfAborted();
        if (writes.has(key)) throw new ToolFailure("call_conflict");
        // Atomic no-replace publication. No await between the abort check and recording the effect.
        verifyParent();
        const staged = lstatSync(staging, { bigint: true });
        if (!staged.isFile() || staged.nlink !== 1n || !sameFile(identity, staged))
          throw new ToolFailure("workspace_error");
        linkSync(staging, join(target, taskId + ".json"));
        writes.set(key, { signature, task });
        return task;
      } finally {
        try {
          verifyParent();
          if (identity && sameFile(identity, lstatSync(staging, { bigint: true }))) await unlink(staging);
        } catch { /* Cleanup cannot roll back an already published task. */ }
      }
    },
    validateResult: data => data.status === "pending" && typeof data.taskId === "string" &&
      typeof data.sourceFileId === "string" && Number.isSafeInteger(data.requestedTableCount),
    committedId: data => String(data.taskId),
  });

  const authorizedRead: AuthorizedRead = async (id, signal, read) => {
    const entry = await lookup(id);
    if (entry.size > 256 * 1024 * 1024) throw new ToolFailure("file_too_large");
    signal.throwIfAborted();
    const handle = await open(join(folder("input"), entry.name),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    async function verify() {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || fingerprint(stat) !== entry.fingerprint)
        throw new ToolFailure("stale_reference");
      await lookup(id);
      signal.throwIfAborted();
    }
    let result;
    try {
      await verify();
      try {
        result = await read(handle.fd, entry.size);
      } catch (e) {
        if (!signal.aborted && !(e instanceof ToolFailure && e.code === "cleanup_failed")) await verify();
        throw e;
      }
      await verify();
    } finally {
      try { await handle.close(); } catch { throw new ToolFailure("cleanup_failed"); }
    }
    signal.throwIfAborted();
    return { ...result, fileId: entry.fileId, fileName: entry.name, extension: entry.extension };
  };

  registry.register(inspectionTool(executable, schema({ fileId: idField }, "fileId"), async (id, signal, read) => {
    const result = await authorizedRead(id, signal, read);
    signal.throwIfAborted();
    select(result.fileId);
    return result;
  }));
  registerPdf(registry, { executable, scanTimeoutMs, schema, idField, authorizedRead, lookup,
    parent: () => folder("artifacts"), sanitize,
    scanArgs(args) {
      if (!scope) return args;
      if (!allowedSource(args.fileId)) throw new ToolFailure("stale_reference");
      const start = Math.min(...scope), end = Math.max(...scope);
      const startPage = Number(args.startPage ?? start), endPage = Number(args.endPage ?? end);
      if (!scope.length || startPage < start || endPage > end) throw new ToolFailure("invalid_arguments");
      return { ...args, startPage, endPage };
    },
    observePage(data) { current = { ...current, observations: observePage(current.observations, data) }; },
    allowsPage: args => inScope(Number(args.page)) && allowsPage(optionalRead, args),
    find: (id, sessionId) => current.artifacts?.find(a => a.artifactId === id && a.sessionId === sessionId && allowedSource(a.fileId)),
    allowsGrid: (id, page) => current.selected === id && (page === undefined || inScope(page)) && (!optionalRead ||
      (!!optionalRead.extract && !optionalRead.invalid && page !== undefined && optionalRead.page === page)),
    grid: (id, sessionId) => current.grids?.find(g => g.artifactId === id && g.sessionId === sessionId && inScope(g.physicalPage)),
    cachedGrid(scan, candidateId) {
      if (!batch) return;
      if (!batch.candidates.has(candidateId)) throw new ToolFailure("invalid_arguments");
      const active = current.grids?.find(g => g.scanArtifactId === scan.artifactId && g.candidateId === candidateId);
      if (active) return active;
      const ref = inventoryGrids.get(scan.artifactId + "/" + candidateId);
      return ref && { ...ref, sessionId: scan.sessionId, fileId: scan.fileId };
    },
    selectGrid(ref, args, result) {
      if (batch) inventoryGrids.set(ref.scanArtifactId + "/" + ref.candidateId, ref);
      const grids = [ref, ...(current.grids ?? []).filter(g => g !== ref)].slice(0, 8);
      const gridCursor = makeGridCursor(ref.artifactId, current.gridCursor, args, result);
      current = { ...current, grids, gridCursor, observations: observeGrid(current.observations, ref, result) };
    },
    select,
  });

  registry.register(inventoryTool({
    loaded: (runId, sessionId) => skillUse.loaded("engineering-form-inventory", runId, sessionId),
    scan: (id, sessionId) => current.artifacts?.find(a => a.artifactId === id &&
      a.sessionId === sessionId && a.fileId === current.selected && allowedSource(a.fileId)),
    observations: () => current.observations ?? {},
    allowed: page => !optionalRead && inScope(page) && (!request || (request.write && !!scope)),
    expectedPages: () => scope,
    batchCandidates: () => batch?.candidates,
    boundarySources: () => batch?.boundarySources,
    published(receipt) { if (batch) batch.receipt = receipt; },
    parent: () => folder("artifacts"), sanitize, authorizedRead, verifySourceIdentity,
  }));
  registerTemplateTools(registry, { service: templateService, sanitize,
    requested: () => !batch && !scope && !optionalRead ? request?.text : undefined,
    loaded: (runId, sessionId) => skillUse.loaded("engineering-template-reconstruction", runId, sessionId),
  });
  const skillUse = registerSkills(registry);

  function requireTool(input: string, sessionId: string) {
    scope = inventoryPages(input);
    const delivery = draftDelivery(input);
    const priorListing = /(?:上(?:一)?轮|上(?:一)?次|之前|此前|先前|刚才|原先|原|历史)(?:的|文件|PDF|工作空间)*(?:列表|清单|(?:列出|显示|展示)(?:过)?的)/i
      .test(input.normalize("NFKC").replace(/\s+/g, ""));
    // An explicitly referenced but absent snapshot has no selectable entries.
    // Reserve undefined for requests that may bind to a list in the current turn.
    request = { text: input, write: !!delivery, listing: saved.listed || priorListing ? saved.files : undefined };
    const grid = requireGrid(input, sessionId, saved, () => current);
    if (grid) return grid;
    const intent = pageIntent(input, saved.cursor?.physicalPage, saved.cursor?.mode);
    if (intent?.optional) optionalRead = intent;
    else if (intent) {
      if (intent.resume) resumeMode = intent.mode ?? saved.cursor?.mode;
      return requirePage(intent, sessionId, saved, () => current.artifacts);
    }
    return delivery;
  }
  return { registry, requireTool, inventoryAccess: {
    artifacts: () => folder("artifacts"),
    tasks: () => folder("inventory-tasks"),
    async authorize(name: string) {
      if (!/^[^ .][^\\/:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]*\.pdf$/iu.test(name) || sanitize(name) !== name)
        throw new ToolFailure("invalid_arguments");
      const file = await inspect(name, randomUUID()).catch(() => { throw new ToolFailure("stale_reference"); });
      current = saved = { files: [file], selected: file.fileId };
      return metadata(file);
    },
    scanReceipt(artifactId: string) {
      const scan = current.artifacts?.find(ref => ref.artifactId === artifactId);
      if (!scan) throw new ToolFailure("stale_reference");
      return { ...artifactReceipt(scan), summarySha256: scan.stamps.get("summary.json")!.sha256 };
    },
    prepare(scan: Artifact, pages: number[], candidates: string[], skill: SkillInfo, runId: string, boundary: BoundaryContext) {
      batch = { scan, candidates: new Set(candidates), boundarySources: boundary.sources };
      scope = pages;
      const reads = boundary.observations.grids?.map(({ ref, cells }) =>
        ({ ref: { ...ref, sessionId: scan.sessionId, fileId: scan.fileId }, cells }));
      saved = current = { files: saved.files, selected: scan.fileId, artifacts: [scan], grids: reads?.map(r => r.ref),
        observations: { ...boundary.observations, grids: reads } };
      skillUse.activate(skill, runId, scan.sessionId);
    },
    receipt: () => batch?.receipt,
    finishBatch() { batch = undefined; scope = undefined; skillUse.clear(); },
    verifySourceIdentity,
  }, references: {
    context() {
      if (!saved.files.length) return "";
      const cursor = saved.cursor;
      return "\n最近成功列表按原序的 fileId（序号从1起）和最近查询的 selected：" +
        JSON.stringify({ ids: saved.files.map(f => f.fileId), selected: saved.selected,
          cursor: cursor && { fileId: cursor.fileId, artifactId: cursor.artifactId, physicalPage: cursor.physicalPage,
            mode: cursor.mode, nextOffset: cursor.nextOffset, nextCandidateOffset: cursor.nextCandidateOffset },
          gridCursor: saved.gridCursor,
          grids: saved.grids?.filter(g => g.fileId === saved.selected)
            .map(({ artifactId, scanArtifactId, physicalPage, candidateId }) =>
              ({ gridArtifactId: artifactId, scanArtifactId, physicalPage, candidateId })),
          pdf: saved.artifacts?.map(({ artifactId, fileId, requestedRange }) => ({ artifactId, fileId, requestedRange })) }) +
        (saved.artifacts?.length ? "\n以上 pdf 数组只含引用，没有正文。每次追问新的页码，即使省略文件名，也必须在本轮先调用 get_pdf_page，沿用对应 artifactId 并传入新的 page。禁止套用上一页的回答。范围外先按需扫描。" : "");
    },
    settle(success: boolean) {
      request = undefined;
      scope = undefined;
      skillUse.clear();
      if (success) saved = current;
      current = saved;
      optionalRead = undefined;
      resumeMode = undefined;
      writes.clear();
    },
    reset() {
      current = saved = { files: [] };
      request = undefined;
      scope = undefined;
      optionalRead = undefined;
      resumeMode = undefined;
      writes.clear();
      skillUse.clear();
    },
  } };
}
