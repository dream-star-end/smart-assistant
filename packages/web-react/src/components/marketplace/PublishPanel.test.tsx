import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { AuthSession, MarketplaceMyPublish } from "../../lib/types";
import { expectAriaControlsResolvable } from "../../test/ariaControls";
import { ToastProvider, TooltipProvider } from "../ui";

const listSkills = vi.fn();
const listMarketplaceMyPublishes = vi.fn();
const publishMarketplace = vi.fn();
const getPublicModels = vi.fn();
const listMarketplaceInstalled = vi.fn();
const getDeclarativeManagement = vi.fn();
const publishMarketplaceAgent = vi.fn();
const publishMarketplaceConnector = vi.fn();
const getSkill = vi.fn();
const getSkillFile = vi.fn();
const getSkillEvals = vi.fn();
const withdrawMarketplacePublish = vi.fn();
const unlistMarketplaceListing = vi.fn();
const getMarketplaceDetail = vi.fn();
const getMyPublishDraft = vi.fn();

vi.mock("../../lib/api", () => ({
  ApiError: class ApiError extends Error {
    status = 422;
    body: unknown = {};
  },
  api: {
    listSkills: (...a: unknown[]) => listSkills(...a),
    listMarketplaceMyPublishes: (...a: unknown[]) => listMarketplaceMyPublishes(...a),
    publishMarketplace: (...a: unknown[]) => publishMarketplace(...a),
    getPublicModels: (...a: unknown[]) => getPublicModels(...a),
    listMarketplaceInstalled: (...a: unknown[]) => listMarketplaceInstalled(...a),
    getDeclarativeManagement: (...a: unknown[]) => getDeclarativeManagement(...a),
    publishMarketplaceAgent: (...a: unknown[]) => publishMarketplaceAgent(...a),
    publishMarketplaceConnector: (...a: unknown[]) => publishMarketplaceConnector(...a),
    getSkill: (...a: unknown[]) => getSkill(...a),
    getSkillFile: (...a: unknown[]) => getSkillFile(...a),
    getSkillEvals: (...a: unknown[]) => getSkillEvals(...a),
    withdrawMarketplacePublish: (...a: unknown[]) => withdrawMarketplacePublish(...a),
    unlistMarketplaceListing: (...a: unknown[]) => unlistMarketplaceListing(...a),
    getMarketplaceDetail: (...a: unknown[]) => getMarketplaceDetail(...a),
  },
  apiErrorMessage: (_e: unknown, fallback: string) => fallback,
}));

vi.mock("../../lib/expertLocalApi", () => ({
  expertLocalApi: {
    getMyPublishDraft: (...a: unknown[]) => getMyPublishDraft(...a),
  },
}));

vi.mock("../Markdown", () => ({
  Markdown: ({ children }: { children: string }) => <div data-testid="md-preview">{children}</div>,
}));

import { PublishPanel } from "./PublishPanel";

