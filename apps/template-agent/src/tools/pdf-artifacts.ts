import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, type BigIntStats } from "node:fs";
import { constants, open, rm, unlink, type FileHandle } from "node:fs/promises";
import { join, relative } from "node:path";
import { ToolFailure, type ToolData } from "@edagent/harness";
import { digest, maxPageBytes, maxStreamBytes, parsePage, type Header } from "./pdf-protocol.js";
import type { Candidate } from "./pdf-protocol.js";
import { decodeGrid, type Evidence, type Grid } from "./pdf-grid-protocol.js";

type Range = { startPage: number; endPage: number };
export type Stream = { bytes: number; sha256: string };
type Source = Header & { fileId: string; fileName: string };
type Stamp = { identity: string; sha256: string; size: number };
type Parent = () => string;
export interface Published {
  artifactId: string;
  sessionId: string;
  fileId: string;
  root: string;
  dir: string;
  stamps: Map<string, Stamp>;
}
export interface Artifact extends Published {
  publishedFileId?: string;
  parserVersion: string;
  pageCount: number;
  requestedRange: Range;
  pages: string;
  sourceSha256: string;
}

export const artifactIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export interface ArtifactReceipt { artifactId: string; manifestSha256: string }

export function artifactReceipt(artifact: Published): ArtifactReceipt {
  return { artifactId: artifact.artifactId, manifestSha256: artifact.stamps.get("manifest.json")!.sha256 };
}

const pageName = (n: number) => String(n).padStart(4, "0") + ".json";
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const identity = (s: BigIntStats) => [s.dev, s.ino, s.birthtimeNs].join("/");
const invalid = () => new ToolFailure("artifact_invalid");

function directory(path: string, expected?: string) {
  const stat = lstatSync(path, { bigint: true });
  const id = identity(stat);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (expected && expected !== id) ||
      relative(path, realpathSync.native(path)) !== "") throw invalid();
  return id;
}

function fileStamp(stat: BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n || stat.isSymbolicLink()) throw invalid();
  return [identity(stat), stat.size, stat.ctimeNs, stat.mtimeNs].join("/");
}

function checkFile(path: string, expected: string) {
  if (fileStamp(lstatSync(path, { bigint: true })) !== expected) throw invalid();
}

async function close(handle: FileHandle) {
  try { await handle.close(); } catch { throw new ToolFailure("cleanup_failed"); }
}

async function save(path: string, bytes: Buffer, signal: AbortSignal): Promise<Stamp> {
  signal.throwIfAborted();
  const f = await open(path, "wx", 0o600);
  let id;
  try {
    await f.writeFile(bytes, { signal });
    await f.sync();
    id = identity(await f.stat({ bigint: true }));
  } finally { await close(f); }
  // NTFS may only finalize write times on closing the last writer.
  const stat = lstatSync(path, { bigint: true });
  if (id !== identity(stat) || stat.size !== BigInt(bytes.length)) throw invalid();
  return { identity: fileStamp(stat), size: bytes.length, sha256: sha(bytes) };
}

// Read only the expected bytes. Never let a malformed stream create an unbounded line.
async function* records(path: string, fileId: string, stream: Stream, signal: AbortSignal) {
  const f = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await f.stat({ bigint: true });
    if (identity(stat) !== fileId || stat.size !== BigInt(stream.bytes) || stream.bytes > maxStreamBytes)
      throw invalid();
    checkFile(path, fileStamp(stat));
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(65536);
    let tail = Buffer.alloc(0);
    for (let remaining = stream.bytes; remaining > 0;) {
      signal.throwIfAborted();
      const { bytesRead } = await f.read(buffer, 0, Math.min(buffer.length, remaining), null);
      if (!bytesRead) throw invalid();
      remaining -= bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
      const chunk = Buffer.concat([tail, buffer.subarray(0, bytesRead)]);
      let start = 0;
      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
        if (end - start >= maxPageBytes) throw invalid();
        yield chunk.subarray(start, end);
        start = end + 1;
      }
      tail = chunk.subarray(start);
      if (tail.length >= maxPageBytes) throw invalid();
    }
    if (tail.length || hash.digest("hex") !== stream.sha256) throw invalid();
    checkFile(path, fileStamp(stat));
  } finally { await close(f); }
}

function decode(bytes: Buffer, n: number) {
  try {
    return parsePage(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), n);
  } catch { throw invalid(); }
}

