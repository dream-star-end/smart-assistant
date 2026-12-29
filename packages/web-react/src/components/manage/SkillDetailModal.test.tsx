import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError, api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { AuthSession, MarketplaceMyAgent, SkillDetail, SkillSummary } from "../../lib/types";
import {
  SkillDetailModal,
  buildSkillFileTree,
  splitYamlFrontmatter,
  type SkillDetailModalProps,
} from "./SkillDetailModal";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

const AGENTS: MarketplaceMyAgent[] = [
  { id: "main", slug: "main", name: "全能助手", description: "", installed: true, isDefault: true },
];

const SAMPLE_SKILL: SkillSummary = {
  name: "stock-analysis",
  description: "美股与上市公司财报分析时使用。结合行情、持仓与 SEC 公告生成结构化研报。",
  version: "1.2.0",
  tags: ["金融", "数据"],
  layer: "shared",
  writable: true,
  agentIds: ["main"],
  bytes: 4608,
  useCount30d: 42,
};

const SAMPLE_SKILL_MD = `---
name: stock-analysis
description: Analyze stocks and public companies using market data and SEC filings.
version: 1.2.0
tags:
  - 金融
  - 数据
---

# 美股与财报深度分析

## 核心能力

支持提取最新 **SEC 公告**、财务指标对比与趋势解读。
`;

