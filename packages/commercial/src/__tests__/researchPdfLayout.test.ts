import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractLocal, isNeedsOcr, mintDocument } from "../research/ingest.js";
import {
  type PdfLayoutResult,
  extractPdfLayoutWithDocling,
  extractPdfLayoutWithPython,
  normalizeBbox,
} from "../research/pdfLayout.js";
import { locateDocumentSpan } from "../research/spanLocator.js";

describe("pdfLayout & ingest page+bbox", () => {
  it("normalizeBbox 正确归一化左上原点与 PDF 左下原点并钳制到 [0,1]", () => {
    assert.deepEqual(normalizeBbox(60, 100, 540, 200, 600, 800), [0.1, 0.125, 0.9, 0.25]);
    // PDF 左下原点：yBottom=600, yTop=700, pageHeight=800 → 顶部距离 100/800=0.125, 底部 200/800=0.25
    assert.deepEqual(
      normalizeBbox(60, 600, 540, 700, 600, 800, { bottomLeftOrigin: true }),
      [0.1, 0.125, 0.9, 0.25],
    );
    assert.deepEqual(normalizeBbox(-20, -10, 650, 900, 600, 800), [0, 0, 1, 1]);
    assert.equal(normalizeBbox(10, 10, 10, 10, 600, 800), undefined);
    assert.equal(normalizeBbox(10, 10, 100, 100, 0, 800), undefined);
  });

  it("extractPdfLayoutWithPython 解析 pdfplumber JSON 输出并推断标题层级", async () => {
    const res = await extractPdfLayoutWithPython(Buffer.from("%PDF-1.4 fake"), {
      runner: async () => ({
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          engine: "pdfplumber",
          title: "Annual Report 2026",
          pageCount: 2,
          blocks: [
            { page: 1, bbox: [0.1, 0.08, 0.6, 0.13], text: "1 Financial Highlights" },
            {
              page: 1,
              bbox: [0.1, 0.18, 0.9, 0.3],
              text: "Total revenue increased by 28.4% year-over-year to $4.2 billion in fiscal 2026.",
            },
            { page: 2, bbox: [0.1, 0.1, 0.55, 0.15], text: "1.1 Risk Factors" },
            {
              page: 2,
              bbox: [0.1, 0.2, 0.88, 0.34],
              text: "Supply chain concentration and foreign exchange fluctuations remain primary risks.",
            },
          ],
        }),
      }),
    });

    assert.ok(res);
    assert.equal(res.engine, "pdfplumber");
    assert.equal(res.pageCount, 2);
    assert.equal(res.blocks.length, 4);
    assert.deepEqual(res.blocks[1]?.sectionPath, ["1 Financial Highlights"]);
    assert.deepEqual(res.blocks[3]?.sectionPath, ["1 Financial Highlights", "1.1 Risk Factors"]);
    assert.equal(res.blocks[3]?.page, 2);
    assert.deepEqual(res.blocks[3]?.bbox, [0.1, 0.2, 0.88, 0.34]);
  });

  it("keeps Python engine provenance separate from pdfjs and preserves legacy receipts", async () => {
    for (const [engine, expected] of [
      ["pypdfium2", "pypdfium2"], [undefined, "pdfplumber"], ["pdfjs", "pdfplumber"],
      ["unknown", "pdfplumber"], [["docling"], "pdfplumber"],
    ] as const) {
      const result = await extractPdfLayoutWithPython(Buffer.from("%PDF-1.4 fixture"), {
        runner: async (_command, args) => {
          assert.ok(args[1]?.includes('"engine": "pdfplumber"'));
          assert.ok(args[1]?.includes('"engine": "pypdfium2"'));
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify({ ok: true, engine, blocks: [{ page: 1, text: "Retained layout text with enough characters to satisfy the paragraph threshold." }] }),
          };
        },
      });
      assert.equal(result?.engine, expected);
      assert.equal(result?.blocks[0]?.text, "Retained layout text with enough characters to satisfy the paragraph threshold.");
    }
  });

  it("extractPdfLayoutWithDocling 无 venv 时零报错跳过；有 venv 时串行执行且强制 num_workers=0", async () => {
    const skipped = await extractPdfLayoutWithDocling(Buffer.from("%PDF-1.4 fake"), {
      doclingPythonPath: "/nonexistent/doclingenv/bin/python",
      pathExists: () => false,
    });
    assert.equal(skipped, null);

    let inFlight = 0;
    let maxInFlight = 0;
    const seenEnvs: Array<Record<string, string> | undefined> = [];
    const mockRunner = async (
      _cmd: string,
      _args: string[],
      opts: { env?: Record<string, string> },
    ) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      seenEnvs.push(opts.env);
      await new Promise((r) => setTimeout(r, 25));
      inFlight--;
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          engine: "docling",
          pageCount: 1,
          blocks: [
            {
              page: 1,
              bbox: [0.08, 0.12, 0.92, 0.38],
              text: "Complex multi-column financial statement table extracted via isolated CPU-only Docling worker.",
            },
          ],
        }),
      };
    };

    const [r1, r2] = await Promise.all([
      extractPdfLayoutWithDocling(Buffer.from("%PDF-1.4 a"), {
        doclingPythonPath: "/mock/docling/python",
        pathExists: () => true,
        runner: mockRunner,
      }),
      extractPdfLayoutWithDocling(Buffer.from("%PDF-1.4 b"), {
        doclingPythonPath: "/mock/docling/python",
        pathExists: () => true,
        runner: mockRunner,
      }),
    ]);

    assert.equal(maxInFlight, 1, "Docling CPU-only 并发必须严格串行 (concurrency=1)");
    assert.equal(r1?.engine, "docling");
    assert.equal(r2?.engine, "docling");
    assert.equal(seenEnvs[0]?.DOCLING_NUM_WORKERS, "0");
    assert.equal(seenEnvs[0]?.OMP_NUM_THREADS, "4");
  });

  it("extractLocal + mintDocument + locateDocumentSpan 端到端保留 page+bbox 且 docId 确定性不变", async () => {
    const fakeLayout: PdfLayoutResult = {
      engine: "pdfplumber",
      title: "Quarterly Filing",
      pageCount: 3,
      text: "1 Overview\n\nConsolidated gross margin reached 64.2% driven by enterprise adoption.",
      blocks: [
        { page: 1, bbox: [0.1, 0.1, 0.5, 0.15], text: "1 Overview", sectionPath: ["1 Overview"] },
        {
          page: 3,
          bbox: [0.12, 0.3, 0.88, 0.44],
          text: "Consolidated gross margin reached 64.2% driven by enterprise adoption.",
          sectionPath: ["1 Overview"],
        },
      ],
    };

    const extracted = await extractLocal(Buffer.from("%PDF-1.4"), "application/pdf", "q3.pdf", {
      layoutImpl: async () => fakeLayout,
    });
    assert.equal(isNeedsOcr(extracted), false);
    if (isNeedsOcr(extracted)) return;
    assert.equal(extracted.layoutBlocks?.length, 2);

    const docWithBbox = mintDocument({
      text: extracted.text,
      title: extracted.title,
      layoutBlocks: extracted.layoutBlocks,
    });
    const docPlain = mintDocument({
      text: extracted.text,
      title: extracted.title,
    });

    // docId 仅哈希 spanId+text，附加 page/bbox 绝不破坏既有 docId 内容寻址确定性
    assert.equal(docWithBbox.docId, docPlain.docId);
    assert.equal(docWithBbox.spans[1]?.page, 3);
    assert.deepEqual(docWithBbox.spans[1]?.bbox, [0.12, 0.3, 0.88, 0.44]);
    assert.equal(
      extracted.text.slice(docWithBbox.spans[1]!.charStart, docWithBbox.spans[1]!.charEnd),
      docWithBbox.spans[1]!.text,
    );

    const located = locateDocumentSpan(docWithBbox, docWithBbox.spans[1]!.spanId);
    assert.ok(located);
    assert.equal(located?.page, 3);
    assert.equal(located?.pageSource, "explicit");
    assert.deepEqual(located?.bbox, [0.12, 0.3, 0.88, 0.44]);
  });

  it("layoutImpl 返回 null 或抛错时优雅回落 pdfImpl（绝不破坏既有解析）", async () => {
    const extracted = await extractLocal(Buffer.from("%PDF-1.4"), "application/pdf", "fallback.pdf", {
      layoutImpl: async () => {
        throw new Error("layout helper crashed");
      },
      pdfImpl: async () => ({
        text: "Fallback pdf-parse text layer content that exceeds the forty character threshold easily.",
        info: { Title: "Fallback Doc" },
      }),
    });
    assert.equal(isNeedsOcr(extracted), false);
    if (isNeedsOcr(extracted)) return;
    assert.equal(extracted.title, "Fallback Doc");
    assert.equal(extracted.layoutBlocks, undefined);
  });
});
