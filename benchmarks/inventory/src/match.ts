import { isBox, unique, type Box, type Fragment, type Prediction, type ReferenceTable, type Table } from "./model.js";

export const normalized = (s: string | null | undefined) => (s ?? "").normalize("NFKC").replace(/\s+/gu, "");
export const numberKey = (s: string | null | undefined) => normalized(s).replace(/^表/u, "");
const area = (box: Box) => (box[2] - box[0]) * (box[3] - box[1]);
const overlap = (a: Box, b: Box) => {
  const common = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
    Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return common / (area(a) + area(b) - common);
};

export function matchInventory(reference: ReferenceTable[], prediction: Prediction, scope: Set<number>) {
  const expected = reference.filter(t => t.physicalPages.some(page => scope.has(page)));
  const fragments = prediction.fragments.filter(f => scope.has(f.physicalPage));
  const fragmentById = new Map(fragments.map(f => [f.fragmentId, f]));
  const observed = prediction.tables.filter(t => t.physicalPages.some(page => scope.has(page)) ||
    t.contextPages.some(page => scope.has(page)) || t.fragmentIds.some(id => fragmentById.has(id)));
  const observedOwner = new Map<string, Table[]>();
  for (const table of observed) for (const id of table.fragmentIds) {
    const owners = observedOwner.get(id) ?? [];
    owners.push(table);
    observedOwner.set(id, owners);
  }
  const expectedFragments = expected.flatMap(table =>
    table.fragments.filter(f => scope.has(f.physicalPage)).map(f => ({ ...f, table })));
  const byPage = new Map<number, Fragment[]>();
  for (const f of fragments) {
    const all = byPage.get(f.physicalPage) ?? [];
    all.push(f);
    byPage.set(f.physicalPage, all);
  }

  type Edge = { refId: string; foundId: string; iou: number; score: number };
  const byReference = new Map<string, Edge[]>();
  const byPrediction = new Map<string, Edge[]>();
  for (const ref of expectedFragments) {
    if (!isBox(ref.boundingBox)) continue;
    for (const found of byPage.get(ref.physicalPage) ?? []) {
      if (!isBox(found.boundingBox) || prediction.invalidFragments.has(found.fragmentId)) continue;
      const iou = overlap(ref.boundingBox, found.boundingBox);
      if (iou < 0.50) continue;
      const owner = observedOwner.get(found.fragmentId);
      const title = !!normalized(ref.table.title) && owner?.length === 1 &&
        normalized(ref.table.title) === normalized(owner[0].title);
      const identity = title && !!numberKey(ref.table.tableNumber) && numberKey(ref.table.tableNumber) === numberKey(owner[0].tableNumber);
      // Geometry supplies the required locator. Identity can corroborate a tight comparison.
      const edge = { refId: ref.id, foundId: found.fragmentId, iou, score: iou + (title ? 0.06 : 0) + (identity ? 0.03 : 0) };
      const outgoing = byReference.get(ref.id) ?? [];
      outgoing.push(edge);
      byReference.set(ref.id, outgoing);
      const incoming = byPrediction.get(found.fragmentId) ?? [];
      incoming.push(edge);
      byPrediction.set(found.fragmentId, incoming);
    }
  }
  function strongest(edges: Edge[]) {
    const [best, rival] = edges.sort((a, b) => b.score - a.score);
    return best.iou >= 0.60 && (!rival || best.score - rival.score >= 0.12) ? best : undefined;
  }
  const referencesToPredictions = new Map([...byReference].flatMap(([id, edges]) => {
    const best = strongest(edges);
    return best && strongest(byPrediction.get(best.foundId)!) === best ? [[id, best.foundId] as const] : [];
  }));
  const predictionsToReferences = new Map([...referencesToPredictions].map(([id, found]) => [found, id]));
  const unresolvedFragments = new Map(expectedFragments.flatMap(f => {
    const alternatives = byReference.get(f.id);
    if (referencesToPredictions.has(f.id) || (!alternatives && isBox(f.boundingBox))) return [];
    return [[f.id, alternatives ?? []] as const];
  }));
  const rowByFragment = new Map(expected.flatMap(t => t.fragments.map(f => [f.id, t.id] as const)));
  const foundReferenceIds = new Map(observed.map(table => [table.tableId, unique(table.fragmentIds.flatMap(id => {
    const matched = predictionsToReferences.get(id);
    return matched ? rowByFragment.get(matched)! : [];
  }))]));
  const logical = expected.map(ref => {
    const hits = ref.fragments.flatMap(f => referencesToPredictions.get(f.id) ?? []);
    const overlaps = unique(hits.flatMap(id => observedOwner.get(id) ?? []));
    const exact = overlaps.length === 1 && hits.length === ref.fragments.length &&
      overlaps[0].fragmentIds.length === hits.length && overlaps[0].fragmentIds.every(id => hits.includes(id))
      ? overlaps[0] : undefined;
    const ambiguous = ref.fragments.some(f => unresolvedFragments.has(f.id)) ||
      hits.some(id => (observedOwner.get(id)?.length ?? 0) > 1);
    const truncated = ref.physicalPages.some(p => !scope.has(p));
    return { reference: ref, exact: ambiguous || truncated ? undefined : exact, overlaps, hits, ambiguous, truncated };
  });
  return { expected, expectedFragments, observed, fragments, fragmentById, logical, observedOwner, foundReferenceIds,
    referencesToPredictions, predictionsToReferences, unresolvedFragments };
}
