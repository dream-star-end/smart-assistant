import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { NormalizedDocument } from "@openclaude/protocol/research";
import { mintDocument } from "../research/ingest.js";
import { type SemanticQueryDeps, queryDocuments } from "../research/litrag.js";
import {
  type TreeFlashDeps,
  TreeRagFallbackError,
  buildDocumentTreeIndex,
  queryDocumentsTree,
} from "../research/litragTree.js";
import { getDocumentTree, litragQuery } from "../research/researchHandlers.js";

function makeStructuredContractDoc(): NormalizedDocument {
  return mintDocument({
    text: "",
    title: "Master Services Agreement",
    layoutBlocks: [
      {
        page: 1,
        bbox: [0.1, 0.1, 0.85, 0.16],
        text: "# 1 Definitions",
      },
      {
        page: 1,
        bbox: [0.1, 0.2, 0.88, 0.32],
        text: 'For purposes of this Agreement, "Critical Outage" means any unplanned downtime exceeding 30 consecutive minutes.',
      },
      {
        page: 3,
        bbox: [0.1, 0.12, 0.82, 0.18],
        text: "# 2 Service Fees",
      },
      {
        page: 3,
        bbox: [0.1, 0.22, 0.88, 0.34],
        text: "Customer shall pay the annual platform subscription fee within 30 calendar days of invoice date.",
      },
      {
        page: 7,
        bbox: [0.1, 0.15, 0.85, 0.21],
        text: "# 3 Liability and Remedies",
      },
      {
        page: 7,
        bbox: [0.1, 0.26, 0.9, 0.42],
        text: "Upon any Critical Outage, Provider shall issue a service credit equal to 15% of the monthly fee and cap aggregate damages at 12 months of fees.",
      },
      {
        page: 8,
        bbox: [0.1, 0.15, 0.85, 0.21],
        text: "## 3.1 Exceptions",
      },
      {
        page: 8,
        bbox: [0.1, 0.26, 0.9, 0.39],
        text: "The liability cap does not apply to willful misconduct, confidentiality breach, or intellectual property infringement.",
      },
    ],
  });
}

