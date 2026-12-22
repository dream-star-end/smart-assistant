import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError, api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { setDeveloperModeEnabled } from "../../lib/developerMode";
import type { AuthSession, MarketplaceMyAgent, SkillDetail } from "../../lib/types";
import { TooltipProvider } from "../ui";
import { SkillEditor } from "./SkillEditor";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setDeveloperModeEnabled(false);
});

const DETAIL: SkillDetail = {
  name: "写作助手",
  description: "写作",
  version: "3",
  writable: true,
  layer: "shared",
  agentIds: ["main"],
  body: "原始正文",
  files: ["SKILL.md", "references/a.md", "references/b.md"],
};

function mount(detail: SkillDetail = DETAIL, agents: MarketplaceMyAgent[] = []) {
  const onClose = vi.fn();
  const onChanged = vi.fn();
  const getSkill = vi.spyOn(api, "getSkill").mockResolvedValue(detail);
  vi.spyOn(api, "listMyAgents").mockResolvedValue(agents);
  vi.spyOn(api, "getSkillHistory").mockResolvedValue({ history: [], writable: true });
  const getFile = vi
    .spyOn(api, "getSkillFile")
    .mockImplementation(async (_a, _n, path) => ({ path, content: `${path} 服务端内容` }));
  render(
    <SkillEditor
      auth={auth}
      skillName={detail.name}
      open
      onClose={onClose}
      onChanged={onChanged}
    />,
  );
  return { onClose, onChanged, getFile, getSkill };
}

function unlockAdvancedWorkbench() {
  const btn = screen.queryByTestId("skill-editor-unlock-advanced");
  if (btn) fireEvent.click(btn);
}

/** 展开高级配置并切到「文件」页签，选中一个辅助文件。 */
async function pickAux(label: RegExp) {
  unlockAdvancedWorkbench();
  fireEvent.click(screen.getByRole("tab", { name: /文件/ }));
  fireEvent.click(await screen.findByRole("button", { name: label }));
}

describe("技能工作台 per-path 草稿模型(P0:改动不再静默丢失)", () => {
  test("切换文件只切视图:正文与辅助文件的草稿都保留,保存计数累加", async () => {
    const { getFile } = mount();

    // 正文改一半 → 保存按钮立刻可用且带计数。
    fireEvent.change(await screen.findByDisplayValue("原始正文"), {
      target: { value: "改过的正文" },
    });
    expect(screen.getByRole("button", { name: "保存（1）" })).toBeEnabled();

    // 切到辅助文件 a.md 改一半 → 计数变 2(正文的 dirty 没被清掉)。
    await pickAux(/^a\.md/);
    fireEvent.change(await screen.findByDisplayValue("references/a.md 服务端内容"), {
      target: { value: "改过的 a" },
    });
    expect(screen.getByRole("button", { name: "保存（2）" })).toBeEnabled();

    // 切去 b.md 再切回 a.md:草稿仍在,且**不重新拉取**(重拉正是原先覆盖用户输入的根因)。
    fireEvent.click(screen.getByRole("button", { name: /^b\.md/ }));
    await screen.findByDisplayValue("references/b.md 服务端内容");
    fireEvent.click(screen.getByRole("button", { name: /^a\.md/ }));
    expect(await screen.findByDisplayValue("改过的 a")).toBeInTheDocument();
    expect(getFile).toHaveBeenCalledTimes(2);

    // 切回正文:改动仍在,保存按钮仍然可用(原先这里是「内容改过、按钮是灰的」)。
    fireEvent.click(screen.getByRole("tab", { name: "正文" }));
    expect(await screen.findByDisplayValue("改过的正文")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存（2）" })).toBeEnabled();
  });

  test("有草稿的文件在左树带「未保存」圆点", async () => {
    mount();
    await pickAux(/^a\.md/);
    fireEvent.change(await screen.findByDisplayValue("references/a.md 服务端内容"), {
      target: { value: "x" },
    });
    // 圆点是带可访问名的标记,读屏用户也能知道哪份没存。
    expect(await screen.findByRole("button", { name: "a.md 有未保存的修改" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "b.md" })).toBeInTheDocument();
  });

  test("保存一次提交全部脏路径,成功后计数归零", async () => {
    const update = vi.spyOn(api, "updateSkill").mockResolvedValue({ ok: true });
    const putFile = vi.spyOn(api, "putSkillFile").mockResolvedValue({ ok: true });
    const { onChanged } = mount();

    fireEvent.change(await screen.findByDisplayValue("原始正文"), { target: { value: "新正文" } });
    await pickAux(/^a\.md/);
    fireEvent.change(await screen.findByDisplayValue("references/a.md 服务端内容"), {
      target: { value: "新 a" },
    });

    fireEvent.click(screen.getByRole("button", { name: "保存（2）" }));

    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        auth,
        "写作助手",
        expect.objectContaining({ body: "新正文", description: "写作" }),
      ),
    );
    expect(putFile).toHaveBeenCalledWith(auth, "写作助手", "references/a.md", "新 a");
    expect(await screen.findByRole("button", { name: "已保存" })).toBeDisabled();
    expect(onChanged).toHaveBeenCalled();
  });

  test("保存失败:错误贴在 footer 上方,失败路径仍保持脏", async () => {
    vi.spyOn(api, "updateSkill").mockRejectedValue(new Error("boom"));
    mount();
    fireEvent.change(await screen.findByDisplayValue("原始正文"), { target: { value: "新正文" } });
    fireEvent.click(screen.getByRole("button", { name: "保存（1）" }));

    expect(await screen.findByText(/仍未保存/)).toBeInTheDocument();
    // 仍然脏 → 保存按钮继续可用,用户可原地重试。
    expect(screen.getByRole("button", { name: "保存（1）" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "重试保存" })).toBeInTheDocument();
  });
});