interface Stage {
  artifactId: string;
  makePages(): string;
  spool: string;
  spoolId: string;
  write(name: string, bytes: Buffer): Promise<string>;
}

// All publishers have the same commit point. No asynchronous work follows the final
// source/identity/abort checks until the rename and the return of the committed ID.
async function publish<T, U extends { fileId: string }>(parent: Parent, sessionId: string, signal: AbortSignal,
  produce: (fd: number) => Promise<T>, assemble: (stage: Stage, result: T) => Promise<U>,
  verifySource: (id: string) => Promise<unknown>, verifyBeforeCommit?: () => void) {
  signal.throwIfAborted();
  const root = parent();
  const rootId = directory(root);
  const artifactId = randomUUID();
  const stage = join(root, "." + artifactId + ".tmp");
  const pages = join(stage, "pages");
  const spool = join(stage, "stream.tmp");
  const target = join(root, artifactId);
  const stamps = new Map<string, Stamp>();
  mkdirSync(stage, { mode: 0o700 });
  const stageId = directory(stage);
  let pagesId: string | undefined;
  let published = false;
  function guard() {
    directory(parent(), rootId);
    directory(stage, stageId);
    if (pagesId) directory(pages, pagesId);
  }
  try {
    const writer = await open(spool, "wx", 0o600);
    let result, spoolId;
    try {
      spoolId = identity(await writer.stat({ bigint: true }));
      result = await produce(writer.fd);
    } finally { await close(writer); }
    guard();
    const assembled = await assemble({
      artifactId, spool, spoolId,
      makePages() {
        guard();
        mkdirSync(pages, { mode: 0o700 });
        return pagesId = directory(pages);
      },
      async write(name, bytes) {
        guard();
        const stamp = await save(join(/^\d/.test(name) ? pages : stage, name), bytes, signal);
        stamps.set(name, stamp);
        return stamp.sha256;
      },
    }, result);
    guard();
    await unlink(spool);
    await verifySource(assembled.fileId);
    guard();
    for (const [name, stamp] of stamps) checkFile(join(/^\d/.test(name) ? pages : stage, name), stamp.identity);
    if (existsSync(target)) throw invalid();
    verifyBeforeCommit?.();
    signal.throwIfAborted();
    renameSync(stage, target);
    published = true;
    const artifact: Published = { artifactId, sessionId, fileId: assembled.fileId, root: rootId, dir: stageId, stamps };
    return { artifact, assembled };
  } catch (error) {
    if (error instanceof ToolFailure) throw error;
    throw new ToolFailure("workspace_error");
  } finally {
    if (!published) {
      try {
        guard();
        await rm(stage, { recursive: true, maxRetries: 2 });
      } catch { throw new ToolFailure("cleanup_failed"); }
    }
  }
}

// The JSON publisher accepts only application-owned names, never caller-supplied paths.
export async function publishInventory(parent: Parent, scan: Artifact, signal: AbortSignal,
  payload: { inventory: object; reviews: object; manifest: object }, verifySource: (id: string) => Promise<unknown>,
  verifySourceIdentity: () => void, grids: GridArtifact[], scope: number[]) {
  const { artifact } = await publish(parent, scan.sessionId, signal, async () => {}, async stage => {
    const encode = (value: object) => Buffer.from(JSON.stringify(value, null, 2));
    const fileSha256 = {
      "inventory.json": await stage.write("inventory.json", encode(payload.inventory)),
      "review-items.json": await stage.write("review-items.json", encode(payload.reviews)),
    };
    await stage.write("manifest.json", encode({ ...payload.manifest, inventoryArtifactId: stage.artifactId,
      scanManifestSha256: scan.stamps.get("manifest.json")!.sha256,
      gridManifestSha256: Object.fromEntries(grids.map(g => [g.artifactId, g.stamps.get("manifest.json")!.sha256])),
      fileSha256 }));
    return { fileId: scan.fileId };
  }, verifySource, () => {
    // These files were hashed when resolving evidence. Recheck identities at the commit point.
    directory(parent(), scan.root);
    const dir = join(parent(), scan.artifactId);
    directory(dir, scan.dir);
    directory(join(dir, "pages"), scan.pages);
    for (const name of ["manifest.json", "summary.json", ...scope.map(pageName)]) {
      checkFile(join(dir, /^\d/.test(name) ? "pages" : "", name), scan.stamps.get(name)!.identity);
    }
    for (const ref of grids) {
      const folder = join(parent(), ref.artifactId);
      directory(folder, ref.dir);
      for (const [name, stamp] of ref.stamps) checkFile(join(folder, name), stamp.identity);
    }
    // Check the original path after the asynchronous hash read and handle close.
    verifySourceIdentity();
  });
  return artifact;
}