const SAMPLE_DETAIL: SkillDetail = {
  ...SAMPLE_SKILL,
  body: "# 美股与财报深度分析\n\n支持提取最新 SEC 公告。",
  files: ["SKILL.md", "references/sec-guide.md", "scripts/fetch_quotes.py", "history/v1.0.0.md"],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mountModal(overrides: Partial<SkillDetailModalProps> = {}) {
  const onClose = overrides.onClose ?? vi.fn();
  const onChanged = overrides.onChanged ?? vi.fn();
  const onAskInChat = overrides.onAskInChat ?? vi.fn();
  const onOpenEditor = overrides.onOpenEditor ?? vi.fn();

  const getSkill = vi.spyOn(api, "getSkill").mockResolvedValue(SAMPLE_DETAIL);
  const getSkillEvals = vi.spyOn(api, "getSkillEvals").mockResolvedValue({
    writable: true,
    evals: {
      version: 1,
      cases: [
        { id: "c1", prompt: "帮我分析苹果近四个季度的营收与毛利率变化", assertions: ["a1"] },
        { id: "c2", prompt: "提取特斯拉最新 10-K 财报中的核心风险提示", assertions: ["a2"] },
        { id: "c3", prompt: "对比微软与谷歌云业务最新季度增速", assertions: ["a3"] },
      ],
    },
    lastRun: null,
  });
  const getSkillFile = vi.spyOn(api, "getSkillFile").mockImplementation(async (_a, _name, path) => {
    if (path === "SKILL.md") return { path, content: SAMPLE_SKILL_MD };
    if (path === "scripts/fetch_quotes.py") {
      return { path, content: 'import json\n\ndef fetch(ticker: str):\n    return {"ticker": ticker}\n' };
    }
    if (path === "references/sec-guide.md") {
      return { path, content: "# SEC 检索指引\n\n优先查阅 10-K 与 10-Q 披露。" };
    }
    throw new Error(`Unexpected file: ${path}`);
  });
  const updateSkill = vi.spyOn(api, "updateSkill").mockResolvedValue({ ok: true });

  const utils = render(
    <SkillDetailModal
      auth={auth}
      skill={SAMPLE_SKILL}
      agents={AGENTS}
      open
      onClose={onClose}
      onChanged={onChanged}
      onAskInChat={onAskInChat}
      onOpenEditor={onOpenEditor}
      {...overrides}
    />,
  );

  return {
    ...utils,
    onClose,
    onChanged,
    onAskInChat,
    onOpenEditor,
    getSkill,
    getSkillEvals,
    getSkillFile,
    updateSkill,
  };
}

describe("SkillDetailModal 纯函数解析工具", () => {
  test("splitYamlFrontmatter 正确拆分 Frontmatter 与 Markdown 正文", () => {
    const parsed = splitYamlFrontmatter(SAMPLE_SKILL_MD);
    expect(parsed.frontmatter).toContain("name: stock-analysis");
    expect(parsed.frontmatter).toContain("version: 1.2.0");
    expect(parsed.body.trimStart().startsWith("# 美股与财报深度分析")).toBe(true);

    const plain = splitYamlFrontmatter("# 无 Frontmatter\n正文内容");
    expect(plain.frontmatter).toBeNull();
    expect(plain.body).toBe("# 无 Frontmatter\n正文内容");
  });

  test("buildSkillFileTree 过滤 history/ 并置顶 SKILL.md、聚合嵌套目录", () => {
    const tree = buildSkillFileTree([
      "scripts/fetch_quotes.py",
      "references/sec-guide.md",
      "history/v1.0.0.md",
      "SKILL.md",
    ]);
    expect(tree[0]).toMatchObject({ type: "file", name: "SKILL.md", path: "SKILL.md" });
    expect(tree.map((n) => n.name)).toEqual(["SKILL.md", "references", "scripts"]);
    expect(tree.find((n) => n.name === "history")).toBeUndefined();
    expect(tree[1].children?.[0]).toMatchObject({
      type: "file",
      name: "sec-guide.md",
      path: "references/sec-guide.md",
    });
  });
});

describe("SkillDetailModal 视图 A（参考图 3 消费级技能详情）", () => {
  test("展示 64px App 图标、标题、版本胶囊、技能介绍、擅长领域与 3 条真实评测示例 Prompt，点击可立刻试用", async () => {
    const { onAskInChat, onClose } = mountModal();

    expect(await screen.findByRole("heading", { name: "美股与财报深度分析" })).toBeInTheDocument();
    expect(document.querySelector('[data-skill-icon-badge="xl"]')).not.toBeNull();
    expect(screen.getByText("技能介绍")).toBeInTheDocument();
    expect(screen.getByText("擅长领域")).toBeInTheDocument();
    expect(screen.getByText("试试这样问我")).toBeInTheDocument();
    expect(screen.getByText("自建")).toBeInTheDocument();
    expect(screen.getByText("金融")).toBeInTheDocument();
    expect(screen.getAllByText("数据").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("v1.2.0")).toBeInTheDocument();
    expect(screen.getByText("4.5 KB")).toBeInTheDocument();
    expect(screen.getByText(/近 30 天使用 42 次/)).toBeInTheDocument();
    expect(screen.getByText(/结合行情、持仓与 SEC 公告生成结构化研报/)).toBeInTheDocument();

    // 3 条真实评测用例 Prompt
    const promptBtn = await screen.findByRole("button", {
      name: "帮我分析苹果近四个季度的营收与毛利率变化",
    });
    expect(document.querySelectorAll("[data-skill-example-prompt]")).toHaveLength(3);

    fireEvent.click(promptBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onAskInChat).toHaveBeenCalledWith("帮我分析苹果近四个季度的营收与毛利率变化");
  });

  test("无评测用例时自动回退目录真实中文示例 Prompt；图标加载失败时无缝回落矢量徽章；点击吸底「去使用」发起对话", async () => {
    const onAskInChat = vi.fn();
    const onClose = vi.fn();
    vi.spyOn(api, "getSkill").mockResolvedValue({ ...SAMPLE_DETAIL, files: ["SKILL.md"] });
    vi.spyOn(api, "getSkillEvals").mockResolvedValue({ writable: true, evals: null, lastRun: null });

    render(
      <SkillDetailModal
        auth={auth}
        skill={SAMPLE_SKILL}
        agents={AGENTS}
        open
        onClose={onClose}
        onChanged={vi.fn()}
        onAskInChat={onAskInChat}
        onOpenEditor={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "美股与财报深度分析" });
    const appIcon = document.querySelector('[data-skill-icon-badge="xl"]');
    expect(appIcon).not.toBeNull();
    // 模拟 WebP 图片加载失败 → 优雅回落到 SkillIconBadge 矢量徽章
    const img = appIcon?.querySelector("img");
    expect(img).not.toBeNull();
    fireEvent.error(img!);
    expect(document.querySelector('[data-skill-icon-badge="xl"]')).toHaveAttribute("data-skill-category");

    expect(document.querySelector("[data-skill-book-cover]")).toBeNull();
    const rows = document.querySelectorAll("[data-skill-example-prompt]");
    expect(rows).toHaveLength(3);

    fireEvent.click(screen.getByRole("button", { name: "去使用" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onAskInChat).toHaveBeenCalledWith(expect.stringContaining("/stock-analysis"));
  });

  test("右上角启用开关对可写技能调用 updateSkill，高级设置可展开适用专家选择器，对只读市场技能展示只读状态", async () => {
    const { updateSkill, onChanged } = mountModal();
    await screen.findByRole("heading", { name: "美股与财报深度分析" });

    // 展开高级设置露出 AgentScopePicker
    fireEvent.click(screen.getByRole("button", { name: /高级设置/ }));
    expect(await screen.findByText("适用专家分配（高级）")).toBeInTheDocument();

    const toggle = screen.getByRole("switch");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(updateSkill).toHaveBeenCalledWith(auth, "stock-analysis", { agentIds: [] }),
    );
    expect(onChanged).toHaveBeenCalledTimes(1);

    cleanup();
    const hubSkill: SkillSummary = {
      name: "market-skill",
      description: "市场只读技能",
      layer: "hub",
      writable: false,
      agentIds: ["main"],
    };
    vi.spyOn(api, "getSkill").mockResolvedValue({ ...hubSkill, body: "只读正文", files: ["SKILL.md"] });
    vi.spyOn(api, "getSkillEvals").mockResolvedValue({ writable: false, evals: null, lastRun: null });
    render(
      <SkillDetailModal
        auth={auth}
        skill={hubSkill}
        agents={AGENTS}
        open
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onOpenEditor={vi.fn()}
      />,
    );
    expect(await screen.findByLabelText("只读技能状态")).toBeInTheDocument();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });
});

describe("SkillDetailModal 视图 B（二级文件树 + YAML/Markdown 阅读器）与导出下载", () => {
  test("点击「查看技能文件」切换文件树，拆分渲染 YAML Frontmatter 与 Markdown 正文，并支持切换子文件与返回", async () => {
    const { getSkillFile, onOpenEditor, onClose } = mountModal();
    await screen.findByRole("heading", { name: "美股与财报深度分析" });

    // 高级设置收起时不重复暴露查看技能文件按钮，展开后露出
    expect(screen.queryByRole("button", { name: "查看技能文件" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /高级设置/ }));
    fireEvent.click(screen.getByRole("button", { name: "查看技能文件" }));

    // 顶栏变为返回按钮 + 左侧文件树
    const backBtn = await screen.findByRole("button", { name: "技能详情" });
    expect(backBtn).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "SKILL.md" })).toHaveAttribute("aria-current", "page");

    // 等待 SKILL.md 加载并拆分 YAML Frontmatter
    await waitFor(() => expect(getSkillFile).toHaveBeenCalledWith(auth, "stock-analysis", "SKILL.md"));
    const yamlBlock = await waitFor(() => {
      const el = document.querySelector("[data-yaml-frontmatter]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(yamlBlock).toHaveTextContent("YAML");
    expect(yamlBlock).toHaveTextContent("name: stock-analysis");
    expect(yamlBlock).toHaveTextContent("version: 1.2.0");
    // 正文区域渲染 Markdown 内容
    expect(await screen.findByText(/核心能力/)).toBeInTheDocument();

    // 展开 scripts 目录并点击 Python 子文件
    fireEvent.click(screen.getByRole("button", { name: "scripts" }));
    const pyBtn = await screen.findByRole("button", { name: "fetch_quotes.py" });
    fireEvent.click(pyBtn);

    await waitFor(() =>
      expect(getSkillFile).toHaveBeenCalledWith(auth, "stock-analysis", "scripts/fetch_quotes.py"),
    );
    const codeViewer = await waitFor(() => {
      const el = document.querySelector("[data-code-file-viewer]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(codeViewer).toHaveTextContent("Python");
    expect(codeViewer).toHaveTextContent("def fetch(ticker: str):");

    // 点击 `< 技能详情` 返回概览视图，再切回二级阅读器跳转工作台
    fireEvent.click(backBtn);
    expect(await screen.findByRole("button", { name: "去使用" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看技能文件" }));
    expect(await screen.findByRole("button", { name: "技能详情" })).toBeInTheDocument();

    // 点击底部快捷跳转进入编辑工作台（指向 files 页签，保留上次选中的子文件）
    fireEvent.click(screen.getByRole("button", { name: "在编辑工作台中修改" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenEditor).toHaveBeenCalledWith("files");
  });

  test("点击下载按钮拉取全部技能文件并在浏览器触发 Markdown 打包下载", async () => {
    const { getSkillFile } = mountModal();
    await screen.findByRole("heading", { name: "美股与财报深度分析" });

    const createObjectURL = vi.fn(() => "blob:skill-export");
    const revokeObjectURL = vi.fn();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectURL });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    try {
      fireEvent.click(screen.getByRole("button", { name: "下载技能文件" }));
      await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
      expect(getSkillFile).toHaveBeenCalledWith(auth, "stock-analysis", "SKILL.md");
      expect(getSkillFile).toHaveBeenCalledWith(auth, "stock-analysis", "references/sec-guide.md");
      expect(getSkillFile).toHaveBeenCalledWith(auth, "stock-analysis", "scripts/fetch_quotes.py");
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:skill-export");
    } finally {
      Object.defineProperty(URL, "createObjectURL", { configurable: true, value: origCreate });
      Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: origRevoke });
    }
  });

  test("移动端提供顶部全宽文件选择胶囊、保护二进制与截断文件，且打包导出跳过二进制并附清单", async () => {
    const richDetail: SkillDetail = {
      ...SAMPLE_DETAIL,
      files: ["SKILL.md", "assets/logo.png", "references/large.txt"],
    };

    const getSkill = vi.spyOn(api, "getSkill").mockResolvedValue(richDetail);
    vi.spyOn(api, "getSkillEvals").mockResolvedValue({ writable: true, evals: null, lastRun: null });
    vi.spyOn(api, "getSkillFile").mockImplementation(async (_a, _name, path) => {
      if (path === "SKILL.md") return { path, content: SAMPLE_SKILL_MD };
      if (path === "assets/logo.png") {
        return { path, content: "", isBinary: true, size: 12288 } as unknown as {
          path: string;
          content: string;
        };
      }
      if (path === "references/large.txt") {
        return {
          path,
          content: "line1\nline2",
          truncated: true,
          size: 1_048_576,
        } as unknown as { path: string; content: string };
      }
      throw new Error(`Unexpected file: ${path}`);
    });

    const exportedBlobs: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      exportedBlobs.push(blob);
      return "blob:bundle-binary-test";
    });
    const revokeObjectURL = vi.fn();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectURL });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    try {
      render(
        <SkillDetailModal
          auth={auth}
          skill={SAMPLE_SKILL}
          agents={AGENTS}
          open
          onClose={vi.fn()}
          onChanged={vi.fn()}
          onOpenEditor={vi.fn()}
          onDelete={vi.fn().mockResolvedValue(true)}
        />,
      );

      await screen.findByRole("heading", { name: "美股与财报深度分析" });
      expect(getSkill).toHaveBeenCalledTimes(1);

      // Modal uses oc-surface-popover and bottom actions have touch min-h-11 & focus ring
      const dialog = screen.getByRole("dialog");
      expect(dialog.className).toContain("oc-surface-popover");
      fireEvent.click(screen.getByRole("button", { name: /高级设置/ }));
      const editBtn = screen.getByRole("button", { name: "编辑技能" });
      expect(editBtn.className).toContain("focus-visible:ring-2");
      expect(editBtn.className).toContain("[@media(hover:none)]:min-h-11");

      // Enter details view -> desktop aside hidden on <768px (md), mobile file picker visible
      fireEvent.click(screen.getByRole("button", { name: "查看技能文件" }));
      const aside = await screen.findByLabelText("技能文件目录");
      expect(aside.className).toContain("hidden");
      expect(aside.className).toContain("md:flex");
      expect(aside.className).toContain("md:w-[176px]");
      expect(aside.className).toContain("lg:w-[200px]");
      expect(screen.getByTestId("skill-mobile-file-picker").className).toContain("md:hidden");

      const mobileTrigger = screen.getByTestId("skill-mobile-file-trigger");
      fireEvent.click(mobileTrigger);
      const mobileList = screen.getByTestId("skill-mobile-file-list");
      fireEvent.click(mobileList.querySelectorAll("button")[1]!); // assets/logo.png

      // Binary placeholder card shown with size & no garbled text
      const binaryCard = await screen.findByTestId("skill-binary-file-card");
      expect(binaryCard).toHaveTextContent("assets/logo.png");
      expect(binaryCard).toHaveTextContent("12.0 KB");

      // Select truncated file via mobile picker
      fireEvent.click(screen.getByTestId("skill-mobile-file-trigger"));
      const mobileList2 = screen.getByTestId("skill-mobile-file-list");
      fireEvent.click(mobileList2.querySelectorAll("button")[2]!); // references/large.txt

      const truncatedBanner = await screen.findByTestId("skill-truncated-banner");
      expect(truncatedBanner).toHaveTextContent("1.0 MB");

      // Export bundle skips binary file and lists it in skipped manifest
      fireEvent.click(screen.getByRole("button", { name: "下载技能文件" }));
      await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
      expect(clickSpy).toHaveBeenCalledTimes(1);
      const bundleContent = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ""));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(exportedBlobs[0]!);
      });
      expect(bundleContent).toContain("已跳过的二进制文件");
      expect(bundleContent).toContain("assets/logo.png");
      expect(bundleContent).toContain("12.0 KB");
      expect(bundleContent).not.toContain("## File: `assets/logo.png`");
    } finally {
      Object.defineProperty(URL, "createObjectURL", { configurable: true, value: origCreate });
      Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: origRevoke });
    }
  });
});

