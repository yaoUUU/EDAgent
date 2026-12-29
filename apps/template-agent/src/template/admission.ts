import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256 } from "../inventory/task-store.js";
import type { BusinessTable, EvidenceRef, ReviewItem } from "../inventory/model.js";
import type { TaskSource } from "../inventory/task-model.js";
import { artifactIdPattern, type ArtifactReceipt } from "../tools/pdf-artifacts.js";
import { parsePage, type Candidate } from "../tools/pdf-protocol.js";
import { decodeGrid } from "../tools/pdf-grid-protocol.js";
import type { SourceLine, TemplateDocument, TemplateSourceFragment } from "./model.js";

const digest = /^[a-f0-9]{64}$/u;
export const logicalId = /^[a-z0-9][a-z0-9-]{0,79}$/u;
type Hashes = Record<string, string>;
type Source = TemplateDocument["source"];
type Fragment = Candidate & { fragmentId: string; scanArtifactId: string; gridArtifactIds: string[];
  draftArtifactIds: string[]; evidenceRefs: string[]; tableId: string; assignmentStatus: string };
type GridReceipt = { artifactId: string; manifestSha256: string; gridSha256: string; evidenceSha256: string;
  physicalPage: number; candidateId: string; validationStatus: string };
type Approval = { referenceId: string; tableId: string; resultSha256: string; referenceSha256: string;
  reviewer: string; reviewedAt: string; basis: string; reviewedItemIds: string[] };
type Evidence = Omit<EvidenceRef, "artifactId"> & {
  citations: { artifactId: string; draftArtifactId?: string; localEvidenceId?: string }[];
};
type Review = ReviewItem & { relatedTableIds?: string[] };
type RefPages = TemplateDocument["table"]["printedPages"];
type AdmissionEntry = {
  logicalTableId: string; predictionIds: string[]; status: string;
  source: Omit<Source, "name">; resultSha256: string; referenceSha256: string;
  title: string | null; tableNumber: string | null; fillingCode: string | null; codePlaceholder: string | null;
  recommendation: string; physicalPages: number[]; printedPages: RefPages;
  fragments: (Fragment & { grids: GridReceipt[] })[];
  evidence: Evidence[]; conflicts: unknown[]; gaps: unknown[]; structuralIssues: unknown[];
  manualApproval?: Approval; reviewItems: Review[];
};
type Settings = { schemaVersion: number; candidates: string; approvals: string;
  results: Record<string, { workspace: string; directory: string }> };
type Manifest = { schemaVersion: number; taskId: string; source: TaskSource;
  scan: ArtifactReceipt; scanHistory?: ArtifactReceipt[]; drafts: ArtifactReceipt[]; fileSha256: Hashes };
type Inventory = { schemaVersion: number; taskId: string; tables: (BusinessTable & { conflicts: string[]; contextPages?: number[] })[];
  evidence: Evidence[]; fragments: Fragment[];
  relations: { from: string; to: string; outcome: string }[] };

export function requireTemplate(value: unknown, code: string): asserts value {
  if (!value) throw new Error(code);
}

const same = isDeepStrictEqual;
const setEqual = <T>(a: T[], b: T[]) => new Set(a).size === a.length && new Set(b).size === b.length &&
  a.length === b.length && a.every(v => b.includes(v));
const validBox = (a?: number[]) => Array.isArray(a) && a.length === 4 && a.every(Number.isFinite);
const noItems = (a: unknown[]) => Array.isArray(a) && !a.length;
const date = (v: string) => Date.parse(v);
const matchesApproval = (a: Approval, b: Approval) => same({ ...a, reviewedAt: date(a.reviewedAt) },
  { ...b, reviewedAt: date(b.reviewedAt) });

async function confined(path: string) {
  requireTemplate(!relative(path, await realpath(path)), "template_unsafe_path");
}
export async function checkedBytes(path: string, max = 128 * 1024 * 1024, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await confined(path);
  const stamp = (s: Awaited<ReturnType<typeof fileStat>>) =>
    [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join("/");
  const stat = await fileStat(path);
  requireTemplate(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && stat.size <= BigInt(max), "template_unsafe_file");
  const handle = await open(path, "r");
  try {
    requireTemplate(stamp(await handle.stat({ bigint: true })) === stamp(stat), "template_input_changed");
    const data = await handle.readFile({ signal });
    requireTemplate(stamp(await fileStat(path)) === stamp(stat) && data.length === Number(stat.size), "template_input_changed");
    return data;
  } finally { await handle.close(); }
}
const fileStat = (path: string) => lstat(path, { bigint: true });
const parse = <T>(data: Buffer): T => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));