beforeEach(() => {
  getDeclarativeManagement.mockResolvedValue({ connectors: [], connections: [] });
  getMyPublishDraft.mockRejectedValue(new Error("no draft mock"));
  getMarketplaceDetail.mockRejectedValue(new Error("no detail mock"));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

function renderPanel(node: ReactElement) {
  return render(
    <ToastProvider>
      <TooltipProvider>{node}</TooltipProvider>
    </ToastProvider>,
  );
}

function rejectedRow(over: Partial<MarketplaceMyPublish> = {}): MarketplaceMyPublish {
  return {
    versionId: "ver-1",
    slug: "academic-translate",
    kind: "skill",
    version: "1.0.0",
    name: "学术翻译",
    status: "rejected",
    reviewNote: "正文太短",
    createdAt: "2026-07-20T02:00:00.000Z",
    isCurrent: false,
    listingState: "active",
    ...over,
  };
}

function goToStep(title: "基本信息" | "能力内容" | "展示与提交") {
  fireEvent.click(screen.getByRole("button", { name: new RegExp(title) }));
}

function fillSkillBasicAndBody() {
  fireEvent.change(screen.getByPlaceholderText("例：学术翻译"), { target: { value: "translate" } });
  fireEvent.change(screen.getByPlaceholderText(/把中文学术论文翻译成地道英文/), {
    target: { value: "把论文翻译成英文" },
  });
  goToStep("能力内容");
  fireEvent.change(screen.getByPlaceholderText(/描述这个技能何时触发/), {
    target: { value: "技能正文内容" },
  });
}

test("草稿落盘:填写后写入 localStorage,重新挂载原样恢复并给「已恢复」提示,丢弃后清空(K-01)", async () => {
  listSkills.mockResolvedValue([]);
  listMarketplaceMyPublishes.mockResolvedValue([]);
  const onDirtyChange = vi.fn();

  const { unmount } = renderPanel(<PublishPanel auth={auth} onDirtyChange={onDirtyChange} />);
  await screen.findByPlaceholderText("例：学术翻译");
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  fireEvent.change(screen.getByPlaceholderText("例：学术翻译"), { target: { value: "学术翻译" } });
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  await waitFor(() =>
    expect(localStorage.getItem("oc_v5_market_publish_draft:skill") ?? "").toContain("学术翻译"),
  );
  unmount();

  renderPanel(<PublishPanel auth={auth} onDirtyChange={onDirtyChange} />);
  expect(await screen.findByDisplayValue("学术翻译")).toBeInTheDocument();
  expect(screen.getByText("已恢复上次未提交的草稿")).toBeInTheDocument();
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);

  fireEvent.click(screen.getByRole("button", { name: "丢弃草稿" }));
  expect(screen.queryByText("已恢复上次未提交的草稿")).not.toBeInTheDocument();
  expect((screen.getByPlaceholderText("例：学术翻译") as HTMLInputElement).value).toBe("");
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  await waitFor(() => expect(localStorage.getItem("oc_v5_market_publish_draft:skill")).toBeNull());
});

test("存储里的旧草稿缺字段 / 不是对象时不会读崩,按空表单起步", async () => {
  listSkills.mockResolvedValue([]);
  listMarketplaceMyPublishes.mockResolvedValue([]);
  getPublicModels.mockResolvedValue({ models: [], lockedModels: [] });
  listMarketplaceInstalled.mockResolvedValue([]);
  localStorage.setItem("oc_v5_market_publish_draft:skill", JSON.stringify({ name: "只有名字" }));
  localStorage.setItem("oc_v5_market_publish_draft:agent", "[]");

  renderPanel(<PublishPanel auth={auth} />);
  expect(await screen.findByDisplayValue("只有名字")).toBeInTheDocument();
  // 展开高级标识设置后版本号仍补默认值 1.0.0
  fireEvent.click(screen.getByRole("button", { name: /高级标识设置/ }));
  expect(screen.getByPlaceholderText("1.0.0")).toHaveValue("1.0.0");

  fireEvent.click(screen.getByRole("tab", { name: "发布专家" }));
  expect(screen.queryByText("已恢复上次未提交的草稿")).not.toBeInTheDocument();
});

test("缺分类时禁止提交:自动跳回第 1 步并给分类控件打 aria-invalid", async () => {
  listSkills.mockResolvedValue([]);
  listMarketplaceMyPublishes.mockResolvedValue([]);

  renderPanel(<PublishPanel auth={auth} />);
  await screen.findByPlaceholderText("例：学术翻译");
  fillSkillBasicAndBody();
  goToStep("展示与提交");
  fireEvent.click(screen.getByRole("button", { name: /提交发布/ }));

  expect(await screen.findByText("请为它选择一个分类")).toBeInTheDocument();
  const group = screen.getByRole("radiogroup", { name: "能力分类" });
  expect(group).toHaveAttribute("aria-invalid", "true");
  expect(publishMarketplace).not.toHaveBeenCalled();
});

test("选了分类但没填适用场景 → 报错且不提交", async () => {
  listSkills.mockResolvedValue([]);
  listMarketplaceMyPublishes.mockResolvedValue([]);

  renderPanel(<PublishPanel auth={auth} />);
  await screen.findByPlaceholderText("例：学术翻译");
  fireEvent.click(screen.getByRole("radio", { name: /编程开发/ }));
  fillSkillBasicAndBody();
  goToStep("展示与提交");
  fireEvent.click(screen.getByRole("button", { name: /提交发布/ }));

  expect(await screen.findByText("请至少填写 1 条适用场景")).toBeInTheDocument();
  expect(publishMarketplace).not.toHaveBeenCalled();
});

test("三步完整填写 + 实时卡片预览 → 提交成功并进入 DoneScreen", async () => {
  listSkills.mockResolvedValue([]);
  listMarketplaceMyPublishes.mockResolvedValue([]);
  publishMarketplace.mockResolvedValue({
    ok: true,
    versionId: "v1",
    status: "pending",
    riskFlags: [],
    note: "",
  });

  renderPanel(<PublishPanel auth={auth} />);
  await screen.findByPlaceholderText("例：学术翻译");

  // 第 1 步填写并核对右侧实时预览
  fireEvent.change(screen.getByPlaceholderText("例：学术翻译"), { target: { value: "translate" } });
  fireEvent.change(screen.getByPlaceholderText(/把中文学术论文翻译成地道英文/), {
    target: { value: "把论文翻译成英文" },
  });
  fireEvent.click(screen.getByRole("radio", { name: /编程开发/ }));
  const previewAside = screen.getByLabelText("市场卡片实时预览与完成度");
  expect(previewAside).toHaveTextContent("translate");
  expect(previewAside).toHaveTextContent("把论文翻译成英文");

  // 点击右侧缺项「技能正文」直达第 2 步
  fireEvent.click(screen.getByRole("button", { name: /技能正文.*第 2 步/ }));
  fireEvent.change(await screen.findByPlaceholderText(/描述这个技能何时触发/), {
    target: { value: "技能正文内容" },
  });

  // 下一步到第 3 步填适用场景 + 切换 Markdown 预览
  fireEvent.click(screen.getByRole("button", { name: /下一步/ }));
  fireEvent.change(screen.getByPlaceholderText(/把中文论文摘要翻译成地道英文并保留术语/), {
    target: { value: "把一段代码重构得更可读" },
  });
  fireEvent.change(screen.getByPlaceholderText(/向用户介绍它的亮点/), {
    target: { value: "## 亮点说明" },
  });
  fireEvent.click(screen.getByRole("radio", { name: "预览" }));
  expect(screen.getByTestId("md-preview")).toHaveTextContent("## 亮点说明");

  fireEvent.click(screen.getByRole("button", { name: /提交发布/ }));

  await waitFor(() => expect(publishMarketplace).toHaveBeenCalled());
  const body = publishMarketplace.mock.calls[0][1] as {
    category?: string;
    useCases?: string[];
    humanMd?: string;
  };
  expect(body.category).toBe("coding-dev");
  expect(body.useCases).toEqual(["把一段代码重构得更可读"]);
  expect(body.humanMd).toBe("## 亮点说明");
  expect(await screen.findByText("已提交，等待平台审核")).toBeInTheDocument();
});

test("切换发布类型不丢草稿:写好的 SKILL.md 正文切走再切回仍在", async () => {
  listSkills.mockResolvedValue([]);
  listMarketplaceMyPublishes.mockResolvedValue([]);
  getPublicModels.mockResolvedValue({
    models: [{ id: "glm-5.2", displayName: "GLM" }],
    lockedModels: [],
  });
  listMarketplaceInstalled.mockResolvedValue([]);

  renderPanel(<PublishPanel auth={auth} />);
  await screen.findByPlaceholderText("例：学术翻译");
  goToStep("能力内容");
  fireEvent.change(screen.getByPlaceholderText(/描述这个技能何时触发/), {
    target: { value: "# 我的技能正文" },
  });

  fireEvent.click(screen.getByRole("tab", { name: "发布专家" }));
  goToStep("基本信息");
  await screen.findByPlaceholderText("例：法律顾问");

  fireEvent.click(screen.getByRole("tab", { name: "发布技能" }));
  goToStep("能力内容");
  expect(await screen.findByPlaceholderText(/描述这个技能何时触发/)).toHaveValue("# 我的技能正文");
});

test("API 插件展示 AI 创建入口，同时保持 connector kind 的旧调用兼容", async () => {
  listSkills.mockResolvedValue([]);
  listMarketplaceMyPublishes.mockResolvedValue([]);
  const onCreateInChat = vi.fn();
  renderPanel(<PublishPanel auth={auth} onCreateInChat={onCreateInChat} />);
  await screen.findByPlaceholderText("例：学术翻译");

  fireEvent.click(screen.getByRole("tab", { name: "发布插件" }));
  const create = screen.getByRole("button", { name: /在对话中创建插件/ });
  expect(create).toBeInTheDocument();
  fireEvent.click(create);
  expect(onCreateInChat).toHaveBeenCalledWith("connector");
  expect(screen.getByText("插件 · AI 自动审核")).toBeInTheDocument();
  expect(screen.getByText(/当前支持无需运行自定义代码的声明式插件/)).toBeInTheDocument();
});

test("智能体第 2 步:K-27 工具权限勾选卡与组合能力三态切换", async () => {
  listSkills.mockResolvedValue([]);
  listMarketplaceMyPublishes.mockResolvedValue([]);
  getPublicModels.mockResolvedValue({
    models: [{ id: "glm-5.2", displayName: "GLM" }],
    lockedModels: [],
  });
  listMarketplaceInstalled.mockResolvedValue([
    { slug: "writer-skill", name: "写作 Skill", kind: "skill", listingState: "active" },
    { slug: "paper-plugin", name: "论文 Plugin", kind: "connector", listingState: "active" },
  ]);
  getDeclarativeManagement.mockResolvedValue({
    connectors: [
      {
        slug: "notion",
        label: "Notion",
        description: "官方知识库插件",
        installation: "default",
        official: true,
        available: true,
      },
    ],
    connections: [],
  });

  renderPanel(<PublishPanel auth={auth} />);
  await screen.findByPlaceholderText("例：学术翻译");
  fireEvent.click(screen.getByRole("tab", { name: "发布专家" }));
  goToStep("能力内容");

  const browser = await screen.findByRole("checkbox", { name: /浏览器/ });
  expect(browser).toHaveAttribute("data-ui", "checkbox");
  expect(browser.className).not.toContain("accent-accent");
  const card = browser.closest("label") as HTMLElement;
  expect(card).toHaveClass("rounded-lg", "border", "text-muted");
  fireEvent.click(browser);
  expect(browser).toBeChecked();
  expect(card).toHaveClass("bg-accent-soft", "text-fg");

  const locked = screen.getAllByRole("checkbox").filter((b) => (b as HTMLInputElement).disabled);
  expect(locked.length).toBeGreaterThan(0);
  for (const box of locked) {
    expect(box).toBeChecked();
    expect(box).toHaveAttribute("data-ui", "checkbox");
    expect((box.closest("label") as HTMLElement).className).toContain("opacity-100");
    expect(box.closest("label")).toHaveTextContent("必选");
  }

  const plugin = await screen.findByRole("button", { name: /插件 · 论文 Plugin/ });
  fireEvent.click(plugin);
  expect(plugin).toHaveTextContent("必需 · 插件");
  fireEvent.click(plugin);
  expect(plugin).toHaveTextContent("可选 · 插件");
  fireEvent.click(plugin);
  expect(plugin).not.toHaveTextContent("可选 ·");
  expect(screen.getByRole("button", { name: /技能 · 写作 Skill/ })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /插件 · Notion/ })).toBeInTheDocument();
});

