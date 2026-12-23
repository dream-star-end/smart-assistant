import { describe, expect, it } from "vitest";
import { buildStoryboardWorkflowPatch, materializeWorkflowPatch, saveWorkflowProposal } from "./storyboardExpand";
import { bindProposal, proposalGroup, legacyStoryboardCopies, scopeWarning } from "./workflowProposal";
import type { DirectorTurnRecord, WorkflowEdge, WorkflowGraphPatch, WorkflowNode } from "./workflowTypes";

const shots = [
  { no: "1", title: "穿云入天门", prompt: "穿越云海", line: "飞上蓝天。", duration: 5 },
  { no: "2", title: "凌空见天阙", prompt: "镜头抬升", line: "远景。", duration: 5 },
];
const proposal = buildStoryboardWorkflowPatch({ title: "云海天阙", shots });

function batch(key: string, finished: boolean) {
  let i = 0;
  const { upsertNodes, upsertEdges } = materializeWorkflowPatch(proposal, [], () => key + ++i);
  const nodes: WorkflowNode[] = upsertNodes.map(n => ({
    id: n.id!, kind: n.kind!, label: n.label!, position: n.position!, config: n.config!, groupId: null,
    projectId: "test", createdAt: key, updatedAt: key, status: finished ? "succeeded" : "idle",
    activeTakeId: finished && n.kind === "compose_cut" ? "movie" : null, outputData: null,
    stale: false, progress: finished ? 100 : 0, progressLabel: "", lastError: null,
  }));
  const edges: WorkflowEdge[] = upsertEdges.map(e => ({ ...e, projectId: "test", id: key + ++i }));
  return { nodes, edges };
}

const director = {
  steps: [{ id: "step", kind: "tool", tool: "update_node_params", status: "done", targetNodeIds: ["original"] }],
} as DirectorTurnRecord;

describe("studio proposal binding", () => {
  it("binds the actual finished copy, not an idle duplicate or earlier director work; never writes on replay", async () => {
    const idle = batch("draft", false);
    const done = batch("final", true);
    const nodes = [...idle.nodes, ...done.nodes];
    const edges = [...idle.edges, ...done.edges];
    const binding = bindProposal(proposal, nodes, edges, director);
    expect(binding?.ids).toEqual(done.nodes.map(n => n.id));
    expect(binding?.duplicates).toEqual(idle.nodes.map(n => n.id));
    expect(legacyStoryboardCopies(nodes, edges, [])).toEqual({ hidden: new Set(binding?.duplicates), results: binding?.ids });
    const before = JSON.stringify({ nodes, edges });
    const result = await saveWorkflowProposal(proposal, nodes, edges, async () => { throw new Error("unexpected write"); });
    expect(result.nodeIds).toEqual(binding?.ids);
    expect(JSON.stringify({ nodes, edges })).toBe(before);
  });

  it("never folds a modified draft, a take, a connected branch or a partial result", () => {
    const draft = batch("draft", false);
    const done = batch("done", true);
    const nodes = [...draft.nodes, ...done.nodes];
    const edges = [...draft.edges, ...done.edges];
    const first = nodes[0]!;
    const edited = (patch: Partial<WorkflowNode>) => [{ ...first, ...patch }, ...nodes.slice(1)];
    for (const patch of [
      { config: { ...first.config, text: "新稿" } }, { updatedAt: "moved" }, { activeTakeId: "take" }, { groupId: "branch" },
    ]) expect(legacyStoryboardCopies(edited(patch), edges, []).hidden.size).toBe(0);
    expect(legacyStoryboardCopies(nodes, edges, [{ ownerId: first.id }]).hidden.size).toBe(0);
    expect(legacyStoryboardCopies(nodes, edges.slice(1), []).hidden.size).toBe(0);
    expect(legacyStoryboardCopies(nodes, [...edges, { ...edges[0]!, sourceNodeId: "outside" }], []).hidden.size).toBe(0);
    done.nodes[0]!.stale = true;
    expect(legacyStoryboardCopies(nodes, edges, []).hidden.size).toBe(0);
  });

  it("links a director-applied custom DAG rather than expanding a second storyboard-shaped DAG", () => {
    const one = { ...batch("old", false).nodes[0]!, id: "original", label: "母版设定" };
    expect(bindProposal(proposal, [one], [], director)).toMatchObject({ director: true, ids: ["original"] });
    expect(bindProposal(proposal, [], [], director)).toMatchObject({ navigationOnly: true, ids: [] });
    expect(bindProposal(proposal, [one], [], {
      ...director, steps: director.steps.map(s => ({ ...s, tool: "inspect_workspace" })),
    })).toBeNull();
  });

  it("does not silently drop shots 13..24 and never overwrites existing coordinates", async () => {
    const long = buildStoryboardWorkflowPatch({ shots: Array.from({ length: 24 }, (_, i) => ({ ...shots[0]!, no: String(i + 1) })) });
    expect(long.nodes).toHaveLength(74);
    const first = batch("old", false).nodes[0]!;
    const patch = { nodes: [{ id: first.id, kind: first.kind, label: "换个名字", config: { text: "新稿" } }], edges: [] };
    const writes: WorkflowGraphPatch[] = [];
    await saveWorkflowProposal(patch, [first], [], async p => { writes.push(p); });
    expect(writes[0]).toMatchObject({ expectedNodeIds: [first.id], upsertNodes: [{ id: first.id, position: first.position }] });
    await expect(saveWorkflowProposal(long, batch("old", false).nodes, [], async p => { writes.push(p); })).rejects.toThrow("80 个节点");
    expect(writes).toHaveLength(1);
  });

  it("recognizes an edited card across remount and fences unsafe scopes and broken references", () => {
    const draft = batch("draft", false);
    const key = proposalGroup(proposal);
    const modified = draft.nodes.map(n => ({ ...n, groupId: key, config: { text: "edited" } }));
    expect(bindProposal(proposal, modified, draft.edges)).toMatchObject({ navigationOnly: true });
    expect(scopeWarning([modified[0]!.id], modified, draft.edges)).toMatch(/分支/);
    expect(scopeWarning([modified[1]!.id, modified[2]!.id, modified.at(-1)!.id], modified, draft.edges)).toMatch(/上游/);
    expect(scopeWarning(["gone"], modified, draft.edges)).toMatch(/移除/);
    expect(() => materializeWorkflowPatch({ ...proposal, nodes: proposal.nodes.slice(1) }, [])).toThrow("连线");
  });
});
