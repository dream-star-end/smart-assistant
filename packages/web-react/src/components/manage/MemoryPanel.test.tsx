import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError, api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import type { AuthSession, MemoryFileMeta } from "../../lib/types";
import { ToastProvider, TooltipProvider } from "../ui";
import { LeftoverBody, MemoryPanel } from "./MemoryPanel";
import type { MemoryFileMetaExt } from "./MemoryShared";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok");
const agents = [{ id: "main", name: "全能助手" }];

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState({}, "", "/");
});

function renderPanel(ui: ReactElement = <MemoryPanel auth={auth} agentId="main" agents={agents} />) {
  return render(
    <TooltipProvider>
      <ToastProvider>{ui}</ToastProvider>
    </TooltipProvider>,
  );
}

function mockIndex(
  files: Partial<MemoryFileMetaExt>[],
  text = "<!-- oc-memdir-index v1 -->",
) {
  const now = Date.now();
  return vi.spyOn(api, "getMemoryIndex").mockResolvedValue({
    kind: "index",
    text,
    files: files.map((f, i) => ({
      file: f.file ?? `mem-${i}.md`,
      name: f.name ?? "",
      description: f.description ?? "",
      type: f.type ?? "project",
      mtimeMs: f.mtimeMs ?? now - i,
      size: f.size ?? 100,
      ...(f.expiresAt !== undefined ? { expiresAt: f.expiresAt } : {}),
      ...(f.expired !== undefined ? { expired: f.expired } : {}),
      ...(f.hitCount30d !== undefined ? { hitCount30d: f.hitCount30d } : {}),
      ...(f.source !== undefined ? { source: f.source } : {}),
      ...(f.sourceSessionId !== undefined ? { sourceSessionId: f.sourceSessionId } : {}),
    })) as MemoryFileMeta[],
    version: "idx1",
  });
}

function mockUser(text = "", limit = 4000) {
  return vi.spyOn(api, "getMemory").mockResolvedValue({
    target: "user",
    text,
    version: "u1",
    limit,
  });
}

function openAboutMeTab() {
  fireEvent.click(screen.getByRole("tab", { name: "关于我" }));
}