test("双视图切换:「我的发布」按状态筛选、高亮退回原因、无悬空 aria-controls", async () => {
  listSkills.mockResolvedValue([]);
  renderPanel(
    <PublishPanel
      auth={auth}
      publishes={[
        rejectedRow({ versionId: "v1", name: "未通过技能", reviewNote: "缺少示例" }),
        rejectedRow({ versionId: "v2", name: "已上架技能", status: "approved", isCurrent: true }),
      ]}
    />,
  );
  await screen.findByPlaceholderText("例：学术翻译");
  expectAriaControlsResolvable();

  fireEvent.click(screen.getByRole("tab", { name: /我的发布/ }));
  expect(await screen.findByText("未通过技能")).toBeInTheDocument();
  expect(screen.getByText("已上架技能")).toBeInTheDocument();
  expect(screen.getByText("缺少示例")).toBeInTheDocument();
  expectAriaControlsResolvable();

  fireEvent.click(screen.getByRole("radio", { name: /未通过/ }));
  expect(screen.getByText("未通过技能")).toBeInTheDocument();
  expect(screen.queryByText("已上架技能")).not.toBeInTheDocument();
});

const OVERWRITE_CONFIRM = "当前表单里已填写的内容会被替换，不可撤销。";

test("覆盖保护:技能只改过版本号与标签,「修改并重新提交」必须二次确认", async () => {
  listSkills.mockResolvedValue([]);
  renderPanel(<PublishPanel auth={auth} publishes={[rejectedRow({})]} />);
  await screen.findByPlaceholderText("例：学术翻译");

  fireEvent.click(screen.getByRole("button", { name: /高级标识设置/ }));
  fireEvent.change(screen.getByPlaceholderText("1.0.0"), { target: { value: "2.3.0" } });
  fireEvent.change(screen.getByPlaceholderText("翻译, 学术"), { target: { value: "翻译, 学术" } });

  fireEvent.click(screen.getByRole("tab", { name: /我的发布/ }));
  fireEvent.click(await screen.findByRole("button", { name: /修改并重新提交/ }));

  expect(await screen.findByText(OVERWRITE_CONFIRM)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  fireEvent.click(screen.getByRole("tab", { name: "发布新能力" }));
  fireEvent.click(screen.getByRole("button", { name: /高级标识设置/ }));
  expect(screen.getByPlaceholderText("1.0.0")).toHaveValue("2.3.0");
  expect(screen.getByPlaceholderText("翻译, 学术")).toHaveValue("翻译, 学术");
});

test("覆盖保护:智能体默认模型不算脏,空白表单直接回填且版本号 +1", async () => {
  listSkills.mockResolvedValue([]);
  getPublicModels.mockResolvedValue({
    models: [{ id: "glm-5.2", displayName: "GLM" }],
    lockedModels: [],
  });
  listMarketplaceInstalled.mockResolvedValue([]);

  renderPanel(
    <PublishPanel auth={auth} publishes={[rejectedRow({ kind: "agent", name: "法律顾问" })]} />,
  );
  await screen.findByPlaceholderText("例：学术翻译");
  fireEvent.click(screen.getByRole("tab", { name: "发布专家" }));
  goToStep("能力内容");
  await screen.findByRole("option", { name: "GLM" });

  fireEvent.click(screen.getByRole("tab", { name: /我的发布/ }));
  fireEvent.click(await screen.findByRole("button", { name: /修改并重新提交/ }));

  await waitFor(() =>
    expect(screen.getByPlaceholderText("例：法律顾问")).toHaveValue("法律顾问"),
  );
  // 自动展开高级标识设置并 patch +1
  expect(screen.getByPlaceholderText("1.0.0")).toHaveValue("1.0.1");
  expect(screen.queryByText(OVERWRITE_CONFIRM)).toBeNull();
});

test("从我的技能导入:只填过一句话简介也必须二次确认;大列表搜索导入完整回填", async () => {
  listSkills.mockResolvedValue(
    Array.from({ length: 317 }, (_, i) => ({
      name: `skill-${i}`,
      description: `用途说明 ${i}`,
      writable: true,
    })),
  );
  getSkill.mockResolvedValue({ body: "# 完整正文", files: ["SKILL.md", "references/guide.md"] });
  getSkillFile.mockResolvedValue({ content: "参考文件内容" });
  getSkillEvals.mockResolvedValue({});

  renderPanel(<PublishPanel auth={auth} />);
  fireEvent.click(await screen.findByRole("button", { name: "选择已有技能" }));
  fireEvent.change(screen.getByRole("searchbox", { name: "搜索我的技能" }), {
    target: { value: "skill-316" },
  });

  // 先写一句描述触发覆盖保护
  fireEvent.change(screen.getByPlaceholderText(/把中文学术论文翻译成地道英文/), {
    target: { value: "我自己写的描述" },
  });
  fireEvent.click(screen.getByRole("button", { name: "导入 skill-316" }));
  expect(await screen.findByText("用「skill-316」覆盖当前内容？")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "覆盖导入" }));

  await waitFor(() => expect(screen.getByPlaceholderText("例：学术翻译")).toHaveValue("skill-316"));
  expect(screen.getByPlaceholderText(/把中文学术论文翻译成地道英文/)).toHaveValue("用途说明 316");
  expect(await screen.findByText("已导入 SKILL.md 与 1 个附属文件。")).toBeInTheDocument();

  goToStep("能力内容");
  expect(await screen.findByPlaceholderText(/描述这个技能何时触发/)).toHaveValue("# 完整正文");
  expect(screen.getByDisplayValue("references/guide.md")).toBeInTheDocument();
  expect(screen.getByDisplayValue("参考文件内容")).toBeInTheDocument();
});