export async function publishScan(parent: Parent, sessionId: string, signal: AbortSignal,
  produce: (fd: number) => Promise<{ source: Source; stream: Stream; requestedRange: Range }>,
  verifySource: (id: string) => Promise<unknown>) {
  const { artifact, assembled } = await publish(parent, sessionId, signal, produce, async (stage, result) => {
    const { source, stream, requestedRange } = result;
    const { artifactId } = stage;
    const { startPage, endPage } = requestedRange;
    const summary = { pageCount: source.pageCount, requestedRange, scannedPages: 0, failedPages: 0,
      pagesWithText: 0, pagesWithoutText: 0, candidateTableCount: 0, pagesWithCandidates: 0,
      warnings: {} as Record<string, number> };
    const pageSha256: Record<string, string> = {};
    const pages = stage.makePages();
    let n = startPage;
    for await (const line of records(stage.spool, stage.spoolId, stream, signal)) {
      if (n > endPage) throw invalid();
      const page = decode(line, n);
      for (const code of page.warnings) summary.warnings[code] = (summary.warnings[code] ?? 0) + 1;
      if (page.status === "failed") summary.failedPages++;
      else {
        summary.scannedPages++;
        if (page.hasText) summary.pagesWithText++;
        else summary.pagesWithoutText++;
        summary.candidateTableCount += page.candidateTableCount;
        if (page.candidateTableCount) summary.pagesWithCandidates++;
      }
      const name = pageName(n++);
      pageSha256[name] = await stage.write(name, line);
    }
    if (n !== endPage + 1) throw invalid();
    if (!summary.scannedPages) throw new ToolFailure("pdf_parse_failed");
    const status = summary.failedPages ? "partial" : "completed";
    const manifest = { schemaVersion: 1, artifactId, sourceFileId: source.fileId, sourceFileName: source.fileName,
      sourceSha256: source.sourceSha256, sourceSizeBytes: source.sizeBytes, parserName: source.parserName,
      parserVersion: source.parserVersion, algorithmVersion: "scan-v1", createdAt: new Date().toISOString(),
      pageCount: source.pageCount, requestedRange, scannedPages: summary.scannedPages,
      failedPages: summary.failedPages, status, pageSha256 };
    for (const [name, content] of [["summary.json", summary], ["manifest.json", manifest]] as const) {
      await stage.write(name, Buffer.from(JSON.stringify(content, null, 2)));
    }
    return { fileId: source.fileId, parserVersion: source.parserVersion, pages, requestedRange, data: { artifactId, fileId: source.fileId, fileName: source.fileName,
      sourceSha256: source.sourceSha256, pageCount: source.pageCount, status, summary } };
  }, verifySource);
  const { data, pages, requestedRange } = assembled;
  return { artifact: { ...artifact, parserVersion: assembled.parserVersion, pages, requestedRange, pageCount: data.pageCount, sourceSha256: data.sourceSha256 }, data };
}

async function readVerified(path: string, stamp: Stamp, signal: AbortSignal, keep = true) {
  checkFile(path, stamp.identity);
  const f = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (fileStamp(await f.stat({ bigint: true })) !== stamp.identity) throw invalid();
    const bytes = Buffer.alloc(keep ? stamp.size : Math.min(65536, stamp.size));
    const hash = createHash("sha256");
    for (let offset = 0; offset < stamp.size;) {
      signal.throwIfAborted();
      const start = keep ? offset : 0;
      const { bytesRead } = await f.read(bytes, start, Math.min(stamp.size - offset, 65536), offset);
      if (!bytesRead) throw invalid();
      hash.update(bytes.subarray(start, start + bytesRead));
      offset += bytesRead;
    }
    if (hash.digest("hex") !== stamp.sha256 || fileStamp(await f.stat({ bigint: true })) !== stamp.identity) throw invalid();
    checkFile(path, stamp.identity);
    return bytes;
  } finally { await close(f); }
}

function existingStamp(path: string, sha256: string, limit: number): Stamp {
  const stat = lstatSync(path, { bigint: true });
  if (!digest(sha256) || stat.size > BigInt(limit)) throw invalid();
  return { identity: fileStamp(stat), size: Number(stat.size), sha256 };
}

