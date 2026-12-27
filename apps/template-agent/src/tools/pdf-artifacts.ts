import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, type BigIntStats } from "node:fs";
import { constants, open, rm, unlink, type FileHandle } from "node:fs/promises";
import { join, relative } from "node:path";
import { ToolFailure } from "@edagent/harness";
import { maxPageBytes, maxStreamBytes, parsePage, type Header } from "./pdf-protocol.js";

type Range = { startPage: number; endPage: number };
type Stream = { bytes: number; sha256: string };
type Source = Header & { fileId: string; fileName: string };
type Stamp = { identity: string; sha256: string; size: number };
type Parent = () => string;
export interface Artifact {
  artifactId: string;
  sessionId: string;
  fileId: string;
  pageCount: number;
  requestedRange: Range;
  root: string;
  dir: string;
  pages: string;
  stamps: Map<string, Stamp>;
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

export async function publishScan(parent: Parent, sessionId: string, signal: AbortSignal,
  produce: (fd: number) => Promise<{ source: Source; stream: Stream; requestedRange: Range }>,
  verifySource: (id: string) => Promise<unknown>) {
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
    let result, fileId;
    try {
      fileId = identity(await writer.stat({ bigint: true }));
      result = await produce(writer.fd);
    } finally { await close(writer); }
    guard();
    const { source, stream, requestedRange } = result;
    const { startPage, endPage } = requestedRange;
    const summary = { pageCount: source.pageCount, requestedRange, scannedPages: 0, failedPages: 0,
      pagesWithText: 0, pagesWithoutText: 0, candidateTableCount: 0, pagesWithCandidates: 0,
      warnings: {} as Record<string, number> };
    const pageSha256: Record<string, string> = {};
    mkdirSync(pages, { mode: 0o700 });
    pagesId = directory(pages);
    let n = startPage;
    for await (const line of records(spool, fileId, stream, signal)) {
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
      guard();
      const name = pageName(n++);
      const stamp = await save(join(pages, name), line, signal);
      stamps.set(name, stamp);
      pageSha256[name] = stamp.sha256;
    }
    guard();
    await unlink(spool);
    if (n !== endPage + 1) throw invalid();
    if (!summary.scannedPages) throw new ToolFailure("pdf_parse_failed");
    const status = summary.failedPages ? "partial" : "completed";
    const manifest = { schemaVersion: 1, artifactId, sourceFileId: source.fileId, sourceFileName: source.fileName,
      sourceSha256: source.sourceSha256, sourceSizeBytes: source.sizeBytes, parserName: source.parserName,
      parserVersion: source.parserVersion, algorithmVersion: "scan-v1", createdAt: new Date().toISOString(),
      pageCount: source.pageCount, requestedRange, scannedPages: summary.scannedPages,
      failedPages: summary.failedPages, status, pageSha256 };
    for (const [name, content] of [["summary.json", summary], ["manifest.json", manifest]] as const) {
      guard();
      stamps.set(name, await save(join(stage, name), Buffer.from(JSON.stringify(content, null, 2)), signal));
    }
    guard();
    for (const [name, stamp] of stamps) checkFile(join(/^\d/.test(name) ? pages : stage, name), stamp.identity);
    await verifySource(source.fileId);
    guard();
    signal.throwIfAborted();
    if (existsSync(target)) throw invalid();
    renameSync(stage, target);
    published = true;
    const artifact: Artifact = { artifactId, sessionId, fileId: source.fileId, pageCount: source.pageCount, requestedRange,
      root: rootId, dir: stageId, pages: pagesId, stamps };
    return { artifact, data: { artifactId, fileId: source.fileId, fileName: source.fileName,
      sourceSha256: source.sourceSha256, pageCount: source.pageCount, status, summary } };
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

async function readVerified(path: string, stamp: Stamp, signal: AbortSignal) {
  checkFile(path, stamp.identity);
  const f = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (fileStamp(await f.stat({ bigint: true })) !== stamp.identity) throw invalid();
    const bytes = Buffer.alloc(stamp.size);
    for (let offset = 0; offset < bytes.length;) {
      signal.throwIfAborted();
      const { bytesRead } = await f.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw invalid();
      offset += bytesRead;
    }
    if (sha(bytes) !== stamp.sha256 || fileStamp(await f.stat({ bigint: true })) !== stamp.identity) throw invalid();
    checkFile(path, stamp.identity);
    return bytes;
  } finally { await close(f); }
}

export async function readPage(parent: Parent, artifact: Artifact, page: number, signal: AbortSignal) {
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
      await readVerified(join(dir, name), artifact.stamps.get(name)!, signal);
    }
    guard();
    const name = pageName(page);
    const line = await readVerified(join(pages, name), artifact.stamps.get(name)!, signal);
    guard();
    return decode(line, page);
  } catch (error) {
    if (error instanceof ToolFailure && error.code === "cleanup_failed") throw error;
    throw invalid();
  }
}