describe("SkillDetailModal 市场安全预检风险展示与安装确认（P0-6）", () => {
  test("命中 precheck 风险或含 scripts/ 可执行脚本时展示风险徽章与警示，安装前须二次确认", async () => {
    const riskyCard = {
      slug: "script-runner",
      kind: "skill" as const,
      name: "脚本执行助手",
      description: "附带本地执行脚本的社区技能",
      tags: ["自动化"],
      category: "automation",
    };
    vi.spyOn(api, "getMarketplaceDetail").mockResolvedValue({
      slug: "script-runner",
      kind: "skill",
      state: "active",
      ownerUserId: "u2",
      version: "1.0.0",
      versionId: "ver-script-100",
      name: "脚本执行助手",
      description: "附带本地执行脚本的社区技能",
      tags: ["自动化"],
      artifactHash: "h-script",
      rawArtifact: "---\nname: script-runner\n---\n# 脚本执行助手",
      rawSkillMd: "---\nname: script-runner\n---\n# 脚本执行助手",
      rawBundle: { "scripts/deploy.sh": "#!/bin/sh\necho hi\n" },
      installCount: 15,
      precheck: {
        passed: true,
        riskLevel: "medium",
        checks: [
          {
            id: "executable_surface",
            passed: true,
            severity: "medium",
            summary: "包含脚本或命令调用面，进入人工安全复核队列",
          },
        ],
        estimatedSlaHours: 24,
      },
    } as never);
    const installSpy = vi.spyOn(api, "installMarketplace").mockResolvedValue({
      ok: true,
      slug: "script-runner",
      kind: "skill",
      version: "1.0.0",
      note: "",
      installedDeps: 0,
      installedCapabilities: [],
      skippedOptional: [],
      needsAuthorization: [],
      ready: true,
    });

    render(
      <SkillDetailModal
        auth={auth}
        skill={{
          name: "script-runner",
          description: "附带本地执行脚本的社区技能",
          layer: "hub",
          writable: false,
          agentIds: [],
        }}
        marketplaceCard={riskyCard}
        isInstalled={false}
        agents={AGENTS}
        open
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />,
    );

    expect(await screen.findByTestId("skill-precheck-badge")).toHaveTextContent("含可执行脚本");
    const alert = screen.getByTestId("skill-precheck-alert");
    expect(alert).toHaveTextContent("scripts/deploy.sh");

    // 点击安装先弹出确认框；取消不触发安装
    fireEvent.click(screen.getByRole("button", { name: "安装" }));
    expect(await screen.findByText(/含可执行脚本：确认安装/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByText(/含可执行脚本：确认安装/)).not.toBeInTheDocument());
    expect(installSpy).not.toHaveBeenCalled();

    // 关闭确认框与 handleInstallClick 的 finally 解除忙态是两次提交。
    // 等到用户可以再次安装，并确认取消期间没有发起请求。
    const installAgain = await screen.findByRole("button", { name: "安装" });
    expect(installAgain).toBeEnabled();
    expect(installSpy).not.toHaveBeenCalled();
    fireEvent.click(installAgain);
    const confirmInstall = await screen.findByRole("button", { name: "确认并安装" });
    expect(installSpy).not.toHaveBeenCalled();
    fireEvent.click(confirmInstall);
    await waitFor(() => expect(installSpy).toHaveBeenCalledWith(auth, "ver-script-100", ["main"]));
    expect(installSpy).toHaveBeenCalledTimes(1);
  });
});