export async function readArtifactManifest(parent: Parent, receipt: ArtifactReceipt, signal: AbortSignal) {
  if (!artifactIdPattern.test(receipt.artifactId)) throw invalid();
  const root = directory(parent());
  const path = join(parent(), receipt.artifactId);
  const dir = directory(path);
  const file = join(path, "manifest.json");
  const stamp = existingStamp(file, receipt.manifestSha256, 1024 * 1024);
  const manifest = JSON.parse((await readVerified(file, stamp, signal)).toString("utf8"));
  directory(parent(), root);
  directory(path, dir);
  return { manifest, stamp, path, root, dir };
}

export async function readArtifactFiles(parent: Parent, receipt: ArtifactReceipt,
  names: readonly string[], signal: AbortSignal, keep = true) {
  const { manifest, path, dir, root, stamp } = await readArtifactManifest(parent, receipt, signal);
  const files: Record<string, Buffer> = {};
  const stamps = new Map([["manifest.json", stamp]]);
  for (const name of names) {
    directory(parent(), root);
    directory(path, dir);
    const file = join(path, name);
    const stamp = existingStamp(file, manifest.fileSha256?.[name], 64 * 1024 * 1024);
    files[name] = await readVerified(file, stamp, signal, keep);
    stamps.set(name, stamp);
  }
  directory(path, dir);
  return { manifest, files, stamps, dir, root };
}

export interface ScanReceipt extends ArtifactReceipt { summarySha256: string }

export async function restoreScan(parent: Parent, receipt: ScanReceipt, source: {
  name: string; sha256: string; size: number; pageCount: number; range: Range;
}, fileId: string, sessionId: string, signal: AbortSignal): Promise<Artifact> {
  const { manifest, path, dir, root, stamp } = await readArtifactManifest(parent, receipt, signal);
  const { startPage, endPage } = source.range;
  if (manifest.schemaVersion !== 1 || manifest.algorithmVersion !== "scan-v1" ||
      manifest.parserName !== "pdfplumber" || manifest.parserVersion !== "0.11.9" ||
      manifest.sourceSha256 !== source.sha256 || manifest.sourceSizeBytes !== source.size ||
      manifest.sourceFileName !== source.name || manifest.pageCount !== source.pageCount ||
      manifest.artifactId !== receipt.artifactId || !artifactIdPattern.test(manifest.sourceFileId) ||
      manifest.requestedRange?.startPage !== startPage || manifest.requestedRange?.endPage !== endPage)
    throw invalid();
  const pagesPath = join(path, "pages");
  const pages = directory(pagesPath);
  const stamps = new Map([["manifest.json", stamp],
    ["summary.json", existingStamp(join(path, "summary.json"), receipt.summarySha256, 1024 * 1024)]]);
  for (let p = startPage; p <= endPage; p++) {
    const name = pageName(p);
    stamps.set(name, existingStamp(join(pagesPath, name), manifest.pageSha256?.[name], maxPageBytes));
  }
  return { artifactId: receipt.artifactId, sessionId, fileId, publishedFileId: manifest.sourceFileId,
    root, dir, pages, stamps, requestedRange: source.range, sourceSha256: source.sha256,
    parserVersion: manifest.parserVersion, pageCount: source.pageCount };
}

export interface GridArtifact extends Published {
  scanArtifactId: string;
  physicalPage: number;
  candidateId: string;
}

