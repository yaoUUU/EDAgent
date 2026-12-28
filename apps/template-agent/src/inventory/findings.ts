import { ToolFailure } from "@edagent/harness";
import type { Finding, InventoryDraft, Link, Proposal } from "./model.js";

function invalid(): never { throw new ToolFailure("evidence_mismatch"); }

// Resolve local aliases only after the original page and grid observations have been verified.
export function resolveFindings(draft: InventoryDraft, proposal: Proposal) {
  const { tables, evidence, links, fragments } = draft;
  function resolve(input: NonNullable<Proposal["tables"][number]["templateBasis"]>, ids: string[]): Finding {
    const evidenceRefs = input.refs.map(alias => {
      const matches = evidence.filter(e => {
        const id = e.candidateId ?? e.relatedCandidateId;
        return id && ids.includes(id) && alias === id + ":" + (e.cellId ?? e.evidenceType);
      });
      return matches.length === 1 ? matches[0].evidenceId : invalid();
    });
    if (new Set(evidenceRefs).size !== evidenceRefs.length) invalid();
    return { reason: input.reason, evidenceRefs };
  }
  for (const [i, table] of tables.entries()) {
    const input = proposal.tables[i];
    for (const key of ["classificationBasis", "templateBasis"] as const) {
      const basis = input[key];
      if (!basis) continue;
      const finding = resolve(basis, table.fragmentIds);
      if (!evidence.some(e => e.cellId && finding.evidenceRefs.includes(e.evidenceId))) invalid();
      table[key] = finding;
    }
  }

  const owner = (id: string) => tables.find(t => t.fragmentIds.includes(id));
  for (const { from, to, outcome, support, against } of proposal.links ?? []) {
    const a = fragments.find(f => f.fragmentId === from);
    const b = fragments.find(f => f.fragmentId === to);
    if (!a || !b || from === to || (b.physicalPage !== a.physicalPage + 1 &&
        !(outcome !== "merge" && b.physicalPage === a.physicalPage && fragments.indexOf(a) < fragments.indexOf(b))) ||
        links.some(l => l.from === from && l.to === to)) invalid();
    const same = !!owner(from) && owner(from) === owner(to);
    if (same !== (outcome === "merge")) invalid();
    const pair: Link<Finding> = { from, to, outcome };
    if (support) pair.support = resolve(support, [from, to]);
    if (against) pair.against = resolve(against, [from, to]);
    const decisive = outcome === "merge" ? pair.support : outcome === "separate" ? pair.against : undefined;
    if (outcome !== "unresolved" && (!decisive || ![from, to].every(id =>
      evidence.some(e => e.candidateId === id && e.cellId && decisive.evidenceRefs.includes(e.evidenceId))))) invalid();
    links.push(pair);
  }
  for (const { fragmentIds, continuationType } of tables) {
    for (const [i, to] of fragmentIds.entries()) {
      if (i && (continuationType === "unknown" || !links.some(l => l.outcome === "merge" &&
          l.from === fragmentIds[i - 1] && l.to === to))) invalid();
    }
  }
}
