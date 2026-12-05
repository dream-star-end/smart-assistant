import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../../../lib/api";
import { createMemoryAuthSession } from "../../../lib/authSession";
import type { SkillDetail, SkillSummary } from "../../../lib/types";
import type { DraftApi, SkillDraft } from "./types";
import { runSkillImport } from "./usePublishData";

const auth = createMemoryAuthSession(() => {}, "tok");

afterEach(() => {
  vi.restoreAllMocks();
});

function createDraftApi(): { draft: DraftApi<SkillDraft>; patches: Array<Partial<SkillDraft>> } {
  const patches: Array<Partial<SkillDraft>> = [];
  const draft = {
    isDirty: () => false,
    set: (patch: Partial<SkillDraft>) => {
      patches.push(patch);
    },
  } as unknown as DraftApi<SkillDraft>;
  return { draft, patches };
}

describe("runSkillImport (P0-5 isBinary / truncated 保护)", () => {
  test("跳过 isBinary 与 truncated 附属文件，仅导入完整文本文件并给出清晰 warning 提示", async () => {
    const sk: SkillSummary = {
      name: "demo-skill",
      description: "测试技能",
      tags: ["办公"],
      writable: true,
      layer: "shared",
      agentIds: ["main"],
    };
    vi.spyOn(api, "getSkill").mockResolvedValue({
      ...sk,
      body: "# Demo\n\n正文",
      files: [
        "SKILL.md",
        "references/guide.md",
        "assets/logo.png",
        "references/huge.txt",
      ],
    } as SkillDetail);
    vi.spyOn(api, "getSkillFile").mockImplementation(async (_a, _name, path) => {
      if (path === "references/guide.md") {
        return { path, content: "# 指南\n完整内容", size: 20 };
      }
      if (path === "assets/logo.png") {
        return { path, content: "", size: 4096, isBinary: true };
      }
      if (path === "references/huge.txt") {
        return { path, content: "半截内容", size: 900_000, truncated: true };
      }
      throw new Error(`unexpected path: ${path}`);
    });
    vi.spyOn(api, "getSkillEvals").mockRejectedValue(new Error("no evals"));

    const { draft, patches } = createDraftApi();
    const setImporting = vi.fn();
    const setImportNote = vi.fn();
    const onClearError = vi.fn();

    await runSkillImport({
      auth,
      sk,
      skill: draft,
      confirmOverwrite: async () => true,
      setImporting,
      setImportNote,
      onClearError,
    });

    const filesPatch = patches.find((p) => p.body !== undefined);
    expect(filesPatch?.files).toEqual([
      { path: "references/guide.md", content: "# 指南\n完整内容" },
    ]);

    expect(setImportNote).toHaveBeenLastCalledWith({
      tone: "warning",
      text: expect.stringMatching(/已导入 SKILL\.md 与 1 个附属文件.*assets\/logo\.png.*references\/huge\.txt/),
    });
    expect(setImporting).toHaveBeenLastCalledWith(null);
  });
});