export async function publishGrid(parent: Parent, scan: Artifact, target: Candidate, signal: AbortSignal,
  produce: (fd: number) => Promise<Stream>, verifySource: (id: string) => Promise<unknown>) {
  const { physicalPage, candidateId, candidateIndex, boundingBox } = target;
  const ids = { scanArtifactId: scan.artifactId, physicalPage, candidateId };
  const { artifact, assembled } = await publish(parent, scan.sessionId, signal, produce, async (stage, stream) => {
    if (stream.bytes > 64 * 1024 * 1024) throw new ToolFailure("pdf_limit");
    const stat = lstatSync(stage.spool, { bigint: true });
    if (identity(stat) !== stage.spoolId || stat.size !== BigInt(stream.bytes)) throw invalid();
    const bytes = await readVerified(stage.spool, { identity: fileStamp(stat), size: stream.bytes, sha256: stream.sha256 }, signal);
    const { grid, evidence } = decodeGrid(bytes, target);
    const source = { ...ids, candidateIndex, gridArtifactId: stage.artifactId, sourceSha256: scan.sourceSha256,
      schemaVersion: 1, parserName: "pdfplumber", parserVersion: "0.11.9", algorithmVersion: "grid-v1" };
    const { rowCount, columnCount, cells, validation } = grid;
    const summary: ToolData = { ...source, boundingBox, width: boundingBox[2] - boundingBox[0], height: boundingBox[3] - boundingBox[1],
      rowCount, columnCount, cellCount: cells.length, emptyCellCount: cells.filter(c => c.isEmpty).length,
      mergedCellCount: cells.filter(c => c.rowSpan > 1 || c.columnSpan > 1).length,
      validationStatus: validation.status, warnings: grid.warnings,
      issues: validation.warnings.slice(0, 8), issuesTruncated: validation.warnings.length > 8 };
    const fileSha256: Record<string, string> = {};
    for (const [name, content] of [["grid.json", { ...source, ...grid }], ["evidence.json", evidence],
      ["summary.json", summary]] as const) {
      fileSha256[name] = await stage.write(name, Buffer.from(JSON.stringify(content)));
    }
    const manifest = { ...source, sourceFileId: scan.fileId, scanAlgorithmVersion: "scan-v1",
      scanManifestSha256: scan.stamps.get("manifest.json")!.sha256, createdAt: new Date().toISOString(),
      fileSha256, validationStatus: validation.status };
    await stage.write("manifest.json", Buffer.from(JSON.stringify(manifest, null, 2)));
    return { fileId: scan.fileId, summary };
  }, verifySource);
  return { artifact: { ...artifact, ...ids }, data: assembled.summary };
}

// Stamps come exclusively from an already validated publication in this session. Hash
// all four files, but materialize only the requested sections for query projection.
export async function readGrid(parent: Parent, ref: GridArtifact, mode: string, signal: AbortSignal) {
  try {
    const dir = join(parent(), ref.artifactId);
    function guard() {
      directory(parent(), ref.root);
      directory(dir, ref.dir);
      signal.throwIfAborted();
    }
    async function section(name: string, keep: boolean) {
      guard();
      const bytes = await readVerified(join(dir, name), ref.stamps.get(name)!, signal, keep);
      return keep ? JSON.parse(bytes.toString("utf8")) : undefined;
    }
    await section("manifest.json", false);
    const summary = await section("summary.json", true);
    const grid: Grid | undefined = await section("grid.json", mode !== "summary");
    const evidence: Evidence | undefined = await section("evidence.json", mode === "evidence");
    guard();
    for (const [name, stamp] of ref.stamps) checkFile(join(dir, name), stamp.identity);
    return { summary, grid, evidence };
  } catch (error) {
    if (error instanceof ToolFailure && error.code === "cleanup_failed") throw error;
    throw invalid();
  }
}

export async function readPage(parent: Parent, artifact: Artifact, page: number, signal: AbortSignal) {
  return decode(await verifiedPage(parent, artifact, page, signal, true), page);
}

export async function verifiedPage(parent: Parent, artifact: Artifact, page: number, signal: AbortSignal, keep = false) {
  if (page < artifact.requestedRange.startPage || page > artifact.requestedRange.endPage)
    throw new ToolFailure("invalid_arguments");
  try {
    const dir = join(parent(), artifact.artifactId);
    const pages = join(dir, "pages");
    function guard() {
      directory(parent(), artifact.root);
      directory(dir, artifact.dir);
      directory(pages, artifact.pages);
      signal.throwIfAborted();
    }
    for (const name of ["manifest.json", "summary.json"]) {
      guard();
      const bytes = await readVerified(join(dir, name), artifact.stamps.get(name)!, signal);
      if (name === "manifest.json") {
        const meta = JSON.parse(bytes.toString("utf8"));
        if (meta.schemaVersion !== 1 || meta.artifactId !== artifact.artifactId ||
            meta.sourceFileId !== (artifact.publishedFileId ?? artifact.fileId) || !digest(meta.sourceSha256) ||
            meta.sourceSha256 !== artifact.sourceSha256 || meta.parserName !== "pdfplumber" ||
            meta.parserVersion !== "0.11.9" || meta.algorithmVersion !== "scan-v1" ||
            meta.pageSha256[pageName(page)] !== artifact.stamps.get(pageName(page))?.sha256) throw invalid();
      }
    }
    guard();
    const name = pageName(page);
    const line = await readVerified(join(pages, name), artifact.stamps.get(name)!, signal, keep);
    guard();
    return line;
  } catch (error) {
    if (error instanceof ToolFailure && error.code === "cleanup_failed") throw error;
    throw invalid();
  }
}