export function createAdmission(settingsPath?: string) {
  const config = settingsPath && resolve(settingsPath);
  async function load(signal?: AbortSignal) {
    requireTemplate(config, "template_admission_unconfigured");
    const settings = parse<Settings>(await checkedBytes(config, 1024 * 1024, signal));
    requireTemplate(settings.schemaVersion === 1 && settings.candidates && settings.approvals && settings.results,
      "template_admission_config_invalid");
    const [candidateBytes, approvalBytes] = await Promise.all([settings.candidates, settings.approvals]
      .map(file => checkedBytes(resolve(dirname(config), file), undefined, signal)));
    const list = parse<{ schemaVersion: number; manifestSha256?: string; candidates: AdmissionEntry[] }>(candidateBytes);
    const approvals = parse<{ schemaVersion: number; approvals: Approval[] }>(approvalBytes);
    requireTemplate(list.schemaVersion === 1 && approvals.schemaVersion === 1 &&
      (!list.manifestSha256 || digest.test(list.manifestSha256)) && Array.isArray(list.candidates) && Array.isArray(approvals.approvals),
    "template_admission_schema_invalid");
    return { settings, list, approvals: approvals.approvals, resolvePath: (p: string) => resolve(dirname(config), p),
      candidatesSha256: sha256(candidateBytes), approvalsSha256: sha256(approvalBytes) };
  }
  function approvalFor(item: AdmissionEntry, approvals: Approval[]) {
    requireTemplate(item.status === "human_confirmed" && item.predictionIds?.length === 1 &&
      item.recommendation === "yes" && noItems(item.conflicts) && noItems(item.gaps) && noItems(item.structuralIssues),
    "template_not_admitted");
    const matches = approvals.filter(a => a.referenceId === item.logicalTableId && a.tableId === item.predictionIds[0] &&
      a.resultSha256 === item.resultSha256 && a.referenceSha256 === item.referenceSha256);
    const [approval] = matches;
    requireTemplate(matches.length === 1 && item.manualApproval && matchesApproval(approval, item.manualApproval) &&
      digest.test(approval.resultSha256) && digest.test(approval.referenceSha256) && approval.reviewer.trim() &&
      approval.basis.trim() && Number.isFinite(date(approval.reviewedAt)) &&
      Array.isArray(approval.reviewedItemIds) && new Set(approval.reviewedItemIds).size === approval.reviewedItemIds.length,
    "template_approval_mismatch");
    return approval;
  }
  async function read(id: string, signal?: AbortSignal) {
    requireTemplate(logicalId.test(id), "template_invalid_logical_id");
    const input = await load(signal);
    const entries = input.list.candidates.filter(c => c.logicalTableId === id);
    requireTemplate(entries.length === 1, "template_candidate_missing_or_ambiguous");
    const [item] = entries;
    const approval = approvalFor(item, input.approvals);
    const binding = input.settings.results[item.resultSha256];
    requireTemplate(binding?.workspace && binding.directory, "template_inventory_unconfigured");
    const workspace = input.resolvePath(binding.workspace);
    const directory = input.resolvePath(binding.directory);
    const pinned = async <T>(path: string, expected: string) => {
      requireTemplate(digest.test(expected), "template_missing_digest");
      const bytes = await checkedBytes(path, undefined, signal);
      requireTemplate(sha256(bytes) === expected, "template_digest_mismatch");
      return parse<T>(bytes);
    };
    const manifest = await pinned<Manifest>(join(directory, "manifest.json"), item.resultSha256);
    requireTemplate(manifest.schemaVersion === 1 && manifest.source.sha256 === item.source.sha256 &&
      manifest.source.pageCount === item.source.pageCount && manifest.source.size === item.source.size &&
      /^[^\\/:]+\.pdf$/iu.test(manifest.source.name) && basename(manifest.source.name) === manifest.source.name,
    "template_source_mismatch");
    const { name, sha256: sourceHash, size, pageCount } = manifest.source;
    const source = { name, sha256: sourceHash, size, pageCount };
    const pdfPath = join(workspace, "input", name);
    async function verifyPdf() {
      const pdf = await checkedBytes(pdfPath, 256 * 1024 * 1024, signal);
      requireTemplate(pdf.length === size && sha256(pdf) === sourceHash, "template_source_mismatch");
    }
    const result = <T>(file: string) => pinned<T>(join(directory, file), manifest.fileSha256[file]);
    const [inv, reviews, coverage, execution] = await Promise.all([
      result<Inventory>("inventory.json"), result<Review[]>("review-items.json"),
      result<{ taskId: string; completedPages: number[] }>("coverage-report.json"),
      result<{ taskId: string }>("execution-report.json"), verifyPdf(),
    ]);
    requireTemplate(inv.schemaVersion === 1 && [inv, coverage, execution].every(s => s.taskId === manifest.taskId),
      "template_inventory_identity_mismatch");
    const table = inv.tables.find(t => t.tableId === approval.tableId);
    const identityFields = ["title", "tableNumber", "fillingCode", "codePlaceholder"] as const;
    requireTemplate(table && inv.tables.filter(t => t.tableId === approval.tableId).length === 1 &&
      table.category === "engineering_record" && table.shouldCreateTemplate === "yes" && noItems(table.conflicts) &&
      identityFields.every(k => (table[k] ?? null) === (item[k] ?? null)) &&
      (setEqual(table.physicalPages, item.physicalPages) ||
        setEqual([...new Set([...table.physicalPages, ...table.contextPages ?? []])], item.physicalPages)) &&
      !!item.physicalPages.length &&
      item.physicalPages.every(p => Number.isInteger(p) && p > 0 && p <= pageCount && coverage.completedPages.includes(p)) &&
      setEqual(table.fragmentIds, item.fragments.map(f => f.fragmentId)), "template_table_identity_mismatch");
    const related = reviews.filter(r => r.relatedTableId === table.tableId || r.relatedTableIds?.includes(table.tableId) ||
      r.relatedFragmentIds.some(f => table.fragmentIds.includes(f)));
    const advisory = new Set(["placeholder", "separate_title", "agent_question", "continuation", "missing_title",
      "insufficient_classification_evidence"]);
    requireTemplate(same(related, item.reviewItems) && setEqual(approval.reviewedItemIds, related.map(r => r.reviewId)) &&
      related.every(r => advisory.has(r.reasonCode)), "template_unresolved_review");
    const set = new Set(table.fragmentIds);
    const links = inv.relations.filter(link => set.has(link.from) || set.has(link.to));
    const internal = (link: Inventory["relations"][number]) => set.has(link.from) && set.has(link.to);
    requireTemplate(links.every(link => internal(link) ? link.outcome === "merge" : link.outcome === "separate"),
      "template_unresolved_link");
    const connected = new Set([table.fragmentIds[0]]);
    for (let i = 1; i < table.fragmentIds.length; i++) {
      for (const link of links.filter(internal)) {
        if (connected.has(link.from) || connected.has(link.to)) {
          connected.add(link.from);
          connected.add(link.to);
        }
      }
    }
    requireTemplate(connected.size === set.size, "template_unresolved_link");
    const artifact = (artifactId: string, ...parts: string[]) => {
      requireTemplate(artifactIdPattern.test(artifactId), "template_invalid_artifact_id");
      return join(workspace, "artifacts", artifactId, ...parts);
    };
    const scans = new Map([manifest.scan, ...manifest.scanHistory ?? []].map(s => [s.artifactId, s.manifestSha256]));
    const drafts = new Map(manifest.drafts.map(d => [d.artifactId, d.manifestSha256]));
    const cached = new Map<string, Promise<{ scanArtifactId: string; scanManifestSha256: string;
      gridManifestSha256: Hashes; evidence: EvidenceRef[] }>>();
    function draft(draftId: string) {
      if (!cached.has(draftId)) cached.set(draftId, (async () => {
        const d = await pinned<{ schemaVersion: number; inventoryArtifactId: string; sourceSha256: string;
          scanArtifactId: string; scanManifestSha256: string; gridManifestSha256: Hashes; fileSha256: Hashes }>(
          artifact(draftId, "manifest.json"), drafts.get(draftId)!);
        requireTemplate(d.schemaVersion === 3 && d.inventoryArtifactId === draftId && d.sourceSha256 === sourceHash &&
          scans.get(d.scanArtifactId) === d.scanManifestSha256, "template_draft_identity_mismatch");
        const j = await pinned<{ source: {sourceSha256: string; scanArtifactId: string}; evidence: EvidenceRef[] }>(
          artifact(draftId, "inventory.json"), d.fileSha256["inventory.json"]);
        requireTemplate(j.source.sourceSha256 === sourceHash && j.source.scanArtifactId === d.scanArtifactId,
          "template_draft_identity_mismatch");
        return { ...d, evidence: j.evidence };
      })());
      return cached.get(draftId)!;
    }
    const pageCache = new Map<string, Promise<{ page: ReturnType<typeof parsePage>; digest: string }>>();
    function scanPage(scanId: string, pageNo: number) {
      const key = scanId + "/" + pageNo;
      if (!pageCache.has(key)) pageCache.set(key, (async () => {
        const scan = await pinned<{ artifactId?: string; scanArtifactId?: string; sourceSha256: string;
          pageCount: number; pageSha256: Hashes }>(artifact(scanId, "manifest.json"), scans.get(scanId)!);
        requireTemplate((scan.artifactId ?? scan.scanArtifactId) === scanId && scan.sourceSha256 === sourceHash &&
          scan.pageCount === pageCount, "template_scan_mismatch");
        const file = String(pageNo).padStart(4, "0") + ".json";
        const digest = scan.pageSha256[file];
        const page = parsePage(await pinned(artifact(scanId, "pages", file), digest), pageNo);
        requireTemplate(page.status === "completed", "template_scan_mismatch");
        return { page, digest };
      })());
      return pageCache.get(key)!;
    }

    const gridById = new Map<string, TemplateSourceFragment>();
    const fragments: TemplateSourceFragment[] = [];
    for (const f of [...item.fragments].sort((a, b) => a.physicalPage - b.physicalPage || a.candidateIndex - b.candidateIndex)) {
      const originals = inv.fragments.filter(p => p.fragmentId === f.fragmentId);
      const [original] = originals;
      const keys = ["physicalPage", "candidateId", "candidateIndex", "boundingBox", "cellCount", "scanArtifactId",
        "gridArtifactIds", "draftArtifactIds", "evidenceRefs", "tableId", "assignmentStatus"] as const;
      requireTemplate(originals.length === 1 && keys.every(k => same(original[k], f[k])) && original.tableId === table.tableId &&
        inv.tables.filter(t => t.fragmentIds.includes(f.fragmentId)).length === 1 &&
        f.assignmentStatus === "assigned" && f.gridArtifactIds.length > 0 &&
        setEqual(f.gridArtifactIds, f.grids.map(g => g.artifactId)), "template_fragment_mismatch");
      const { page, digest: pageDigest } = await scanPage(f.scanArtifactId, f.physicalPage);
      const candidate = page.candidateTables[f.candidateIndex];
      requireTemplate(candidate && (["physicalPage", "candidateId", "boundingBox", "cellCount"] as const)
        .every(k => same(candidate[k], f[k])), "template_fragment_mismatch");
      const draftList = await Promise.all(f.draftArtifactIds.map(draft));
      let picked: TemplateSourceFragment | undefined;
      for (const g of f.grids) {
        const receipts = draftList.flatMap(d => d.gridManifestSha256[g.artifactId] ?? []);
        requireTemplate(receipts.length && receipts.every(h => h === g.manifestSha256), "template_grid_receipt_mismatch");
        type GridIdentity = { gridArtifactId: string; scanArtifactId: string; physicalPage: number; candidateId: string;
          candidateIndex: number; sourceSha256: string; schemaVersion: number; parserName: string; parserVersion: string;
          algorithmVersion: string };
        const meta = await pinned<GridIdentity & { scanManifestSha256: string; validationStatus: string;
          fileSha256: Hashes }>(artifact(g.artifactId, "manifest.json"), g.manifestSha256);
        requireTemplate(meta.schemaVersion === 1 && meta.gridArtifactId === g.artifactId &&
          meta.physicalPage === f.physicalPage && g.physicalPage === f.physicalPage && g.candidateId === f.candidateId &&
          meta.candidateId === f.candidateId && meta.candidateIndex === f.candidateIndex && meta.sourceSha256 === sourceHash &&
          scans.get(meta.scanArtifactId) === meta.scanManifestSha256 &&
          g.gridSha256 === meta.fileSha256["grid.json"] && g.evidenceSha256 === meta.fileSha256["evidence.json"] &&
          meta.validationStatus === "valid" && g.validationStatus === "valid", "template_grid_identity_mismatch");
        const [data, primitives, summary, origin] = await Promise.all([
          pinned<GridIdentity & Record<string, unknown>>(artifact(g.artifactId, "grid.json"), g.gridSha256),
          pinned(artifact(g.artifactId, "evidence.json"), g.evidenceSha256),
          pinned<{ cellCount: number; gridArtifactId: string; validationStatus: string }>(
            artifact(g.artifactId, "summary.json"), meta.fileSha256["summary.json"]),
          scanPage(meta.scanArtifactId, f.physicalPage),
        ]);
        const { gridArtifactId, scanArtifactId, physicalPage, candidateId, candidateIndex, sourceSha256,
          schemaVersion, parserName, parserVersion, algorithmVersion, ...gridPayload } = data;
        requireTemplate(!["gridArtifactId", "scanArtifactId", "physicalPage", "candidateId", "candidateIndex", "sourceSha256",
          "schemaVersion", "parserName", "parserVersion", "algorithmVersion"].some(k =>
          data[k] !== meta[k as keyof GridIdentity]) && same(origin.page.candidateTables[candidateIndex], candidate) &&
          summary.gridArtifactId === gridArtifactId && summary.validationStatus === "valid" &&
          summary.cellCount === candidate.cellCount, "template_grid_identity_mismatch");
        const decoded = decodeGrid(Buffer.from(JSON.stringify({ grid: gridPayload, evidence: primitives })), candidate);
        requireTemplate(decoded.grid.validation.status === "valid", "template_grid_invalid");
        const pageLines = page.text.split("\n");
        const [left, top, right, bottom] = candidate.boundingBox;
        const precedingEnd = Math.max(0, ...page.candidateTables.filter(t => t.boundingBox[3] <= top)
          .map(t => t.boundingBox[3]));
        const followingStart = Math.min(page.height, ...page.candidateTables.filter(t => t.boundingBox[1] >= bottom)
          .map(t => t.boundingBox[1]));
        const lines = (page.textLineBoxes ?? []).flatMap(([lineIndex, ...boundingBox]): SourceLine[] => {
          const [x1, y1, x2, y2] = boundingBox;
          const local = x1 < right && x2 > left && (precedingEnd <= y1 && y2 <= top + 2 && y1 >= top - 60 ||
            bottom - 0.8 <= y1 && y2 <= followingStart && y1 <= bottom + 90);
          const bound = item.evidence.some(e => e.physicalPage === f.physicalPage &&
            e.relatedCandidateId === f.candidateId && same(e.boundingBox, boundingBox));
          return local || bound ? [{ physicalPage: f.physicalPage, lineIndex, text: pageLines[lineIndex], boundingBox }] : [];
        });
        const next = { ...candidate, fragmentId: f.fragmentId, gridArtifactId, gridManifestSha256: g.manifestSha256,
          gridSha256: g.gridSha256, evidenceSha256: g.evidenceSha256, scanArtifactId: f.scanArtifactId,
          scanManifestSha256: scans.get(f.scanArtifactId)!, scanPageSha256: pageDigest,
          grid: decoded.grid, primitives: decoded.evidence, lines };
        if (picked) requireTemplate(same(picked.grid, next.grid) && same(picked.primitives, next.primitives),
          "template_grid_conflict");
        gridById.set(gridArtifactId, next);
        picked ??= next;
      }
      fragments.push(picked!);
    }
    requireTemplate(setEqual([...new Set(fragments.map(f => f.physicalPage))], table.physicalPages), "template_fragment_mismatch");
    const evidenceById = new Map(inv.evidence.map(e => [e.evidenceId, e]));
    const selectedIds = new Set(item.evidence.map(e => e.evidenceId));
    requireTemplate(selectedIds.size === item.evidence.length &&
      [...table.evidenceRefs, ...table.identityEvidenceRefs, ...fragments.flatMap(f =>
        item.fragments.find(i => i.fragmentId === f.fragmentId)!.evidenceRefs)].every(e => selectedIds.has(e)),
    "template_evidence_missing");
    for (const e of item.evidence) {
      requireTemplate(same(e, evidenceById.get(e.evidenceId)) && e.sourceSha256 === sourceHash &&
        e.citations.length && (table.physicalPages.includes(e.physicalPage) ||
          (table.contextPages?.includes(e.physicalPage) &&
            ["title", "number", "code", "placeholder", "context", "printed_page"].includes(e.evidenceType))),
      "template_evidence_mismatch");
      for (const citation of e.citations) {
        if (citation.draftArtifactId) {
          const local = (await draft(citation.draftArtifactId)).evidence.find(r => r.evidenceId === citation.localEvidenceId);
          requireTemplate(local && local.artifactId === citation.artifactId &&
            (["sourceSha256", "physicalPage", "evidenceType", "candidateId", "relatedCandidateId", "cellId",
              "gridArtifactId", "quote", "textOffset", "boundingBox"] as const).every(k => same(local[k], e[k])),
          "template_evidence_mismatch");
        } else requireTemplate(!citation.localEvidenceId && ["page", "candidate"].includes(e.evidenceType),
          "template_evidence_mismatch");
        if (e.evidenceType === "cell") {
          const f = gridById.get(citation.artifactId);
          const c = f?.grid.cells.find(cell => cell.cellId === e.cellId);
          requireTemplate(c && citation.artifactId === e.gridArtifactId && e.physicalPage === c.physicalPage &&
            e.candidateId === c.candidateId && same(c.boundingBox, e.boundingBox) && hasQuote(c.text, e),
          "template_evidence_mismatch");
        } else {
          const { page } = await scanPage(citation.artifactId, e.physicalPage);
          if (e.evidenceType === "candidate") requireTemplate(page.candidateTables.some(t =>
            t.candidateId === e.candidateId && same(t.boundingBox, e.boundingBox)), "template_evidence_mismatch");
          else if (e.evidenceType !== "page") {
            requireTemplate(hasQuote(page.text, e) && (!e.boundingBox && e.evidenceType === "context" ||
              validBox(e.boundingBox) && page.textLineBoxes?.some(([i, ...box]) => same(box, e.boundingBox) &&
                onLine(page.text, i, e))), "template_evidence_mismatch");
            const fragment = fragments.find(f => f.candidateId === e.relatedCandidateId && f.physicalPage !== e.physicalPage);
            if (fragment && ["title", "number", "code", "placeholder"].includes(e.evidenceType)) {
              const [lineIndex, ...boundingBox] = page.textLineBoxes!.find(([i, ...box]) =>
                same(box, e.boundingBox) && onLine(page.text, i, e))!;
              if (!fragment.lines.some(l => l.physicalPage === e.physicalPage && l.lineIndex === lineIndex))
                fragment.lines.push({ physicalPage: e.physicalPage, lineIndex, boundingBox, text: page.text.split("\n")[lineIndex] });
            }
          }
        }
      }
    }
    requireTemplate(setEqual(item.printedPages.map(p => p.physicalPage), item.physicalPages) &&
      item.printedPages.every(p => p.verified === null || item.evidence.some(e => e.evidenceType === "printed_page" &&
        e.physicalPage === p.physicalPage && e.quote === p.verified)), "template_evidence_mismatch");
    const admission: TemplateDocument["admission"] = {
      resultSha256: item.resultSha256, referenceSha256: item.referenceSha256,
      candidatesSha256: input.candidatesSha256, approvalsSha256: input.approvalsSha256,
      referenceManifestSha256: input.list.manifestSha256, reviewer: approval.reviewer, reviewedAt: approval.reviewedAt,
      basis: approval.basis, reviewedItemIds: approval.reviewedItemIds,
    };
    return { source, table, item, fragments, admission, pdfPath, verifyPdf };
  }
  return {
    read,
    async list(signal?: AbortSignal) {
      const { list, approvals } = await load(signal);
      return Promise.all(list.candidates.filter(c => c.status === "human_confirmed").map(async c => {
        let error: string | undefined;
        try {
          requireTemplate(list.candidates.filter(e => e.logicalTableId === c.logicalTableId).length === 1,
            "template_candidate_missing_or_ambiguous");
          approvalFor(c, approvals);
          await read(c.logicalTableId, signal);
        } catch (e) { error = e instanceof Error ? e.message : "template_not_admitted"; }
        return { logicalTableId: c.logicalTableId, tableNumber: c.tableNumber, title: c.title,
          physicalPages: c.physicalPages, error };
      }));
    },
  };
}

function hasQuote(text: string, e: Evidence) {
  return !!e.quote && Number.isInteger(e.textOffset) && e.textOffset! >= 0 &&
    Array.from(text).slice(e.textOffset, e.textOffset! + Array.from(e.quote).length).join("") === e.quote;
}

function onLine(text: string, index: number, e: Evidence) {
  const lines = text.split("\n");
  const start = lines.slice(0, index).reduce((n, line) => n + Array.from(line).length + 1, 0);
  return e.textOffset! >= start && e.textOffset! + Array.from(e.quote!).length <= start + Array.from(lines[index]).length;
}
