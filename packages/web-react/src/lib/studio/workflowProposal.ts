import type { StudioWorkflowPatchPayload as Proposal } from "./iuiContext";
import type { DirectorTurnRecord, WorkflowEdge, WorkflowNode } from "./workflowTypes";

export interface ProposalBinding {
  ids: string[];
  // A partial/ambiguous association can only be used for navigation.
  navigationOnly?: boolean;
  duplicates?: string[];
  director?: boolean;
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : item,
  );
}

// Provenance hint for the original card (including subsequent local edits).
// Never use it by itself to authorize a run, replace, or delete.
export function proposalGroup(patch: Proposal): string {
  const source = canonical({
    nodes: patch.nodes.map(({ kind, label, config, refId, id }) => ({ kind, label, config, refId, id })),
    edges: patch.edges,
  });
  let h = 5381;
  for (let i = 0; i < source.length; i++) h = (Math.imul(h, 33) ^ source.charCodeAt(i)) >>> 0;
  return "iui:" + source.length.toString(36) + ":" + h.toString(36);
}

function matches(n: WorkflowNode, item: Proposal["nodes"][number]): boolean {
  return (!item.id || n.id === item.id) && n.label === item.label.trim().slice(0, 120) &&
    n.kind === item.kind &&
    Object.entries(item.config ?? {}).every(([key, val]) => canonical(val) === canonical(n.config[key]));
}

function exactBatch(patch: Proposal, nodes: readonly WorkflowNode[], edges: readonly WorkflowEdge[]): WorkflowNode[] | null {
  if (!patch.nodes.length || nodes.length < patch.nodes.length) return null;
  const ids = new Map<string, string>();
  const batch: WorkflowNode[] = [];
  const used = new Set<string>();
  for (const item of patch.nodes) {
    const candidates = nodes.filter(n => !used.has(n.id) && matches(n, item));
    if (candidates.length !== 1) return null;
    const match = candidates[0]!;
    used.add(match.id);
    if (item.refId) ids.set(item.refId, match.id);
    batch.push(match);
  }
  for (const e of patch.edges) {
    const source = e.sourceNodeId ?? ids.get(e.sourceRef ?? "");
    const target = e.targetNodeId ?? ids.get(e.targetRef ?? "");
    if (!edges.some(edge => source === edge.sourceNodeId && target === edge.targetNodeId &&
      e.sourcePort === edge.sourcePort && e.targetPort === edge.targetPort)) return null;
  }
  return batch;
}

export function directorNodeIds(turn?: DirectorTurnRecord): string[] {
  const writes = new Set(["apply_workflow_patch", "update_node_params", "apply_template", "run_workflow_nodes"]);
  return [...new Set(turn?.steps.flatMap(s =>
    s.status === "done" && writes.has(s.tool ?? "") ? s.targetNodeIds ?? [] : [],
  ))];
}

export function isActiveNode(n: WorkflowNode) {
  return n.status === "running" || n.status === "queued";
}

export function needsRun(n: WorkflowNode) {
  return !isActiveNode(n) && (n.status !== "succeeded" || n.stale);
}

function completed(n: WorkflowNode) {
  return n.status === "succeeded" && !n.stale;
}

function batchScore(nodes: WorkflowNode[]) {
  return nodes.some(isActiveNode) ? 3 : nodes.every(completed) ? 2 : nodes.some(completed) ? 1 : 0;
}

// Legacy expansions have random ids but all nodes from one atomic PATCH
// share a creation timestamp. Never mix the first half of one copy with another.
export function bindProposal(
  patch: Proposal,
  nodes: readonly WorkflowNode[],
  edges: readonly WorkflowEdge[],
  turn?: DirectorTurnRecord,
): ProposalBinding | null {
  if (!patch.nodes.length && patch.edges.length && patch.edges.every(e => edges.some(edge =>
    e.sourceNodeId === edge.sourceNodeId && e.targetNodeId === edge.targetNodeId &&
    e.sourcePort === edge.sourcePort && e.targetPort === edge.targetPort,
  ))) {
    return { ids: [...new Set(patch.edges.map(e => e.targetNodeId!))] };
  }
  const group = patch.proposalKey ?? proposalGroup(patch);
  const tagged = nodes.filter(n => n.groupId === group);
  const byTime = new Map<string, WorkflowNode[]>();
  for (const n of nodes) {
    const batch = byTime.get(n.createdAt) ?? [];
    batch.push(n);
    byTime.set(n.createdAt, batch);
  }
  const batches: WorkflowNode[][] = [];
  for (const batch of byTime.values()) {
    const exact = exactBatch(patch, batch, edges);
    if (exact) batches.push(exact);
  }
  if (!batches.length) {
    const unique = exactBatch(patch, nodes, edges);
    if (unique) batches.push(unique);
  }
  if (batches.length) {
    batches.sort((a, b) => batchScore(b) - batchScore(a));
    const first = batches[0]!;
    const copies = batches.slice(1).filter(batch => batch.every(n =>
      n.status === "idle" && !n.activeTakeId && !n.outputData && !n.lastError && !n.stale,
    ));
    return {
      ids: first.map(n => n.id),
      duplicates: copies.flatMap(batch => batch.map(n => n.id)),
      navigationOnly: batches.length > 1 && !first.every(completed),
    };
  }
  if (tagged.length) return { ids: tagged.map(n => n.id), navigationOnly: true };

  const touched = directorNodeIds(turn);
  if (touched.length) {
    const ids = touched.filter(id => nodes.some(n => n.id === id));
    return { ids, director: true, navigationOnly: !ids.length || ids.length !== touched.length };
  }
  return null;
}