test("支持 initialKind 预选并在变化时同步切换发布表单类型（专家 P0-4）", async () => {
  listSkills.mockResolvedValue([]);
  listMarketplaceMyPublishes.mockResolvedValue([]);
  getPublicModels.mockResolvedValue({ models: [], lockedModels: [] });
  listMarketplaceInstalled.mockResolvedValue([]);

  const { rerender } = renderPanel(<PublishPanel auth={auth} initialKind="agent" />);
  expect(await screen.findByPlaceholderText("例：法律顾问")).toBeInTheDocument();
  expect(screen.queryByPlaceholderText("例：学术翻译")).toBeNull();

  rerender(
    <ToastProvider>
      <TooltipProvider>
        <PublishPanel auth={auth} initialKind="connector" />
      </TooltipProvider>
    </ToastProvider>,
  );
  await waitFor(() => {
    expect(screen.queryByPlaceholderText("例：法律顾问")).toBeNull();
    expect(screen.queryByPlaceholderText("例：学术翻译")).toBeNull();
  });
});

test("专家发布推荐模型首位提供「任意模型（auto）」并作为默认选项（专家 P1-5）", async () => {
  listSkills.mockResolvedValue([]);
  listMarketplaceMyPublishes.mockResolvedValue([]);
  getPublicModels.mockResolvedValue({
    models: [{ id: "glm-5.2", displayName: "GLM 5.2" }],
    lockedModels: [],
  });
  listMarketplaceInstalled.mockResolvedValue([]);
  publishMarketplaceAgent.mockResolvedValue({ ok: true, versionId: "v-auto", status: "pending" });

  renderPanel(<PublishPanel auth={auth} initialKind="agent" />);
  await screen.findByPlaceholderText("例：法律顾问");

  fireEvent.change(screen.getByPlaceholderText("例：法律顾问"), { target: { value: "polish-writer" } });
  fireEvent.change(screen.getByPlaceholderText(/面向合同审阅与合规问答/), {
    target: { value: "润色中文公文与商业文章" },
  });
  fireEvent.click(screen.getByRole("radio", { name: /编程开发/ }));

  goToStep("能力内容");
  await screen.findByRole("option", { name: "GLM 5.2" });
  const select = document.getElementById("publish-agent-model") as HTMLSelectElement;
  const options = Array.from(select.options);
  expect(options[0].value).toBe("auto");
  expect(options[0].textContent).toBe("任意模型（跟随用户当前会话选择）");
  expect(select.value).toBe("auto");

  fireEvent.change(screen.getByPlaceholderText(/你是……/), {
    target: { value: "你是专业中文润色专家，保持清晰克制。" },
  });
  goToStep("展示与提交");
  fireEvent.change(screen.getByPlaceholderText(/把中文论文摘要翻译成地道英文并保留术语/), {
    target: { value: "把产品文案润色得自然流畅" },
  });
  fireEvent.click(screen.getByRole("button", { name: /提交发布/ }));

  await waitFor(() => expect(publishMarketplaceAgent).toHaveBeenCalled());
  expect(publishMarketplaceAgent.mock.calls[0][1]).toMatchObject({
    model: "auto",
  });
});