describe("MemoryPanel · 长期记忆列表（常驻搜索、分类筛选、时间分组、批量操作）", () => {
  test("少量记忆（≤6 条）也始终展示搜索框与分类筛选胶囊，并按时间分组呈现且不暴露 .md 文件名", async () => {
    const now = Date.now();
    mockIndex([
      {
        file: "dark-mode.md",
        name: "深色模式偏好",
        description: "喜欢深色模式与简洁回答",
        type: "user",
        mtimeMs: now - 30 * 60_000,
        hitCount30d: 12,
        source: "auto_dream",
      },
      {
        file: "proj-aurora.md",
        name: "Aurora 项目",
        description: "v5 商业版重构",
        type: "project",
        mtimeMs: now - 3 * 86_400_000,
      },
      {
        file: "old-ref.md",
        name: "历史参考资料",
        description: "部署手册链接",
        type: "reference",
        mtimeMs: now - 20 * 86_400_000,
      },
    ]);

    renderPanel();

    expect(await screen.findByText("深色模式偏好")).toBeInTheDocument();
    expect(screen.getByText("喜欢深色模式与简洁回答")).toBeInTheDocument();
    expect(screen.getByText("Aurora 项目")).toBeInTheDocument();
    expect(screen.getByText("近30天使用 12 次")).toBeInTheDocument();
    expect(screen.getByText("自动学习")).toBeInTheDocument();

    // 常驻搜索框（即使只有 3 条记忆也可见）
    expect(screen.getByLabelText("搜索长期记忆")).toBeInTheDocument();

    // 时间分组：今天 / 近 7 天 / 更早
    expect(screen.getByText("今天")).toBeInTheDocument();
    expect(screen.getByText("近 7 天")).toBeInTheDocument();
    expect(screen.getByText("更早")).toBeInTheDocument();

    // 不暴露 .md 文件名
    expect(screen.queryByText("dark-mode.md")).not.toBeInTheDocument();

    // 点击「项目」筛选胶囊
    fireEvent.click(screen.getByTestId("memory-filter-project"));
    expect(screen.getByText("Aurora 项目")).toBeInTheDocument();
    expect(screen.queryByText("深色模式偏好")).not.toBeInTheDocument();

    // 切回「全部」后搜索过滤
    fireEvent.click(screen.getByTestId("memory-filter-all"));
    fireEvent.change(screen.getByLabelText("搜索长期记忆"), { target: { value: "深色" } });
    expect(screen.getByText("深色模式偏好")).toBeInTheDocument();
    expect(screen.queryByText("Aurora 项目")).not.toBeInTheDocument();
  });

  test("批量模式支持一键收纳与永久删除（调用 batchDeleteMemoryFiles）", async () => {
    mockIndex([
      { file: "a.md", name: "记忆甲", type: "user" },
      { file: "b.md", name: "记忆乙", type: "project" },
    ]);
    const archiveSpy = vi.spyOn(api, "archiveMemoryFiles").mockResolvedValue({
      ok: true,
      batchId: "b1",
      archived: [],
      skipped: [],
      bytesSaved: 200,
    });
    const batchDelSpy = vi.spyOn(api, "batchDeleteMemoryFiles").mockResolvedValue({
      deleted: ["a.md", "b.md"],
      failed: [],
    });

    renderPanel();
    await screen.findByText("记忆甲");

    // 进入批量模式并勾选一条执行收纳
    fireEvent.click(screen.getByTestId("memory-batch-toggle"));
    expect(screen.getByTestId("memory-batch-bar")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 记忆甲" }));
    fireEvent.click(screen.getByRole("button", { name: "一键收纳" }));
    await waitFor(() =>
      expect(archiveSpy).toHaveBeenCalledWith(auth, "main", ["a.md"], "manual_archive"),
    );

    // 再次进入批量模式，全选并永久删除
    fireEvent.click(screen.getByTestId("memory-batch-toggle"));
    fireEvent.click(screen.getByRole("checkbox", { name: "全选当前列表" }));
    fireEvent.click(screen.getByRole("button", { name: "永久删除" }));
    fireEvent.click(await screen.findByRole("button", { name: /确认删除（2）/ }));

    await waitFor(() =>
      expect(batchDelSpy).toHaveBeenCalledWith(auth, "main", ["a.md", "b.md"]),
    );
  });

  test("即使传入多个专家与非 main agentId，也不渲染切换器、长期记忆固定请求 main 且零「智能体」文案", async () => {
    const indexSpy = mockIndex([{ file: "shared.md", name: "共享记忆", type: "user" }]);
    const { container } = renderPanel(
      <MemoryPanel
        auth={auth}
        agentId="coder"
        agents={[
          { id: "main", name: "全能助手" },
          { id: "coder", name: "编程专家" },
        ]}
      />,
    );

    expect(await screen.findByText("共享记忆")).toBeInTheDocument();
    expect(indexSpy).toHaveBeenCalledWith(auth, "main");
    expect(screen.queryByLabelText("选择智能体")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("选择专家")).not.toBeInTheDocument();
    expect(container.textContent).not.toContain("智能体");
  });

  test("空记忆走 EmptyState；加载失败给出重试出口且不并排渲染空列表", async () => {
    const indexSpy = vi
      .spyOn(api, "getMemoryIndex")
      .mockRejectedValue(new ApiError({ status: 500, message: "boom" }));

    renderPanel();
    const retry = await screen.findByRole("button", { name: "重试" });
    expect(screen.queryByText("还没有长期记忆")).not.toBeInTheDocument();

    indexSpy.mockResolvedValue({ kind: "index", text: "", files: [], version: "v0" });
    fireEvent.click(retry);
    expect(await screen.findByText("还没有长期记忆")).toBeInTheDocument();
  });
});

describe("MemoryPanel · 右侧详情抽屉（编辑 / 上下切换 / 409 冲突 / 读失败保护）", () => {
  test("点击行展开右侧抽屉，支持上下切换、折叠触发描述/来源/源码与 409 冲突解决", async () => {
    mockIndex([
      {
        file: "first.md",
        name: "第一条记忆",
        description: "描述1",
        type: "user",
        hitCount30d: 5,
        source: "chat",
        sourceSessionId: "sess-123",
      },
      {
        file: "second.md",
        name: "第二条记忆",
        description: "描述2",
        type: "project",
      },
    ]);
    vi.spyOn(api, "getMemoryFile").mockImplementation(async (_a, _id, f) =>
      f === "first.md"
        ? {
            content: "---\nname: 第一条记忆\ndescription: 描述1\ntype: user\n---\n\n原始内容1",
            version: "v1",
          }
        : {
            content: "---\nname: 第二条记忆\ndescription: 描述2\ntype: project\n---\n\n原始内容2",
            version: "v2",
          },
    );
    const putSpy = vi
      .spyOn(api, "putMemoryFile")
      .mockResolvedValueOnce({
        ok: false,
        conflict: {
          content: "---\nname: 第一条记忆\ndescription: 描述1\ntype: user\n---\n\n专家新写入",
          version: "v-remote",
        },
      })
      .mockResolvedValueOnce({ ok: true, version: "v3" });

    renderPanel();
    fireEvent.click(await screen.findByText("第一条记忆"));

    const drawer = await screen.findByTestId("memory-detail-drawer");
    expect(await within(drawer).findByDisplayValue("原始内容1")).toBeInTheDocument();

    // 折叠区：来源与使用情况
    fireEvent.click(within(drawer).getByRole("button", { name: /来源与使用情况/ }));
    expect(within(drawer).getByText("对话保存")).toBeInTheDocument();
    expect(within(drawer).getByText("sess-123")).toBeInTheDocument();

    // 上下切换至第二条再切回第一条
    fireEvent.click(within(drawer).getByRole("button", { name: "下一条记忆" }));
    expect(await within(drawer).findByDisplayValue("原始内容2")).toBeInTheDocument();
    fireEvent.click(within(drawer).getByRole("button", { name: "上一条记忆" }));
    expect(await within(drawer).findByDisplayValue("原始内容1")).toBeInTheDocument();

    // 修改正文并触发 409 冲突
    const bodyBox = within(drawer).getByDisplayValue("原始内容1");
    fireEvent.change(bodyBox, { target: { value: "我的修改" } });
    fireEvent.click(within(drawer).getByRole("button", { name: "保存" }));

    expect(
      await within(drawer).findByText("这条记忆在你编辑期间被专家更新了"),
    ).toBeInTheDocument();
    fireEvent.click(within(drawer).getByRole("button", { name: "用我的版本覆盖" }));
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(2));
    expect(putSpy.mock.calls[1][4]).toBe("v-remote");
  });

  test("单文件加载失败时绝不渲染可编辑表单，防止空 version 盲写覆盖", async () => {
    mockIndex([{ file: "broken.md", name: "读失败条目", type: "project" }]);
    vi.spyOn(api, "getMemoryFile").mockRejectedValue(
      new ApiError({ status: 503, message: "agent starting" }),
    );
    const putSpy = vi.spyOn(api, "putMemoryFile");

    renderPanel();
    fireEvent.click(await screen.findByText("读失败条目"));

    const drawer = await screen.findByTestId("memory-detail-drawer");
    expect(await within(drawer).findByText("没能读到这条记忆的内容")).toBeInTheDocument();
    expect(within(drawer).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(drawer).getByRole("button", { name: "保存" })).toBeDisabled();
    expect(putSpy).not.toHaveBeenCalled();
  });
});

