import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planLitragRequest } from "../ocLitragCli.js";

describe("ocLitragCli · planLitragRequest", () => {
  it("支持 query --mode auto|hybrid|tree 与 --top-k / --docs", () => {
    const res = planLitragRequest(
      ["query", "liability", "cap", "--docs", "doc:1,doc:2", "--top-k", "6", "--mode", "tree"],
      {},
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.plan.endpoint, "litrag/query");
    assert.deepEqual(res.plan.body, {
      query: "liability cap",
      docIds: ["doc:1", "doc:2"],
      topK: 6,
      mode: "tree",
    });

    const hybrid = planLitragRequest(["query", "revenue", "--docs", "doc:1", "--mode", "hybrid"], {});
    assert.equal(hybrid.ok, true);
    if (hybrid.ok) {
      assert.equal(hybrid.plan.body.mode, "hybrid");
    }
  });

  it("拒绝非法 --mode", () => {
    const bad = planLitragRequest(["query", "revenue", "--docs", "doc:1", "--mode", "vector"], {});
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.match(bad.error, /invalid --mode/);
    }
  });

  it("支持 tree <docId> 与 --rebuild", () => {
    const res = planLitragRequest(["tree", "doc:abc123"], {});
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.plan.endpoint, "litrag/tree");
      assert.deepEqual(res.plan.body, { docId: "doc:abc123" });
    }

    const rebuilt = planLitragRequest(["tree", "doc:abc123", "--rebuild"], {});
    assert.equal(rebuilt.ok, true);
    if (rebuilt.ok) {
      assert.equal(rebuilt.plan.endpoint, "litrag/tree");
      assert.deepEqual(rebuilt.plan.body, { docId: "doc:abc123", rebuild: true });
    }

    const missing = planLitragRequest(["tree"], {});
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.match(missing.error, /tree <docId>/);
    }
  });

  it("工作区开启时 query 可省略 --docs 并透传 projectId", () => {
    const res = planLitragRequest(
      ["query", "risk factors", "--mode", "auto"],
      { OC_RESEARCH_WORKSPACE: "1", OC_RESEARCH_PROJECT: "proj-42" },
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.plan.body, {
        query: "risk factors",
        mode: "auto",
        projectId: "proj-42",
      });
    }
  });
});