/** Only allow scoped dirty runs when all dependent work is visible and ready. */
export function scopeWarning(ids: readonly string[], nodes: readonly WorkflowNode[], edges: readonly WorkflowEdge[]) {
  const scope = new Set(ids);
  const byId = new Map(nodes.map(n => [n.id, n]));
  if (ids.some(id => !byId.has(id))) return "部分节点已移除，请在画布上核对。";
  for (const edge of edges) {
    if (scope.has(edge.sourceNodeId) && !scope.has(edge.targetNodeId)) return "已连接其他分支，请到画布确认运行范围。";
    const source = byId.get(edge.sourceNodeId);
    if (scope.has(edge.targetNodeId) && !scope.has(edge.sourceNodeId) && (!source || !completed(source))) {
      return "请先在画布运行上游节点。";
    }
  }
  return null;
}

// Pre-fix storyboard cards could append a pristine draft, then an identical
// finished copy. Only collapse isolated, untouched legacy batches with a
// byte-for-byte equivalent configuration AND wiring and a completed sibling.
// A partial branch, an edit or any take disqualifies the entire draft.
export function legacyStoryboardCopies(
  nodes: readonly WorkflowNode[],
  edges: readonly WorkflowEdge[],
  takes: readonly { ownerId: string }[],
) {
  const drafts = new Map<string, string[][]>();
  const finished = new Map<string, string[]>();
  const knownTakes = new Set(takes.map(t => t.ownerId));
  const batches = new Map<string, WorkflowNode[]>();
  for (const n of nodes) {
    if (!n.createdAt) continue;
    const batch = batches.get(n.createdAt) ?? [];
    batch.push(n);
    batches.set(n.createdAt, batch);
  }
  for (const batch of batches.values()) {
    const cut = batch.filter(n => n.kind === "compose_cut");
    if (cut.length !== 1 || batch.some(n => n.groupId) ||
      !batch.some(n => n.kind === "gen_video" && /^镜.+ 视频$/.test(n.label))) continue;
    const labels = new Map(batch.map(n => [n.id, n.kind + ":" + n.label]));
    if (new Set(labels.values()).size !== batch.length) continue;
    const links = edges.filter(e => labels.has(e.sourceNodeId) || labels.has(e.targetNodeId));
    if (links.some(e => !labels.has(e.sourceNodeId) || !labels.has(e.targetNodeId))) continue;
    const upstream = new Set([cut[0]!.id]);
    for (const id of upstream) {
      for (const e of links) if (e.targetNodeId === id) upstream.add(e.sourceNodeId);
    }
    if (upstream.size !== batch.length) continue;
    const key = canonical([
      batch.map(n => canonical([labels.get(n.id), n.config])).sort(),
      links.map(e => canonical([labels.get(e.sourceNodeId), e.sourcePort, labels.get(e.targetNodeId), e.targetPort])).sort(),
    ]);
    if (batch.every(completed) && cut[0]?.activeTakeId) finished.set(key, [...labels.keys()]);
    else if (batch.every(n => n.status === "idle" && !n.stale && !n.activeTakeId && !n.outputData &&
      !n.lastError && !knownTakes.has(n.id) && n.createdAt === n.updatedAt)) {
      const groups = drafts.get(key) ?? [];
      groups.push([...labels.keys()]);
      drafts.set(key, groups);
    }
  }
  const hidden = new Set<string>();
  const results: string[] = [];
  for (const [key, ids] of finished) {
    const matching = drafts.get(key);
    if (!matching) continue;
    for (const batch of matching) for (const id of batch) hidden.add(id);
    results.push(...ids);
  }
  return { hidden, results };
}