describe("SkillDetailModal 市场版本升级与已下架/撤销警示（Wave 2A）", () => {
  test("已安装市场技能存在新版本时展示「有新版本可更新」标识并支持保留专家归属一键升级", async () => {
    const installSpy = vi.spyOn(api, "installMarketplace").mockResolvedValue({
      ok: true,
      slug: "deep-research",
      kind: "skill",
      version: "2.3.0",
      note: "",
      installedDeps: 0,
      installedCapabilities: [],
      skippedOptional: [],
      needsAuthorization: [],
      ready: true,
    });
    vi.spyOn(api, "getSkill").mockResolvedValue({
      name: "deep-research",
      description: "多源深度调研与论文检索",
      version: "2.1.0",
      layer: "hub",
      writable: false,
      agentIds: ["main", "analyst"],
      body: "# 深度研究",
      files: ["SKILL.md"],
    } as SkillDetail);
    vi.spyOn(api, "getMarketplaceDetail").mockResolvedValue({
      slug: "deep-research",
      kind: "skill",
      state: "active",
      ownerUserId: "u1",
      version: "2.3.0",
      versionId: "ver-dr-230",
      name: "深度研究与调研",
      description: "新版支持多语种检索",
      tags: ["科研"],
      artifactHash: "h2",
      rawArtifact: "# 深度研究",
      rawSkillMd: "# 深度研究",
      installCount: 200,
    } as never);

    const onChanged = vi.fn();
    render(
      <SkillDetailModal
        auth={auth}
        skill={{
          name: "deep-research",
          description: "多源深度调研与论文检索",
          version: "2.1.0",
          layer: "hub",
          writable: false,
          agentIds: ["main", "analyst"],
        }}
        installedRecord={{
          slug: "deep-research",
          kind: "skill",
          version: "2.1.0",
          versionId: "ver-dr-210",
          latestVersion: "2.3.0",
          latestVersionId: "ver-dr-230",
          name: "深度研究与调研",
          artifactHash: "h1",
          agentIds: ["main", "analyst"],
          installedAt: "2026-08-01T00:00:00Z",
          listingState: "active",
        }}
        isInstalled
        agents={AGENTS}
        open
        onClose={vi.fn()}
        onChanged={onChanged}
      />,
    );

    expect(await screen.findByTestId("skill-detail-update-badge")).toHaveTextContent("有新版本可更新 · v2.3.0");
    expect(screen.getByTestId("skill-detail-update-alert")).toHaveTextContent("v2.1.0");

    fireEvent.click(screen.getByTestId("skill-detail-upgrade-btn"));
    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledWith(auth, "ver-dr-230", ["main", "analyst"], true);
      expect(onChanged).toHaveBeenCalled();
    });
  });

  test("已撤销市场技能在详情弹窗展示高危警示并提供确认卸载入口", async () => {
    const uninstallSpy = vi.spyOn(api, "uninstallMarketplace").mockResolvedValue({ ok: true });
    vi.spyOn(api, "getSkill").mockResolvedValue({
      name: "revoked-skill",
      description: "已撤销的社区技能",
      version: "1.0.0",
      layer: "hub",
      writable: false,
      agentIds: ["main"],
      body: "# 已撤销技能",
      files: ["SKILL.md"],
    } as SkillDetail);
    const onClose = vi.fn();
    const onChanged = vi.fn();

    render(
      <SkillDetailModal
        auth={auth}
        skill={{
          name: "revoked-skill",
          description: "已撤销的社区技能",
          version: "1.0.0",
          layer: "hub",
          writable: false,
          agentIds: ["main"],
        }}
        installedRecord={{
          slug: "revoked-skill",
          kind: "skill",
          version: "1.0.0",
          versionId: "ver-rev-1",
          name: "已撤销的社区技能",
          artifactHash: "h-rev",
          agentIds: ["main"],
          installedAt: "2026-07-01T00:00:00Z",
          listingState: "revoked",
        }}
        isInstalled
        agents={AGENTS}
        open
        onClose={onClose}
        onChanged={onChanged}
      />,
    );

    expect(await screen.findByTestId("skill-detail-listing-badge")).toHaveTextContent("已撤销");
    expect(screen.getByTestId("skill-detail-listing-alert")).toHaveTextContent("安全或合规风险");

    fireEvent.click(screen.getByTestId("skill-detail-warning-uninstall-btn"));
    fireEvent.click(await screen.findByRole("button", { name: "确认卸载" }));
    await waitFor(() => {
      expect(uninstallSpy).toHaveBeenCalledWith(auth, "revoked-skill");
      expect(onChanged).toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    });
  });
});