function makeFlashDeps(
  handler: (body: Record<string, unknown>) => { status?: number; json: unknown },
): TreeFlashDeps {
  return {
    apiKey: "test-go-key",
    flashFetch: async (_fetchImpl, input) => {
      const out = handler(input.body);
      return new Response(JSON.stringify(out.json), {
        status: out.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    },
  };
}

describe("litragTree · PageIndex 无向量树状目录推理 RAG", () => {
  it("buildDocumentTreeIndex 构建层级章节树并合并页码区间（含 LLM 摘要与无 key 确定性兜底）", async () => {
    const doc = makeStructuredContractDoc();

    // 1) 无 flashFetch → 确定性首句摘要兜底
    const extractive = await buildDocumentTreeIndex(doc);
    assert.equal(extractive.version, 1);
    assert.equal(extractive.summarySource, "extractive");
    assert.equal(extractive.rootIds.length, 3);
    const sec3 = extractive.nodes.find((n) => n.title.includes("3 Liability"));
    assert.ok(sec3, "应存在第 3 章根节点");
    assert.equal(sec3?.startPage, 7);
    assert.equal(sec3?.endPage, 8, "父节点应汇总子章节 3.1 的第 8 页");
    assert.equal(sec3?.childIds.length, 1);

    // 2) 有 flashFetch → 精炼节点摘要
    const llmTree = await buildDocumentTreeIndex(
      doc,
      makeFlashDeps(() => ({
        json: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                summaries: {
                  [sec3!.nodeId]: "约定严重故障的服务信用补偿比例与年度责任上限",
                },
              }),
            },
          ],
        },
      })),
    );
    assert.equal(llmTree.summarySource, "llm");
    const refined = llmTree.nodes.find((n) => n.nodeId === sec3!.nodeId);
    assert.equal(refined?.summary, "约定严重故障的服务信用补偿比例与年度责任上限");
  });

  it("buildDocumentTreeIndex 对无显式标题的长跨页文档自动按页窗补子节点", async () => {
    const blocks = Array.from({ length: 10 }, (_, idx) => ({
      page: idx + 1,
      bbox: [0.1, 0.15, 0.9, 0.4] as [number, number, number, number],
      text: `Paragraph content on page ${idx + 1} discussing operational milestones and compliance obligations.`,
    }));
    const flatDoc = mintDocument({ text: "", title: "Flat Filing", layoutBlocks: blocks });
    const tree = await buildDocumentTreeIndex(flatDoc);
    assert.equal(tree.rootIds.length, 1);
    const root = tree.nodes.find((n) => n.nodeId === tree.rootIds[0])!;
    assert.ok(root.childIds.length >= 3, `应按页窗拆分为 ≥3 个子节点，实际 ${root.childIds.length}`);
    assert.equal(root.startPage, 1);
    assert.equal(root.endPage, 10);
  });

  it("queryDocumentsTree 沿目录树跨章节推理并铸造带 page+bbox 的权威 verbatim QuoteHandle", async () => {
    const doc = makeStructuredContractDoc();
    const tree = await buildDocumentTreeIndex(doc);
    const cachedDoc: NormalizedDocument = { ...doc, treeIndex: tree };
    const defNode = tree.nodes.find((n) => n.title.includes("1 Definitions"))!;
    const excNode = tree.nodes.find((n) => n.title.includes("3.1 Exceptions"))!;

    const flashDeps = makeFlashDeps(() => ({
      json: {
        choices: [
          {
            message: {
              content: JSON.stringify({
                selected: [
                  {
                    docRef: "d0",
                    nodeIds: [defNode.nodeId, excNode.nodeId, "nonexistent-node"],
                    reason: "需联合核查严重故障定义与责任上限例外条款",
                  },
                ],
              }),
            },
          },
        ],
      },
    }));

    const res = await queryDocumentsTree(
      [cachedDoc],
      "What are the unlimited liability carve-outs?",
      { topK: 5 },
      flashDeps,
    );

    assert.equal(res.updatedDocs.length, 0, "已有缓存 treeIndex 不应重复构建");
    assert.equal(res.trace.length, 1);
    assert.deepEqual(res.trace[0]?.nodeIds, [defNode.nodeId, excNode.nodeId]);
    assert.ok(res.quotes.length >= 2);

    // 验证所有 QuoteHandle 均逐字等于权威 span.text 且携带 page / bbox / sectionPath
    for (const q of res.quotes) {
      const span = doc.spans.find((s) => s.spanId === q.spanId);
      assert.ok(span, "quote 必须指向真实 span");
      assert.equal(q.text, span?.text, "quote.text 必须严格逐字等于权威 span.text");
      assert.equal(q.page, span?.page);
      assert.deepEqual(q.bbox, span?.bbox);
      assert.deepEqual(q.sectionPath, span?.sectionPath);
    }
    assert.ok(
      res.quotes.some((q) => q.text.includes("willful misconduct")),
      "应命中第 8 页责任上限例外条款",
    );
  });

  it("queryDocumentsTree 无 flashFetch 或返回非法响应时抛 TreeRagFallbackError", async () => {
    const doc = makeStructuredContractDoc();
    await assert.rejects(
      () => queryDocumentsTree([doc], "liability cap", { topK: 4 }),
      TreeRagFallbackError,
    );
    await assert.rejects(
      () =>
        queryDocumentsTree(
          [doc],
          "liability cap",
          { topK: 4 },
          makeFlashDeps(() => ({ status: 500, json: { error: "upstream down" } })),
        ),
      TreeRagFallbackError,
    );
  });

  it("litragQuery 支持 mode=tree 缓存写回 JSONB，异常时 100% 平滑回落 semantic / lexical", async () => {
    const doc = makeStructuredContractDoc();
    const store = new Map<string, NormalizedDocument>([[doc.docId, doc]]);
    let putCount = 0;

    // 1) mode=tree 成功并缓存 treeIndex
    const okFlash = makeFlashDeps(() => ({
      json: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              selected: [{ docRef: "d0", nodeIds: ["n2"], reason: "责任条款章节" }],
            }),
          },
        ],
      },
    }));

    const treeOut = await litragQuery(
      1,
      [doc.docId],
      "service credit percentage",
      { topK: 4, mode: "tree" },
      {
        getDocument: async (_uid, id) => store.get(id) ?? null,
        putDocument: async (_uid, updated) => {
          putCount++;
          store.set(updated.docId, updated);
        },
        tree: okFlash,
      },
    );
    assert.equal(treeOut.modeUsed, "tree");
    assert.equal(putCount, 1, "首次构建 treeIndex 应写回 normalized_json 缓存");
    assert.ok(store.get(doc.docId)?.treeIndex?.nodes.length);

    // 2) flash 故障 → 平滑回落 semantic
    let semanticCalled = false;
    const fakeSem: SemanticQueryDeps = {
      embed: async (texts) => {
        semanticCalled = true;
        return texts.map(() => new Float32Array([1, 0, 0, 0]));
      },
      getCached: async () => new Map(),
      putCached: async () => {},
    };
    const fallbackToSem = await litragQuery(
      1,
      [doc.docId],
      "annual platform subscription fee",
      { topK: 3, mode: "tree" },
      {
        getDocument: async (_uid, id) => store.get(id) ?? null,
        semantic: fakeSem,
        tree: makeFlashDeps(() => ({ status: 503, json: { error: "boom" } })),
      },
    );
    assert.equal(semanticCalled, true);
    assert.equal(fallbackToSem.modeUsed, "hybrid");
    assert.ok(fallbackToSem.quotes.length > 0);

    // 3) flash 与 semantic 均不可用 → 回落确定性纯 TF lexical
    const fallbackToLex = await litragQuery(
      1,
      [doc.docId],
      "annual platform subscription fee",
      { topK: 3, mode: "tree" },
      {
        getDocument: async (_uid, id) => store.get(id) ?? null,
        tree: makeFlashDeps(() => ({ status: 500, json: {} })),
      },
    );
    assert.equal(fallbackToLex.modeUsed, "lexical");
    const baseline = queryDocuments([doc], "annual platform subscription fee", { topK: 3 });
    assert.deepEqual(
      fallbackToLex.quotes.map((q) => q.text),
      baseline.map((q) => q.text),
    );
  });

  it("getDocumentTree 复用缓存且支持 rebuild 强制刷新", async () => {
    const doc = makeStructuredContractDoc();
    const store = new Map<string, NormalizedDocument>([[doc.docId, doc]]);
    let writes = 0;

    const first = await getDocumentTree(
      1,
      doc.docId,
      {},
      {
        getDocument: async (_uid, id) => store.get(id) ?? null,
        putDocument: async (_uid, updated) => {
          writes++;
          store.set(updated.docId, updated);
        },
      },
    );
    assert.ok(first);
    assert.equal(writes, 1);

    const second = await getDocumentTree(
      1,
      doc.docId,
      {},
      {
        getDocument: async (_uid, id) => store.get(id) ?? null,
        putDocument: async (_uid, updated) => {
          writes++;
          store.set(updated.docId, updated);
        },
      },
    );
    assert.equal(writes, 1, "命中缓存不应重写 DB");
    assert.equal(second?.treeIndex.builtAt, first?.treeIndex.builtAt);

    const rebuilt = await getDocumentTree(
      1,
      doc.docId,
      { rebuild: true },
      {
        getDocument: async (_uid, id) => store.get(id) ?? null,
        putDocument: async (_uid, updated) => {
          writes++;
          store.set(updated.docId, updated);
        },
      },
    );
    assert.equal(writes, 2, "rebuild=true 应刷新缓存");
    assert.ok(rebuilt?.treeIndex.nodes.length);
  });
});
