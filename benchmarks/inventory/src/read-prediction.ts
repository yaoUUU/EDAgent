import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { InventoryDraft } from "#template-config";
import { isBox, isSha256, pageFile, pagesIn, readPinned, sameBox, sha256, sortedPages, unique,
  type Box, type Evidence, type Execution, type Fragment, type Prediction,
  type Range, type Receipt, type Source, type Table } from "./model.js";

type Hashes = Record<string, string>;
type ScanReceipt = Receipt & { summarySha256: string };
type ScanPage = { physicalPage: number; status: string; text: string; textLineBoxes?: number[][];
  candidateTables: { candidateId: string; physicalPage: number; boundingBox: Box }[] };
type DraftMeta = { schemaVersion: 3; inventoryArtifactId: string; sourceSha256: string; scanArtifactId: string;
  scanManifestSha256: string; gridManifestSha256: Hashes; fileSha256: Hashes };
type Grid = { physicalPage: number; candidateId: string; sourceSha256: string; scanArtifactId: string; gridArtifactId: string;
  boundingBox: Box; cells: { cellId: string; physicalPage: number; candidateId: string; boundingBox: Box; text: string }[];
  rowCount: number; columnCount: number; validation: { status: string; warnings: unknown[] }; warnings: unknown[] };
type TaskManifest = { schemaVersion: 1; taskId: string; source: { sha256: string; size: number; pageCount: number; range: Range };
  scan?: ScanReceipt; scanHistory?: ScanReceipt[]; drafts: Receipt[]; fileSha256: Hashes };

const artifactId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
function artifactPath(root: string, id: string, ...parts: string[]) {
  if (!artifactId.test(id)) throw new Error("非法产物 ID");
  return join(root, id, ...parts);
}

const includes = (outer: string, inner: string, offset: number | undefined) =>
  typeof outer === "string" && !!inner && Number.isInteger(offset) && offset! >= 0 &&
  Array.from(outer).slice(offset, offset! + Array.from(inner).length).join("") === inner;

const comparable = ["sourceSha256", "physicalPage", "evidenceType", "candidateId", "relatedCandidateId",
  "cellId", "quote", "textOffset"] as const;