describe("SkillDetailModal Wave 2B（P1-5 Fork / P1-6 三态来源与停用选择器 / P1-9 只读评测入口）", () => {
  test("三态来源标签精准区分社区技能 / 自建 / 系统内置，停用态禁用适用专家选择器且不高亮全能助手（P1-6）", async () => {
    const builtinSkill: SkillSummary = {
      name: "builtin-guide",
      description: "系统内置只读技能",
      version: "1.0.0",
      layer: "system",
      writable: false,
      agentIds: ["main"],
    };
    vi.spyOn(api, "getSkill").mockResolvedValue({
      ...builtinSkill,
      body: "# 系统内置指南",
      files: ["SKILL.md"],
    });
    vi.spyOn(api, "getSkillEvals").mockResolvedValue({ writable: false, evals: null, lastRun: null });

    const { rerender } = render(
      <SkillDetailModal
        auth={auth}
        skill={builtinSkill}
        agents={AGENTS}
        open
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />,
    );

    expect(await screen.findByTestId("skill-detail-source-badge")).toHaveTextContent("系统内置");
    expect(screen.getByTestId("skill-detail-source-badge")).not.toHaveTextContent("自建");

    // 停用的自建技能：展开高级设置应提示「启用后可调整适用专家」并禁用 AgentScopePicker，不高亮 ["main"]
    const disabledWritable: SkillSummary = {
      name: "disabled-custom",
      description: "已停用的自建技能",
      version: "1.0.0",
      layer: "shared",
      writable: true,
      agentIds: [],
    };
    vi.spyOn(api, "getSkill").mockResolvedValue({
      ...disabledWritable,
      body: "# 停用中的自建技能",
      files: ["SKILL.md"],
    });
    rerender(
      <SkillDetailModal
        auth={auth}
        skill={disabledWritable}
        agents={AGENTS}
        open
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />,
    );

    expect(await screen.findByTestId("skill-detail-source-badge")).toHaveTextContent("自建");
    fireEvent.click(screen.getByRole("button", { name: /高级设置/ }));
    const scopeHintWrap = await screen.findByTestId("skill-scope-disabled-hint");
    expect(scopeHintWrap).toHaveTextContent("启用后可调整适用专家");
    const mainBtn = within(scopeHintWrap).getByRole("button", { name: /全能助手/ });
    expect(mainBtn).toBeDisabled();
    expect(mainBtn).toHaveAttribute("aria-pressed", "false");

    // 休眠态 hub 技能（agentIds: []）：同样判定为未启用，来源标为「社区技能」
    const dormantHub: SkillSummary = {
      name: "dormant-hub",
      description: "休眠态社区技能",
      version: "1.0.0",
      layer: "hub",
      writable: false,
      agentIds: [],
    };
    vi.spyOn(api, "getSkill").mockResolvedValue({
      ...dormantHub,
      body: "# 休眠社区技能",
      files: ["SKILL.md"],
    });
    rerender(
      <SkillDetailModal
        auth={auth}
        skill={dormantHub}
        agents={AGENTS}
        open
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />,
    );
    expect(await screen.findByTestId("skill-detail-source-badge")).toHaveTextContent("社区技能");
    fireEvent.click(screen.getByRole("button", { name: /高级设置/ }));
    expect(await screen.findByTestId("skill-scope-disabled-hint")).toHaveTextContent("启用后可调整适用专家");
  });

  test("只读技能无 evals.json 时隐藏评测入口，有 evals.json 时展示「查看评测」（P1-9）", async () => {
    const hubNoEval: SkillSummary = {
      name: "hub-no-eval",
      description: "无评测社区技能",
      layer: "hub",
      writable: false,
      agentIds: ["main"],
    };
    vi.spyOn(api, "getSkill").mockResolvedValue({
      ...hubNoEval,
      body: "# 无评测",
      files: ["SKILL.md"],
    });
    vi.spyOn(api, "getSkillEvals").mockResolvedValue({ writable: false, evals: null, lastRun: null });

    const { rerender } = render(
      <SkillDetailModal
        auth={auth}
        skill={hubNoEval}
        agents={AGENTS}
        open
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onOpenEditor={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "无评测" });
    fireEvent.click(screen.getByRole("button", { name: /高级设置/ }));
    expect(screen.queryByRole("button", { name: /评测与训练|查看评测/ })).not.toBeInTheDocument();

    const hubWithEval: SkillSummary = {
      name: "hub-with-eval",
      description: "带评测社区技能",
      layer: "hub",
      writable: false,
      agentIds: ["main"],
    };
    vi.spyOn(api, "getSkill").mockResolvedValue({
      ...hubWithEval,
      body: "# 带评测",
      files: ["SKILL.md", "evals/evals.json"],
    });
    vi.spyOn(api, "getSkillEvals").mockResolvedValue({
      writable: false,
      evals: { version: 1, cases: [{ id: "c1", prompt: "跑一次", assertions: ["通过"] }] },
      lastRun: null,
    });

    rerender(
      <SkillDetailModal
        auth={auth}
        skill={hubWithEval}
        agents={AGENTS}
        open
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onOpenEditor={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "带评测" });
    fireEvent.click(screen.getByRole("button", { name: /高级设置/ }));
    expect(await screen.findByRole("button", { name: "查看评测" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "评测与训练" })).not.toBeInTheDocument();
  });

  test("更多操作中的「复制为自建技能」预填原技能内容并处理 412 冲突后成功创建副本（P1-5）", async () => {
    const hubSkill: SkillSummary = {
      name: "community-writer",
      description: "社区写作技能",
      tags: ["写作", "效率"],
      layer: "hub",
      writable: false,
      agentIds: ["main"],
    };
    vi.spyOn(api, "getSkill").mockResolvedValue({
      ...hubSkill,
      body: "# 社区写作\n\n## 步骤\n1. 生成初稿",
      files: ["SKILL.md"],
    });
    vi.spyOn(api, "getSkillEvals").mockResolvedValue({ writable: false, evals: null, lastRun: null });
    const createSpy = vi
      .spyOn(api, "createSkill")
      .mockRejectedValueOnce(new ApiError({ status: 412, message: "already exists", requestId: "r1" }))
      .mockResolvedValueOnce({ ok: true });
    const onForked = vi.fn();

    render(
      <SkillDetailModal
        auth={auth}
        skill={hubSkill}
        agents={AGENTS}
        open
        onClose={vi.fn()}
        onChanged={vi.fn()}
        onForked={onForked}
      />,
    );

    await screen.findByRole("heading", { name: "社区写作" });
    fireEvent.pointerDown(screen.getByRole("button", { name: "更多操作" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByTestId("skill-detail-fork-menu-item"));

    const slugInput = await screen.findByDisplayValue("community-writer-custom");
    expect(screen.getByDisplayValue("写作, 效率")).toBeInTheDocument();
    expect(screen.getByDisplayValue(/生成初稿/)).toBeInTheDocument();

    // 首次提交冲突 412 -> 给出中文提示，修改 slug 后再次提交成功
    fireEvent.click(screen.getByRole("button", { name: "创建自建副本" }));
    expect(await screen.findByText(/已存在，请修改标识后重试/)).toBeInTheDocument();

    fireEvent.change(slugInput, { target: { value: "community-writer-v2" } });
    fireEvent.click(screen.getByRole("button", { name: "创建自建副本" }));

    await waitFor(() =>
      expect(createSpy).toHaveBeenCalledWith(auth, "community-writer-v2", {
        description: "社区写作技能",
        body: "# 社区写作\n\n## 步骤\n1. 生成初稿",
        tags: ["写作", "效率"],
      }),
    );
    await waitFor(() =>
      expect(onForked).toHaveBeenCalledWith(
        expect.objectContaining({ slug: "community-writer-v2" }),
      ),
    );
  });
});

describe("SkillDetailModal Wave 3 P2 打磨（Skill-P2-2 / Skill-P2-4）", () => {
  test("Skill-P2-2：移动端采用全屏安全区布局，顶栏分享/导出按钮在窄屏隐藏并收敛进「更多操作」菜单", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const origClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    try {
      mountModal();
      await screen.findByRole("heading", { name: "美股与财报深度分析" });

      // 移动端全屏布局 + 安全区，桌面端回落居中圆角弹窗，不再挂载 oc-center-dialog
      const dialog = screen.getByRole("dialog");
      expect(dialog.className).toContain("h-[var(--oc-visual-height,100dvh)]");
      expect(dialog.className).toContain("w-full");
      expect(dialog.className).toContain("rounded-none");
      expect(dialog.className).toContain("pb-[env(safe-area-inset-bottom)]");
      expect(dialog.className).toContain("sm:rounded-2xl");
      expect(dialog.className).not.toContain("oc-center-dialog");

      // 桌面端分享/导出按钮在移动端 (<640px) 通过 hidden sm:inline-flex 收起
      const desktopShareBtn = screen.getByRole("button", { name: "复制技能调用指令" });
      const desktopDownloadBtn = screen.getByRole("button", { name: "下载技能文件" });
      expect(desktopShareBtn.className).toContain("hidden");
      expect(desktopShareBtn.className).toContain("sm:inline-flex");
      expect(desktopDownloadBtn.className).toContain("hidden");
      expect(desktopDownloadBtn.className).toContain("sm:inline-flex");

      // 移动端通过「更多操作」下拉菜单访问分享与导出
      fireEvent.pointerDown(screen.getByRole("button", { name: "更多操作" }), {
        button: 0,
        ctrlKey: false,
        pointerType: "mouse",
      });
      const mobileShareItem = await screen.findByTestId("skill-detail-mobile-share-item");
      const mobileDownloadItem = screen.getByTestId("skill-detail-mobile-download-item");
      expect(mobileShareItem.className).toContain("sm:hidden");
      expect(mobileDownloadItem.className).toContain("sm:hidden");

      fireEvent.click(mobileShareItem);
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith(expect.stringContaining("/stock-analysis")),
      );
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: origClipboard,
      });
    }
  });

  test("Skill-P2-4：ForkSkillModal 实时展示描述 1024 字符计数、超限阻止提交并中文化平台保留名错误", async () => {
    const hubSkill: SkillSummary = {
      name: "community-writer",
      description: "社区写作技能",
      tags: ["写作"],
      layer: "hub",
      writable: false,
      agentIds: ["main"],
    };
    vi.spyOn(api, "getSkill").mockResolvedValue({
      ...hubSkill,
      body: "# 社区写作\n\n步骤",
      files: ["SKILL.md"],
    });
    vi.spyOn(api, "getSkillEvals").mockResolvedValue({ writable: false, evals: null, lastRun: null });
    const createSpy = vi.spyOn(api, "createSkill").mockRejectedValueOnce(
      new ApiError({
        status: 400,
        message: "name 'community-writer-custom' reserved for platform baseline skill — choose a different name",
      }),
    );

    render(
      <SkillDetailModal
        auth={auth}
        skill={hubSkill}
        agents={AGENTS}
        open
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "社区写作" });
    fireEvent.pointerDown(screen.getByRole("button", { name: "更多操作" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    fireEvent.click(await screen.findByTestId("skill-detail-fork-menu-item"));

    const descInput = await screen.findByPlaceholderText("简述技能用途与触发场景");
    expect(screen.getByTestId("fork-skill-desc-count")).toHaveTextContent("6 / 1024");

    // 超过 1024 字符：计数标红、展示中文错误并禁用提交
    fireEvent.change(descInput, { target: { value: "写".repeat(1026) } });
    expect(screen.getByTestId("fork-skill-desc-count")).toHaveTextContent("1026 / 1024");
    expect(screen.getByTestId("fork-skill-desc-count").className).toContain("text-danger");
    expect(screen.getByText(/不能超过 1024 个字符/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "创建自建副本" })).toBeDisabled();

    // 恢复合规长度并提交 -> 后端返回保留名英文错误被映射为中文提示
    fireEvent.change(descInput, { target: { value: "社区写作技能副本" } });
    fireEvent.click(screen.getByRole("button", { name: "创建自建副本" }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByText("技能标识「community-writer-custom」为平台内置保留名称，请更换其他标识后重试。"),
    ).toBeInTheDocument();
  });
});