test("「我的发布」跨刷新重填调用作者版本草稿端点完整回填人设与配置（专家 P1-6）", async () => {
  listSkills.mockResolvedValue([]);
  getPublicModels.mockResolvedValue({
    models: [{ id: "glm-5.2", displayName: "GLM 5.2" }],
    lockedModels: [],
  });
  listMarketplaceInstalled.mockResolvedValue([
    { slug: "contract-check", name: "合同校验", kind: "skill", listingState: "active" },
  ]);
  getMyPublishDraft.mockResolvedValue({
    versionId: "ver-rejected-9",
    slug: "legal-advisor",
    kind: "agent",
    version: "1.0.0",
    name: "合同法务专家",
    description: "专注审阅合同条款与合规风险排查。",
    tags: ["法务", "合同"],
    status: "rejected",
    reviewNote: "请补充风险提示",
    createdAt: "2026-07-20T02:00:00.000Z",
    isCurrent: false,
    listingState: "pending",
    rawArtifact: "{}",
    rawSkillMd: null,
    manifest: {
      model: "glm-5.2",
      avatarEmoji: "⚖️",
      toolsets: ["core", "web_context"],
      capabilities: [{ kind: "skill", slug: "contract-check", optional: false }],
      persona: "你是资深企业法务专家，逐条核验合同风险与违约责任。",
    },
    rawBundle: null,
    benchmark: null,
    category: "office-docs",
    useCases: ["审阅商务合同并标出高风险条款"],
    outcomeExamples: ["给一份 NDA → 输出逐条修改建议"],
    humanMd: "## 亮点说明\n适合中小团队日常法务自检。",
  });

  renderPanel(
    <PublishPanel
      auth={auth}
      publishes={[
        rejectedRow({
          versionId: "ver-rejected-9",
          slug: "legal-advisor",
          kind: "agent",
          name: "合同法务专家",
          version: "1.0.0",
          reviewNote: "请补充风险提示",
        }),
      ]}
    />,
  );
  await screen.findByPlaceholderText("例：学术翻译");

  fireEvent.click(screen.getByRole("tab", { name: /我的发布/ }));
  fireEvent.click(await screen.findByRole("button", { name: /修改并重新提交/ }));

  await waitFor(() => {
    expect(getMyPublishDraft).toHaveBeenCalledWith(auth, "ver-rejected-9");
    expect(screen.getByPlaceholderText("例：法律顾问")).toHaveValue("合同法务专家");
  });
  expect(screen.getByPlaceholderText(/面向合同审阅与合规问答/)).toHaveValue(
    "专注审阅合同条款与合规风险排查。",
  );
  expect(screen.getByPlaceholderText("1.0.0")).toHaveValue("1.0.1");
  expect(screen.getByText(/已载入你上次提交的全部内容/)).toBeInTheDocument();

  goToStep("能力内容");
  await screen.findByRole("option", { name: "GLM 5.2" });
  expect((document.getElementById("publish-agent-model") as HTMLSelectElement).value).toBe("glm-5.2");
  expect(screen.getByRole("checkbox", { name: /网页提取/ })).toBeChecked();
  expect(screen.getByPlaceholderText(/你是……/)).toHaveValue(
    "你是资深企业法务专家，逐条核验合同风险与违约责任。",
  );
  expect(screen.getByRole("button", { name: /必需 · 技能 · 合同校验/ })).toBeInTheDocument();

  goToStep("展示与提交");
  expect(screen.getByDisplayValue("审阅商务合同并标出高风险条款")).toBeInTheDocument();
});