export async function readPrediction(directory: string, artifacts: string, pdfPath: string, source: Source,
  expectedSha256: string): Promise<Prediction> {
  if ((await readFile(pdfPath).then(pdf => pdf.length === source.size && sha256(pdf) === source.sha256)) === false)
    throw new Error("原稿 PDF 大小或 SHA-256 不符");
  const manifest = await readPinned<TaskManifest | DraftMeta>(join(directory, "manifest.json"), expectedSha256);
  const result = <T>(name: string) => readPinned<T>(join(directory, name), manifest.fileSha256[name]);
  const reviews = await result<Prediction["reviews"]>("review-items.json");
  const scanReceipts: Receipt[] = [];
  const draftReceipts: Receipt[] = [];
  let view: Pick<Prediction, "tables" | "fragments" | "evidence" | "relations">;
  let coverage: Prediction["coverage"];
  let execution: Execution;
  if (manifest.schemaVersion === 1) {
    if (manifest.source.sha256 !== source.sha256 || manifest.source.size !== source.size ||
        manifest.source.pageCount !== source.pageCount) throw new Error("任务清单来源不符");
    const { range } = manifest.source;
    if (!Number.isInteger(range.startPage) || !Number.isInteger(range.endPage) || range.startPage < 1 ||
        range.startPage > range.endPage || range.endPage > source.pageCount) throw new Error("任务物理页范围不符");
    const inventory = await result<typeof view & { schemaVersion: number; taskId: string }>("inventory.json");
    const stats = await result<{ taskId: string; range: Range; completedPages: number[]; scannedPages: number[];
      failedPages: number[] }>("coverage-report.json");
    const report = await result<Execution & { taskId: string }>("execution-report.json");
    if (inventory.schemaVersion !== 1 || [inventory, stats, report].some(x => x.taskId !== manifest.taskId) ||
        stats.range.startPage !== range.startPage || stats.range.endPage !== range.endPage)
      throw new Error("任务结果身份不一致");
    view = { tables: inventory.tables.map(withContinuation), fragments: inventory.fragments, evidence: inventory.evidence,
      relations: inventory.relations };
    coverage = { requested: pagesIn(range), completed: stats.completedPages, scanned: stats.scannedPages,
      failed: stats.failedPages };
    execution = report;
    if (manifest.scan) scanReceipts.push(manifest.scan);
    scanReceipts.push(...manifest.scanHistory ?? []);
    draftReceipts.push(...manifest.drafts);
  } else if (manifest.schemaVersion === 3) {
    const draft = await result<InventoryDraft>("inventory.json");
    if (draft.schemaVersion !== 3 || draft.source.sourceSha256 !== source.sha256 ||
        draft.source.physicalPageCount !== source.pageCount || manifest.sourceSha256 !== source.sha256 ||
        manifest.inventoryArtifactId !== basename(directory) || manifest.scanArtifactId !== draft.source.scanArtifactId)
      throw new Error("局部草稿来源或身份不符");
    scanReceipts.push({ artifactId: manifest.scanArtifactId, manifestSha256: manifest.scanManifestSha256 });
    draftReceipts.push({ artifactId: manifest.inventoryArtifactId, manifestSha256: expectedSha256 });
    view = localView(draft, manifest.inventoryArtifactId);
    const assigned = new Set(view.tables.flatMap(t => t.fragmentIds));
    coverage = { requested: draft.requestedScope,
      completed: draft.pages.filter(p => p.scanStatus === "completed" &&
        view.fragments.filter(f => f.physicalPage === p.physicalPage).every(f => assigned.has(f.fragmentId)))
        .map(p => p.physicalPage),
      scanned: draft.pages.filter(p => p.scanStatus === "completed").map(p => p.physicalPage),
      failed: draft.pages.filter(p => p.scanStatus === "failed").map(p => p.physicalPage) };
    execution = { status: draft.status };
  } else {
    throw new Error("不支持的编目清单版本");
  }
  const requested = new Set(coverage.requested);
  if (!requested.size || requested.size !== coverage.requested.length ||
      [...requested].some(p => !Number.isInteger(p) || p < 1 || p > source.pageCount) ||
      [...coverage.completed, ...coverage.scanned, ...coverage.failed].some(p => !requested.has(p)))
    throw new Error("编目页范围不一致");
  if (unique(view.tables.map(t => t.tableId)).length !== view.tables.length ||
      unique(view.fragments.map(f => f.fragmentId)).length !== view.fragments.length)
    throw new Error("编目逻辑表或片段 ID 重复");

  const prediction: Prediction = { ...view, reviews, coverage, execution, resultSha256: expectedSha256,
    sourceSha256: source.sha256, integrityIssues: [], grids: new Map(), evidenceErrors: new Map(),
    invalidFragments: new Set() };
  const issue = (locator: string, error: unknown, physicalPage?: number) =>
    prediction.integrityIssues.push({ locator, physicalPage, reason: error instanceof Error ? error.message : String(error) });

  const scans = new Map<string, Map<number, ScanPage>>();
  const draftRefs = new Map<string, Map<string, InventoryDraft["evidence"][number]>>();
  const gridReceipts = new Map<string, string>();
  const gridData = new Map<string, Grid>();
  for (const receipt of scanReceipts) {
    const { artifactId: id } = receipt;
    try {
      const meta = await readPinned<{ artifactId: string; sourceSha256: string; sourceSizeBytes: number;
        pageCount: number; pageSha256: Hashes }>(artifactPath(artifacts, id, "manifest.json"), receipt.manifestSha256);
      if (meta.artifactId !== id || meta.sourceSha256 !== source.sha256 || meta.pageCount !== source.pageCount ||
          meta.sourceSizeBytes !== source.size) throw new Error("扫描产物来源不符");
      if ("summarySha256" in receipt)
        await readPinned(artifactPath(artifacts, id, "summary.json"), (receipt as ScanReceipt).summarySha256);
      const scan = new Map<number, ScanPage>();
      scans.set(id, scan);
      for (const p of requested) {
        const file = pageFile(p);
        if (!meta.pageSha256[file]) continue;
        try {
          const page = await readPinned<ScanPage>(artifactPath(artifacts, id, "pages", file), meta.pageSha256[file]);
          if (page.physicalPage !== p || !Array.isArray(page.candidateTables) || typeof page.text !== "string" ||
              page.candidateTables.some(c => c.physicalPage !== p || !isBox(c.boundingBox)) ||
              unique(page.candidateTables.map(c => c.candidateId)).length !== page.candidateTables.length)
            throw new Error("扫描页物理位置不符");
          scan.set(p, page);
        } catch (error) { issue(id, error, p); }
      }
    } catch (error) { issue(id, error); }
  }
  for (const { artifactId: id, manifestSha256 } of draftReceipts) {
    try {
      const meta = await readPinned<DraftMeta>(artifactPath(artifacts, id, "manifest.json"), manifestSha256);
      if (meta.inventoryArtifactId !== id || meta.sourceSha256 !== source.sha256 || meta.schemaVersion !== 3 ||
          !scanReceipts.some(s => s.artifactId === meta.scanArtifactId && s.manifestSha256 === meta.scanManifestSha256))
        throw new Error("草稿与原稿扫描收据不符");
      const draft = await readPinned<InventoryDraft>(artifactPath(artifacts, id, "inventory.json"), meta.fileSha256["inventory.json"]);
      if (draft.source.sourceSha256 !== source.sha256 || draft.source.scanArtifactId !== meta.scanArtifactId)
        throw new Error("草稿来源不符");
      const refs = new Map(draft.evidence.map(e => [e.evidenceId, e]));
      if (refs.size !== draft.evidence.length) throw new Error("草稿证据 ID 重复");
      draftRefs.set(id, refs);
      for (const [gridId, digest] of Object.entries(meta.gridManifestSha256)) {
        if (gridReceipts.has(gridId) && gridReceipts.get(gridId) !== digest) {
          gridReceipts.set(gridId, "");
          issue(gridId, "网格清单存在冲突摘要");
        } else gridReceipts.set(gridId, digest);
      }
    } catch (error) { issue(id, error); }
  }
  for (const [id, receipt] of gridReceipts) {
    try {
      const meta = await readPinned<Grid & { scanManifestSha256: string; fileSha256: Hashes; validationStatus: string }>(
        artifactPath(artifacts, id, "manifest.json"), receipt);
      const verified = <T>(file: string) => readPinned<T>(artifactPath(artifacts, id, file), meta.fileSha256[file]);
      const grid = await verified<Grid>("grid.json");
      const primitives = await verified<{ edges: unknown[]; glyphs: unknown[] }>("evidence.json");
      const summary = await verified<{ cellCount: number; gridArtifactId: string; validationStatus: string }>("summary.json");
      const raw = scans.get(meta.scanArtifactId)?.get(meta.physicalPage)?.candidateTables.find(c => c.candidateId === meta.candidateId);
      if (!raw || !scanReceipts.some(s => s.artifactId === meta.scanArtifactId && s.manifestSha256 === meta.scanManifestSha256) ||
          meta.sourceSha256 !== source.sha256 || grid.sourceSha256 !== source.sha256 ||
          grid.gridArtifactId !== id || meta.gridArtifactId !== id || grid.scanArtifactId !== meta.scanArtifactId ||
          grid.physicalPage !== meta.physicalPage || grid.candidateId !== meta.candidateId ||
          !sameBox(raw.boundingBox, grid.boundingBox) || meta.validationStatus !== grid.validation.status ||
          summary.gridArtifactId !== id || summary.cellCount !== grid.cells.length ||
          summary.validationStatus !== grid.validation.status || !primitives.edges.length || !Array.isArray(primitives.glyphs))
        throw new Error("网格与扫描候选、摘要或原稿证据不符");
      gridData.set(id, grid);
      prediction.grids.set(id, { artifactId: id, manifestSha256: receipt, gridSha256: meta.fileSha256["grid.json"],
        evidenceSha256: meta.fileSha256["evidence.json"], physicalPage: grid.physicalPage, candidateId: grid.candidateId,
        rowCount: grid.rowCount, columnCount: grid.columnCount, cellCount: grid.cells.length,
        validationStatus: grid.validation.status, warnings: [...grid.warnings, ...grid.validation.warnings] });
    } catch (error) { issue(id, error); }
  }

  // Use the current scan to detect omissions in aggregation, while previous receipts can verify older citations.
  const currentScan = scans.get(scanReceipts[0]?.artifactId);
  const scannedCandidates = new Map([...currentScan?.values() ?? []].flatMap(p => p.candidateTables.map(c => [c.candidateId, c])));
  const reported = new Set<string>();
  for (const fragment of view.fragments) {
    const raw = scannedCandidates.get(fragment.candidateId);
    if (!raw || raw.physicalPage !== fragment.physicalPage || !sameBox(raw.boundingBox, fragment.boundingBox) ||
        reported.has(fragment.candidateId)) {
      prediction.invalidFragments.add(fragment.fragmentId);
      issue(fragment.fragmentId, "汇总片段与已校验扫描候选不符", fragment.physicalPage);
    } else reported.add(fragment.candidateId);
  }
  for (const raw of scannedCandidates.values()) if (!reported.has(raw.candidateId)) {
    view.fragments.push({ ...raw, fragmentId: "scan-only-" + raw.candidateId, evidenceRefs: [],
      gridArtifactIds: [], validationStatuses: [] });
    if (manifest.schemaVersion === 1) issue(raw.candidateId, "已扫描候选未进入任务汇总", raw.physicalPage);
  }
  coverage.scanned = sortedPages([...currentScan?.values() ?? []].filter(p => p.status === "completed").map(p => p.physicalPage));
  const scanned = new Set(coverage.scanned);
  coverage.completed = coverage.completed.filter(p => scanned.has(p));

  function validCitation(ref: Evidence, citation: Evidence["citations"][number]) {
    const { artifactId: id, draftArtifactId, localEvidenceId } = citation;
    if (draftArtifactId || localEvidenceId) {
      const local = draftArtifactId && localEvidenceId && draftRefs.get(draftArtifactId)?.get(localEvidenceId);
      if (!local || local.artifactId !== id || !comparable.every(key => local[key] === ref[key]) ||
          (!!local.boundingBox !== !!ref.boundingBox) || (local.boundingBox && !sameBox(local.boundingBox, ref.boundingBox)))
        return false;
    } else if (ref.evidenceType !== "page" && ref.evidenceType !== "candidate") return false;
    if (ref.evidenceType === "cell") {
      const grid = gridData.get(id);
      const cell = grid?.cells.find(c => c.cellId === ref.cellId);
      return !!cell && cell.physicalPage === ref.physicalPage && cell.candidateId === ref.candidateId &&
        sameBox(cell.boundingBox, ref.boundingBox) && includes(cell.text, ref.quote ?? "", ref.textOffset);
    }
    const raw = scans.get(id)?.get(ref.physicalPage);
    if (!raw) return false;
    if (ref.evidenceType === "page") return !ref.quote && !ref.cellId;
    if (raw.status !== "completed") return false;
    if (ref.evidenceType === "candidate")
      return raw.candidateTables.some(c => c.candidateId === ref.candidateId && sameBox(c.boundingBox, ref.boundingBox));
    if (!includes(raw.text, ref.quote ?? "", ref.textOffset)) return false;
    if (ref.evidenceType === "context" && !ref.boundingBox) return true;
    let offset = 0;
    return raw.text.split("\n").some((line, index) => {
      const start = offset;
      offset += Array.from(line).length + 1;
      const box = raw.textLineBoxes?.find(([lineIndex]) => lineIndex === index)?.slice(1);
      if (ref.textOffset! < start || ref.textOffset! + Array.from(ref.quote ?? "").length >= offset ||
          !sameBox(box, ref.boundingBox)) return false;
      if (ref.evidenceType === "context") return true;
      const text = line.trim();
      if (ref.evidenceType === "printed_page")
        return text === ref.quote && /^(?:\d+|[IVXLCDM]+)$/iu.test(text) &&
          !raw.text.split("\n").slice(index + 1).some(line => line.trim());
      const next = scans.get(id)?.get(ref.physicalPage + 1);
      const currentCandidate = raw.candidateTables.find(c => c.candidateId === ref.relatedCandidateId);
      const nextCandidate = next?.candidateTables.find(c => c.candidateId === ref.relatedCandidateId);
      const target = currentCandidate ?? nextCandidate;
      if (!target || !box || box[0] >= target.boundingBox[2] || box[2] <= target.boundingBox[0] ||
          (currentCandidate && target.boundingBox[1] < box[3] - 2)) return false;
      if (ref.evidenceType === "placeholder") return text === ref.quote && /^[□○◯◇▢＿_ ]+$/u.test(text);
      if (ref.evidenceType === "code") return text === ref.quote && /^(?:填写编号|表单编号|编号|Code)(?:\s*[:：]\s*|\s+)\S/iu.test(text);
      const heading = /^(?:表\s*|Table\s+)(\S+)\s+(.+)$/iu.exec(text);
      return ref.evidenceType === "number" ? heading?.[1] === ref.quote :
        ref.evidenceType === "title" && heading?.[2] === ref.quote;
    });
  }
  const ids = new Set<string>();
  for (const ref of view.evidence) {
    if (ids.has(ref.evidenceId) || ref.sourceSha256 !== source.sha256 ||
        (ref.evidenceType === "cell" && !ref.citations.some(c => c.artifactId === ref.gridArtifactId)) ||
        !ref.citations.length || !ref.citations.every(c => validCitation(ref, c)))
      prediction.evidenceErrors.set(ref.evidenceId, "证据来源、引文、坐标或已有收据无法复核");
    ids.add(ref.evidenceId);
  }
  return prediction;
}