describe("MemoryPanel · 关于我（结构化偏好 + 无损兼容旧 user.md）", () => {
  test("旧非结构化 user.md 原样保留在自由补充区；编辑结构化字段后正确序列化并处理 409 冲突", async () => {
    mockIndex([]);
    mockUser("老版本自由文本背景\n第二行");
    const putSpy = vi
      .spyOn(api, "putMemory")
      .mockResolvedValueOnce({
        ok: false,
        conflict: {
          text: "## 称呼与身份\nBob\n\n## 其他背景补充\n远程更新",
          version: "u2",
          charCount: 30,
          limit: 4000,
        },
      })
      .mockResolvedValueOnce({ ok: true, version: "u3" });

    renderPanel();
    openAboutMeTab();

    const notesBox = await screen.findByLabelText("关于我自由补充");
    expect(notesBox).toHaveValue("老版本自由文本背景\n第二行");

    const identityInput = screen.getByPlaceholderText(/叫我 Alice/);
    fireEvent.change(identityInput, { target: { value: "Alice，前端架构师" } });
    fireEvent.click(screen.getByRole("button", { name: "保存更改" }));

    expect(await screen.findByText(/专家在你编辑期间更新了这份背景信息/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "用我的版本覆盖" }));

    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(2));
    expect(putSpy.mock.calls[1][3]).toContain("## 称呼与身份\nAlice，前端架构师");
    expect(putSpy.mock.calls[1][3]).toContain("## 其他背景补充\n老版本自由文本背景\n第二行");
    expect(putSpy.mock.calls[1][4]).toBe("u2");
  });

  test("读失败时只展示重试出口，绝不渲染空白表单覆盖已有画像", async () => {
    mockIndex([]);
    vi.spyOn(api, "getMemory").mockRejectedValue(
      new ApiError({ status: 500, message: "load failed" }),
    );
    const putSpy = vi.spyOn(api, "putMemory");

    renderPanel();
    openAboutMeTab();

    expect(await screen.findByText("没能读到你的背景信息")).toBeInTheDocument();
    expect(screen.queryByLabelText("关于我自由补充")).not.toBeInTheDocument();
    expect(putSpy).not.toHaveBeenCalled();
  });
});

describe("MemoryPanel · 待确认条目正文 LeftoverBody", () => {
  test("超过 40 字时展示展开全文/收起切换", () => {
    render(<LeftoverBody text={"这是一段较长的待确认项目记忆正文，用来验证展开全文按钮是否正常显示。".repeat(2)} />);
    const btn = screen.getByRole("button", { name: "展开全文" });
    fireEvent.click(btn);
    expect(screen.getByRole("button", { name: "收起" })).toBeInTheDocument();
  });
});