/** 手动控制 resolve 时机的 promise —— 用来把"请求在途"这一段真正撑开。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * 等这一轮保存彻底走完(footer 保存按钮退出忙态),不预设"走完之后按钮该是什么文案"。
 * 名字必须锚定开头:左树里"a.md 有未保存的修改"也含「保存」二字。
 */
async function settleSave() {
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /^(保存|已保存)/ })).not.toHaveAttribute("aria-busy"),
  );
}

describe("技能工作台保存竞态(请求在途继续编辑)", () => {
  test("正文:旧请求成功既不清 dirty、也不让 refresh 用旧服务端内容覆盖新输入", async () => {
    const d = deferred<{ ok: boolean }>();
    const update = vi.spyOn(api, "updateSkill").mockReturnValue(d.promise);
    const { getSkill } = mount();

    fireEvent.change(await screen.findByDisplayValue("原始正文"), { target: { value: "第一版" } });
    fireEvent.click(screen.getByRole("button", { name: "保存（1）" }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    // 提交的是点保存那一刻的快照。
    expect(update).toHaveBeenCalledWith(
      auth,
      "写作助手",
      expect.objectContaining({ body: "第一版" }),
    );

    // 请求还在途中,用户继续敲(编辑器刻意不冻结)。
    fireEvent.change(screen.getByDisplayValue("第一版"), { target: { value: "第二版" } });
    const getSkillCalls = getSkill.mock.calls.length;
    d.resolve({ ok: true });
    await settleSave();

    // 「第二版」从未提交过 → 必须仍然是脏的,而不是被标成"已保存"。
    expect(screen.getByRole("button", { name: "保存（1）" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "已保存" })).not.toBeInTheDocument();
    // 保存后的 refresh(服务端仍是「原始正文」)绝不能把在途输入冲掉。
    await waitFor(() => expect(getSkill.mock.calls.length).toBeGreaterThan(getSkillCalls));
    expect(screen.getByDisplayValue("第二版")).toBeInTheDocument();
  });

  test("辅助文件:旧请求成功不把请求期间敲进去的新内容标成已保存", async () => {
    const d = deferred<{ ok: boolean }>();
    const putFile = vi.spyOn(api, "putSkillFile").mockReturnValue(d.promise);
    mount();

    await pickAux(/^a\.md/);
    fireEvent.change(await screen.findByDisplayValue("references/a.md 服务端内容"), {
      target: { value: "第一版 a" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存（1）" }));
    await waitFor(() =>
      expect(putFile).toHaveBeenCalledWith(auth, "写作助手", "references/a.md", "第一版 a"),
    );

    fireEvent.change(screen.getByDisplayValue("第一版 a"), { target: { value: "第二版 a" } });
    d.resolve({ ok: true });
    await settleSave();

    expect(screen.getByRole("button", { name: "保存（1）" })).toBeEnabled();
    // 左树圆点(读屏可访问名)也必须继续标脏。
    expect(screen.getByRole("button", { name: "a.md 有未保存的修改" })).toBeInTheDocument();
    expect(screen.getByDisplayValue("第二版 a")).toBeInTheDocument();
  });

  test("适用智能体:旧请求成功不清掉请求期间改出来的新归属", async () => {
    const d = deferred<{ ok: boolean }>();
    const update = vi.spyOn(api, "updateSkill").mockReturnValue(d.promise);
    mount(DETAIL, [
      { id: "main", slug: "main", name: "全能助手", description: "", installed: true, isDefault: true },
      { id: "writer", slug: "writer", name: "写手", description: "", installed: true },
    ]);

    fireEvent.click(await screen.findByRole("button", { name: /写手/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存（1）" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        auth,
        "写作助手",
        expect.objectContaining({ agentIds: ["main", "writer"] }),
      ),
    );

    // 请求在途时又改回去 → 与已提交的快照不一致。
    fireEvent.click(screen.getByRole("button", { name: /写手/ }));
    d.resolve({ ok: true });
    await settleSave();

    expect(screen.getByRole("button", { name: "保存（1）" })).toBeEnabled();
    expect(screen.getByRole("button", { name: /写手/ })).toHaveAttribute("aria-pressed", "false");
  });

  test("并发 refresh 乱序返回:只认最后一次发起的那份服务端快照", async () => {
    vi.spyOn(api, "updateSkill").mockResolvedValue({ ok: true });
    mount();
    await screen.findByDisplayValue("原始正文");

    // 初次加载已完成 → 接管后续 refresh 的 getSkill,手动控制返回顺序。
    const pending: Array<(d: SkillDetail) => void> = [];
    vi.spyOn(api, "getSkill").mockImplementation(
      () => new Promise<SkillDetail>((res) => pending.push(res)),
    );

    fireEvent.change(screen.getByDisplayValue("原始正文"), { target: { value: "A" } });
    fireEvent.click(screen.getByRole("button", { name: "保存（1）" }));
    await waitFor(() => expect(pending).toHaveLength(1)); // 保存后的 refresh #1

    fireEvent.change(await screen.findByDisplayValue("A"), { target: { value: "B" } });
    fireEvent.click(screen.getByRole("button", { name: "保存（1）" }));
    await waitFor(() => expect(pending).toHaveLength(2)); // 保存后的 refresh #2

    // 后发的先回,先发的后回(慢链路上很常见)。
    pending[1]({ ...DETAIL, version: "5", body: "服务端 v5" });
    await screen.findByDisplayValue("服务端 v5");
    pending[0]({ ...DETAIL, version: "4", body: "服务端 v4" });

    await settleSave();
    expect(screen.getByDisplayValue("服务端 v5")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("服务端 v4")).not.toBeInTheDocument();
    // 版本号在工作台头部的 slug 行里(OCV5-362:不再塞进「正文」字段标签)。
    expect(screen.getByText("v5")).toBeInTheDocument();
  });

  test("保存期间没再动过的路径照常清干净(不因为加了快照校验就永远脏)", async () => {
    const d = deferred<{ ok: boolean }>();
    const update = vi.spyOn(api, "updateSkill").mockReturnValue(d.promise);
    mount();

    fireEvent.change(await screen.findByDisplayValue("原始正文"), { target: { value: "只改一次" } });
    fireEvent.click(screen.getByRole("button", { name: "保存（1）" }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    d.resolve({ ok: true });

    expect(await screen.findByRole("button", { name: "已保存" })).toBeDisabled();
  });
});

describe("技能工作台关闭拦截", () => {
  test("有未保存改动时关闭先确认:取消不关,确认才关", async () => {
    const { onClose } = mount();
    fireEvent.change(await screen.findByDisplayValue("原始正文"), { target: { value: "改了" } });

    // 标题栏 X 与 footer「关闭」同名,取 DOM 中先出现的 X —— 走的是 Radix 的关闭路径。
    fireEvent.click(screen.getAllByRole("button", { name: "关闭" })[0]);
    expect(await screen.findByText("放弃未保存的修改？")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByText("放弃未保存的修改？")).not.toBeInTheDocument());
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByRole("button", { name: "关闭" })[0]);
    fireEvent.click(await screen.findByRole("button", { name: "放弃" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  test("没有未保存改动时直接关闭,不弹确认", async () => {
    const { onClose } = mount();
    await screen.findByDisplayValue("原始正文");
    fireEvent.click(screen.getAllByRole("button", { name: "关闭" })[0]);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("放弃未保存的修改？")).not.toBeInTheDocument();
  });
});

describe("技能工作台只读态与触屏可达性", () => {
  test("只读技能:给出「为什么不能改 + 下一步」的说明,不给保存按钮与训练页签;默认折叠高级文件树并预览正文", async () => {
    mount({ ...DETAIL, name: "市场技能", writable: false, layer: "hub" });
    expect(await screen.findByText(/内容由作者维护，不可编辑/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^保存/ })).not.toBeInTheDocument();
    expect(screen.queryByText("SKILL.md")).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /文件/ })).not.toBeInTheDocument();
    expect(screen.getByTestId("skill-editor-view-source-btn")).toHaveTextContent("查看源码");

    // 点击「高级配置 / 查看源码」后展开多文件工作台页签；只读技能仍可评测，无训练优化页签。
    unlockAdvancedWorkbench();
    expect(screen.queryByRole("tab", { name: "训练优化" })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "评测" })).toBeInTheDocument();
  });

  test("只读技能的正文 / 辅助文件以可聚焦的只读文本呈现,不再是 50% 透明的 disabled 控件", async () => {
    mount({ ...DETAIL, name: "市场技能", writable: false, layer: "hub" });
    // 正文:没有任何 textbox(disabled 控件不可聚焦、不可选中复制),换成带可访问名的滚动区。
    const body = await screen.findByRole("region", { name: /^正文/ });
    expect(body).toHaveAttribute("tabindex", "0");
    expect(body).toHaveTextContent("原始正文");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByText("写作")).toBeInTheDocument();

    // 辅助文件同款。
    await pickAux(/^a\.md/);
    const file = await screen.findByRole("region", { name: "references/a.md" });
    expect(file).toHaveTextContent("references/a.md 服务端内容");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  test("标题:正文没有 H1 时用列表同款展示名,开启开发者模式后直接露出文件树与历史页签计数", async () => {
    setDeveloperModeEnabled(true);
    vi.spyOn(api, "getSkillHistory").mockResolvedValue({
      history: [{ version: "2", timestamp: new Date().toISOString() }],
      writable: true,
    });
    vi.spyOn(api, "getSkill").mockResolvedValue(DETAIL);
    vi.spyOn(api, "listMyAgents").mockResolvedValue([]);
    // 历史页签常驻 DOM（hidden）,有历史条目时其 TimeAgo 需要 TooltipProvider 祖先（与 main.tsx 一致）。
    render(
      <TooltipProvider>
        <SkillEditor auth={auth} skillName="写作助手" displayTitle="帮你把草稿改成成稿" open onClose={() => {}} onChanged={() => {}} />
      </TooltipProvider>,
    );
    expect(await screen.findByRole("heading", { name: "帮你把草稿改成成稿" })).toBeInTheDocument();
    expect(screen.queryByText(/技能工作台 ·/)).not.toBeInTheDocument();
    expect(await screen.findByRole("tab", { name: "历史（1）" })).toBeInTheDocument();
  });

  test("标题优先用正文的一级标题(人话名字),slug 与版本号在下面一行;触发描述不进头部", async () => {
    vi.spyOn(api, "getSkillHistory").mockResolvedValue({ history: [], writable: true });
    vi.spyOn(api, "getSkill").mockResolvedValue({
      ...DETAIL,
      version: "1.0.16",
      body: "# 顾问模式：参考核验与设计检查\n\n## 何时使用\n",
    });
    vi.spyOn(api, "listMyAgents").mockResolvedValue([]);
    render(
      <TooltipProvider>
        <SkillEditor
          auth={auth}
          skillName="advisor-mode-reference-design"
          displayTitle="设计或核验 Claude Code 风格的顾问模式时使用。先核验官方机制，再检查与团队、审计的边界"
          open
          onClose={() => {}}
          onChanged={() => {}}
        />
      </TooltipProvider>,
    );
    const heading = await screen.findByRole("heading", { name: "顾问模式：参考核验与设计检查" });
    expect(heading.querySelector(".line-clamp-1")).not.toBeNull();
    expect(screen.getByText("advisor-mode-reference-design")).toBeInTheDocument();
    expect(screen.getByText("v1.0.16")).toBeInTheDocument();
    expect(screen.queryByText(/正文 \/ 文件 \/ 评测/)).not.toBeInTheDocument();
    // 「技能标识 …」不再作为正文区里的一行(曾在窄屏压到正文标签上)。
    expect(screen.queryByText(/^技能标识/)).not.toBeInTheDocument();
  });

  test("辅助文件删除按钮常驻 DOM(不再靠 hover 才出现 → 触屏可达)", async () => {
    mount();
    unlockAdvancedWorkbench();
    fireEvent.click(screen.getByRole("tab", { name: /文件/ }));
    const del = await screen.findByRole("button", { name: "删除 a.md" });
    expect(del).toBeInTheDocument();
    expect(del.className).not.toContain("hidden");
  });
});

describe("技能工作台 删除入口(OCV5-360:删除从列表行挪进工作台底部)", () => {
  function mountWithDelete(detail: SkillDetail, onDelete: () => Promise<boolean>) {
    const onClose = vi.fn();
    vi.spyOn(api, "getSkill").mockResolvedValue(detail);
    vi.spyOn(api, "listMyAgents").mockResolvedValue([]);
    vi.spyOn(api, "getSkillHistory").mockResolvedValue({ history: [], writable: detail.writable === true });
    render(
      <SkillEditor
        auth={auth}
        skillName={detail.name}
        displayTitle="帮你写作"
        open
        onClose={onClose}
        onChanged={vi.fn()}
        onDelete={onDelete}
      />,
    );
    return { onClose };
  }

  test("可写技能:正文页签底部有「删除技能」,删除成功后工作台关闭;slug 在这里出现", async () => {
    const onDelete = vi.fn().mockResolvedValue(true);
    const { onClose } = mountWithDelete(DETAIL, onDelete);
    const del = await screen.findByRole("button", { name: "删除技能" });
    expect(del.closest("[data-danger-zone]")).not.toBeNull();
    expect(screen.getByText("写作助手", { selector: "span" })).toBeInTheDocument();
    fireEvent.click(del);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  test("正文页签两栏:正文编辑器 + 信息栏(多行描述 / 来源 / 删除),删除不再压在正文框上(OCV5-362)", async () => {
    mountWithDelete(DETAIL, vi.fn().mockResolvedValue(true));
    const body = await screen.findByRole("textbox", { name: "正文" });
    const aside = screen.getByRole("complementary", { name: "技能信息" });
    // 描述是多行文本框(改前单行 Input,长触发句被截成一行)。
    const desc = screen.getByLabelText("描述");
    expect(desc.tagName).toBe("TEXTAREA");
    expect(aside).toContainElement(desc);
    expect(aside).toContainElement(screen.getByRole("button", { name: "删除技能" }));
    expect(aside).not.toContainElement(body);
    expect(aside.querySelector("[data-skill-facts]")).toHaveTextContent("自建");
    // 切走后正文面板只剩 hidden —— 不能同时带 md:grid(桌面上会盖过 hidden,叠在别的页签上面)。
    unlockAdvancedWorkbench();
    fireEvent.click(screen.getByRole("tab", { name: "评测" }));
    const bodyPanel = document.getElementById(body.closest("[role=tabpanel]")?.id ?? "");
    expect(bodyPanel).toHaveClass("hidden");
    expect(bodyPanel?.className).not.toMatch(/md:grid/);
  });

  test("历史页签:版本是一个分组列表,且不会在定高面板里被压缩裁掉(Codex r1)", async () => {
    vi.spyOn(api, "getSkill").mockResolvedValue(DETAIL);
    vi.spyOn(api, "listMyAgents").mockResolvedValue([]);
    vi.spyOn(api, "getSkillHistory").mockResolvedValue({
      history: Array.from({ length: 20 }, (_, i) => ({ version: `1.0.${i}`, timestamp: new Date().toISOString() })),
      writable: true,
    });
    render(
      <TooltipProvider>
        <SkillEditor auth={auth} skillName="写作助手" open onClose={() => {}} onChanged={() => {}} />
      </TooltipProvider>,
    );
    unlockAdvancedWorkbench();
    fireEvent.click(await screen.findByRole("tab", { name: "历史（20）" }));
    const list = document.querySelector("[data-skill-history]") as HTMLElement;
    expect(list.querySelectorAll("li")).toHaveLength(20);
    expect(list).toHaveClass("shrink-0");
    expect(screen.getAllByRole("button", { name: "恢复此版本" })).toHaveLength(20);
  });

  test("没有辅助文件:文件页签是一个空态 + 就地新建,不再左右两个空栏(OCV5-362)", async () => {
    mountWithDelete({ ...DETAIL, files: ["SKILL.md"] }, vi.fn());
    await screen.findByDisplayValue("原始正文");
    unlockAdvancedWorkbench();
    fireEvent.click(await screen.findByRole("tab", { name: "文件" }));
    expect(await screen.findByText("还没有辅助文件")).toBeInTheDocument();
    expect(screen.getAllByText("还没有辅助文件")).toHaveLength(1);
    expect(document.querySelector("[data-new-file-form]")).toContainElement(screen.getByLabelText("新建文件"));
    expect(screen.queryByRole("button", { name: /展开文件列表|收起文件列表/ })).not.toBeInTheDocument();
  });

  test("保存与删除互斥(Codex r1):保存在途时删除不可点;删除在途时保存不可点", async () => {
    // 保存晚于删除落地会让后端重建技能目录 —— 技能「复活」。
    let releaseSave: (v?: unknown) => void = () => {};
    vi.spyOn(api, "updateSkill").mockImplementation(
      () => new Promise((ok) => { releaseSave = ok; }) as never,
    );
    let releaseDelete: (v: boolean) => void = () => {};
    const onDelete = vi.fn(() => new Promise<boolean>((ok) => { releaseDelete = ok; }));
    mountWithDelete(DETAIL, onDelete);
    const editor = await screen.findByDisplayValue("原始正文");
    fireEvent.change(editor, { target: { value: "改过" } });
    fireEvent.click(screen.getByRole("button", { name: "保存（1）" }));
    const del = screen.getByRole("button", { name: "删除技能" });
    await waitFor(() => expect(del).toBeDisabled());
    fireEvent.click(del);
    expect(onDelete).not.toHaveBeenCalled();
    releaseSave({});
    await waitFor(() => expect(del).toBeEnabled());

    fireEvent.change(editor, { target: { value: "再改" } });
    fireEvent.click(del);
    await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: /保存/ })).toBeDisabled();
    releaseDelete(false);
    await waitFor(() => expect(screen.getByRole("button", { name: /保存/ })).toBeEnabled());
  });

  test("删除被取消 / 失败(onDelete 返回 false):工作台保持打开", async () => {
    const onDelete = vi.fn().mockResolvedValue(false);
    const { onClose } = mountWithDelete(DETAIL, onDelete);
    fireEvent.click(await screen.findByRole("button", { name: "删除技能" }));
    await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();
  });

  test("只读技能:即使传了 onDelete 也不渲染删除入口", async () => {
    mountWithDelete({ ...DETAIL, writable: false, layer: "hub" }, vi.fn().mockResolvedValue(true));
    await screen.findByText(/内容由作者维护/);
    expect(screen.queryByRole("button", { name: "删除技能" })).not.toBeInTheDocument();
  });
});

describe("SkillEditor 二进制与截断文件只读保护（P0-5）", () => {
  test("isBinary 与 truncated 文件禁止进入可写 Textarea，展示安全只读占位且绝不触发误保存", async () => {
    const detailWithUnsafeFiles: SkillDetail = {
      ...DETAIL,
      files: ["SKILL.md", "assets/logo.png", "references/huge.txt", "references/normal.md"],
    };
    const putFile = vi.spyOn(api, "putSkillFile").mockResolvedValue({ ok: true });
    vi.spyOn(api, "getSkill").mockResolvedValue(detailWithUnsafeFiles);
    vi.spyOn(api, "listMyAgents").mockResolvedValue([]);
    vi.spyOn(api, "getSkillHistory").mockResolvedValue({ history: [], writable: true });
    vi.spyOn(api, "getSkillFile").mockImplementation(async (_a, _n, path) => {
      if (path === "assets/logo.png") {
        return { path, content: "", size: 12288, isBinary: true };
      }
      if (path === "references/huge.txt") {
        return { path, content: "前段预览文本", size: 1048576, truncated: true };
      }
      return { path, content: "正常文本", size: 12 };
    });

    render(
      <SkillEditor
        auth={auth}
        skillName={detailWithUnsafeFiles.name}
        open
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />,
    );

    await screen.findByDisplayValue("原始正文");

    // 1) 二进制文件：显示只读占位卡片，不渲染可写 textarea，保存按钮保持禁用
    await pickAux(/^logo\.png/);
    const binaryCard = await screen.findByTestId("skill-editor-binary-file-card");
    expect(binaryCard).toHaveTextContent("assets/logo.png");
    expect(binaryCard).toHaveTextContent("12.0 KB");
    expect(document.getElementById("skill-editor-aux-editor")).toBeNull();
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();

    // 2) 截断文件：显示只读警告与预览，不渲染可写 textarea
    fireEvent.click(screen.getByRole("button", { name: /^huge\.txt/ }));
    const truncatedCard = await screen.findByTestId("skill-editor-truncated-file-card");
    expect(truncatedCard).toHaveTextContent("1.0 MB");
    expect(truncatedCard).toHaveTextContent("前段预览文本");
    expect(document.getElementById("skill-editor-aux-editor")).toBeNull();
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();

    // 3) 正常文本文件仍可正常编辑和保存，且 putSkillFile 绝不会写 binary/truncated 文件
    fireEvent.click(screen.getByRole("button", { name: /^normal\.md/ }));
    const editor = await screen.findByDisplayValue("正常文本");
    fireEvent.change(editor, { target: { value: "更新后的正常文本" } });
    fireEvent.click(screen.getByRole("button", { name: "保存（1）" }));
    await waitFor(() =>
      expect(putFile).toHaveBeenCalledWith(auth, detailWithUnsafeFiles.name, "references/normal.md", "更新后的正常文本"),
    );
    expect(putFile).toHaveBeenCalledTimes(1);
  });
});

describe("SkillEditor Wave 2B（P1-5 Fork / P1-6 来源三态 / P1-7 标签编辑与预览 / P1-8 市场技能适用专家）", () => {
  test("支持在右侧栏增删 tags 标签并在保存时透传，支持正文「编辑 / 预览」切换（P1-7）", async () => {
    const update = vi.spyOn(api, "updateSkill").mockResolvedValue({ ok: true });
    mount({
      ...DETAIL,
      tags: ["办公", "周报"],
      body: "# 周报助手\n\n支持 **结构化** 输出。",
    });

    const tagsInput = await screen.findByLabelText("标签");
    expect(tagsInput).toHaveValue("办公, 周报");
    expect(screen.getByTestId("skill-editor-tags-list")).toHaveTextContent("#办公");
    expect(screen.getByTestId("skill-editor-tags-list")).toHaveTextContent("#周报");

    // 移除「办公」并补充「效率」
    fireEvent.click(screen.getByRole("button", { name: "移除标签 办公" }));
    expect(tagsInput).toHaveValue("周报");
    fireEvent.change(tagsInput, { target: { value: "周报, 效率" } });

    fireEvent.click(screen.getByRole("button", { name: "保存（1）" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        auth,
        "写作助手",
        expect.objectContaining({ tags: ["周报", "效率"] }),
      ),
    );

    // 正文编辑 / 预览切换复用 SkillMarkdownPreview
    fireEvent.click(screen.getByRole("button", { name: "预览" }));
    const preview = await screen.findByTestId("skill-editor-body-preview");
    expect(preview).toHaveTextContent("周报助手");
    expect(preview.querySelector("strong")).toHaveTextContent("结构化");
    expect(screen.queryByRole("textbox", { name: "正文" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    expect(await screen.findByRole("textbox", { name: "正文" })).toBeInTheDocument();
  });

  test("市场安装技能（hub）支持修改适用专家并调用 updateMarketplaceInstallAgents，来源显示「社区技能」，只读提示带一键 Fork（P1-5 / P1-6 / P1-8）", async () => {
    const hubAgentsUpdate = vi
      .spyOn(api, "updateMarketplaceInstallAgents")
      .mockResolvedValue({ ok: true, agentIds: ["main", "analyst"] });
    const createSpy = vi.spyOn(api, "createSkill").mockResolvedValue({ ok: true });
    const hubDetail: SkillDetail = {
      name: "market-skill",
      description: "市场安装技能描述",
      version: "1.2.0",
      tags: ["科研"],
      layer: "hub",
      writable: false,
      agentIds: ["main"],
      body: "# 市场技能\n\n原版规则",
      files: ["SKILL.md"],
    };
    mount(hubDetail, [
      { id: "main", slug: "main", name: "全能助手", description: "", installed: true, isDefault: true },
      { id: "analyst", slug: "analyst", name: "数据分析师", description: "", installed: true },
    ]);

    expect(await screen.findByText(/可直接点击右侧「复制为自建技能」/)).toBeInTheDocument();
    expect(document.querySelector("[data-skill-facts]")).toHaveTextContent("社区技能");

    // 初始未改适用专家时，不显示多余保存按钮；调整专家后出现保存按钮并调用 updateMarketplaceInstallAgents
    expect(screen.queryByRole("button", { name: /^保存/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /数据分析师/ }));
    fireEvent.click(screen.getByRole("button", { name: "保存（1）" }));

    await waitFor(() =>
      expect(hubAgentsUpdate).toHaveBeenCalledWith(auth, "market-skill", ["main", "analyst"]),
    );

    // 点击只读提示条内的「复制为自建技能」并创建副本
    fireEvent.click(screen.getByTestId("skill-editor-fork-btn"));
    expect(await screen.findByDisplayValue("market-skill-custom")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "创建自建副本" }));
    await waitFor(() =>
      expect(createSpy).toHaveBeenCalledWith(
        auth,
        "market-skill-custom",
        expect.objectContaining({
          description: "市场安装技能描述",
          tags: ["科研"],
          body: "# 市场技能\n\n原版规则",
        }),
      ),
    );
  });

  test("系统内置只读技能在信息栏来源显示「系统内置」而非「自建」（P1-6）", async () => {
    mount({ ...DETAIL, name: "builtin-skill", layer: "system", writable: false });
    await screen.findByText(/内容由作者维护/);
    const facts = document.querySelector("[data-skill-facts]") as HTMLElement;
    expect(facts).toHaveTextContent("系统内置");
    expect(facts).not.toHaveTextContent("自建");
  });
});

describe("SkillEditor Wave 3 P2 打磨（Skill-P2-4 描述 1024 校验计数与英文错误中文化）", () => {
  test("描述字段实时展示 1024 字符计数，清空或超限时红字提示并阻止保存提交", async () => {
    const update = vi.spyOn(api, "updateSkill").mockResolvedValue({ ok: true });
    mount();

    const descInput = await screen.findByLabelText("描述");
    const counter = screen.getByTestId("skill-editor-desc-count");
    expect(counter).toHaveTextContent("2 / 1024");

    // 超过 1024 字 -> 红字计数 + 中文超限错误 + 保存按钮禁用且不发请求
    fireEvent.change(descInput, { target: { value: "a".repeat(1025) } });
    expect(counter).toHaveTextContent("1025 / 1024");
    expect(counter.className).toContain("text-danger");
    expect(screen.getByText(/不能超过 1024 个字符（当前已超出 1 字）/)).toBeInTheDocument();
    expect(descInput).toHaveAttribute("aria-invalid", "true");
    const saveBtn = screen.getByRole("button", { name: "保存（1）" });
    expect(saveBtn).toBeDisabled();
    fireEvent.click(saveBtn);
    expect(update).not.toHaveBeenCalled();

    // 清空描述 -> 必填红字校验 + 保存按钮禁用
    fireEvent.change(descInput, { target: { value: "   " } });
    expect(counter).toHaveTextContent("0 / 1024");
    expect(screen.getByText("请填写技能描述（触发该技能的重要依据）")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存（1）" })).toBeDisabled();

    // 改回合法长度 -> 恢复可保存
    fireEvent.change(descInput, { target: { value: "合法技能描述" } });
    expect(counter).toHaveTextContent("6 / 1024");
    expect(screen.queryByText(/不能超过 1024 个字符/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存（1）" })).toBeEnabled();
  });

  test("保存时后端返回英文保留名或描述校验错误，自动映射为友好中文报错", async () => {
    vi.spyOn(api, "updateSkill").mockRejectedValueOnce(
      new ApiError({
        status: 400,
        message: "name 'advisor' reserved for platform baseline skill — choose a different name",
      }),
    );
    mount();

    fireEvent.change(await screen.findByDisplayValue("原始正文"), { target: { value: "新正文" } });
    fireEvent.click(screen.getByRole("button", { name: "保存（1）" }));

    expect(
      await screen.findByText(/技能标识「advisor」为平台内置保留名称，请更换其他标识后重试。/),
    ).toBeInTheDocument();
  });
});