function localView(draft: InventoryDraft, id: string) {
  const fragments: Fragment[] = draft.fragments.map(f => ({ ...f, boundingBox: f.boundingBox as Box,
    gridArtifactIds: f.gridArtifactId ? [f.gridArtifactId] : [], validationStatuses: [f.validationStatus] }));
  const tables: Table[] = draft.tables.map(t => ({ ...t, conflicts: [], proposals: [t],
    contextPages: sortedPages(draft.evidence.filter(e => t.evidenceRefs.includes(e.evidenceId) &&
      !t.physicalPages.includes(e.physicalPage)).map(e => e.physicalPage)) }));
  const evidence = draft.evidence.map(({ artifactId, ...ref }) => ({
    ...ref, citations: [{ artifactId, draftArtifactId: id, localEvidenceId: ref.evidenceId }],
  }));
  const relations = draft.links.map(link => ({ ...link, proposals: [link] }));
  return { fragments, tables, evidence, relations };
}

export function withContinuation(table: Table): Table {
  if (table.continuationType !== undefined) return table;
  if (table.physicalPages.length < 2) return { ...table, continuationType: "none" };
  const types = unique(table.proposals.filter(p => p.isCrossPage && p.fragmentIds.every(id => table.fragmentIds.includes(id)))
    .flatMap(p => p.continuationType === "titled" || p.continuationType === "untitled" ? [p.continuationType] : []));
  return { ...table, continuationType: types.length === 1 ? types[0] : "unknown",
    conflicts: types.length > 1 ? [...table.conflicts, "continuationType"] : table.conflicts };
}

export function checkReferencePath(file: string) {
  if (!/^[a-z0-9][a-z0-9.-]*\.json$/u.test(file)) throw new Error("参考集路径无效");
}

export function requireDigest(value: string) {
  if (!isSha256(value)) throw new Error("请提供可信清单 SHA-256");
  return value;
}
