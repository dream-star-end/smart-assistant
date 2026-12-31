import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { BRAND } from "../lib/brand";
import { loadBeforeAll } from "../test/moduleLoad";
import { COMPOSER_TRAY_PRIORITY } from "./chat/composerTray";
import { Composer, ENV_PREP_EXPECTED_MS, GOAL_DRAFT_PLACEHOLDER, SWARM_PLACEHOLDER, WEBSITE_MODE_PLACEHOLDER } from "./Composer";
import { preloadComposerPlusMenuContent } from "./ComposerPlusMenu";
import { preloadComposerTrayBar } from "./composer/ComposerBlocks";
import { ToastProvider } from "./ui";

loadBeforeAll(() =>
  Promise.all([
    preloadComposerPlusMenuContent(),
    preloadComposerTrayBar(),
    import("./composer/ComposerGoalCard"),
  ]),
);

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

// C-01 / C-14:此前 4 个 44px 按钮与 textarea 同排,390px 下正文只剩约 138px;桌面多行草稿时左侧空出一列。
describe("Composer 两行式布局", () => {
  test("textarea 独占第一行(父级不含任何按钮、通栏 w-full),工具按钮全部在第二行", () => {
    render(
      <Composer
        onSend={() => {}}
        onUpload={async () => ({ kind: "file", url: "/x" })}
        onOpenRepo={() => {}}
        onSetGoal={vi.fn()}
        onGoalAction={vi.fn()}
      />,
    );
    const textarea = screen.getByLabelText("消息输入框");
    const inputRow = screen.getByTestId("composer-input-row");
    expect(inputRow).toContainElement(textarea);
    expect(inputRow.querySelectorAll("button, label, [role='button']")).toHaveLength(0);
    expect(textarea).toHaveClass("w-full");
    const toolRow = screen.getByTestId("composer-tool-row");
    for (const el of [
      screen.getByTitle("添加附件"),
      screen.getByRole("button", { name: "更多选项" }),
      screen.getByRole("button", { name: "语音输入" }),
      screen.getByRole("button", { name: "发送" }),
    ]) {
      expect(toolRow).toContainElement(el);
    }
    // 工具行在输入行之后(视觉上位于下方)。
    expect(inputRow.compareDocumentPosition(toolRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 已彻底消灭 <640px 独立底部悬浮废行 composer-repo-slot-mobile。
    expect(screen.queryByTestId("composer-repo-slot-mobile")).toBeNull();
    // 未绑定仓库且无项目时：顶部通用托盘不占位；全端统一将「关联 GitHub 仓库」收进「+」菜单，底栏不再重复展示（OCV5-861）。
    expect(screen.queryByTestId("composer-tray-header")).toBeNull();
    expect(screen.queryByTestId("composer-repo-slot")).toBeNull();
    expect(screen.queryByRole("button", { name: "关联 GitHub 仓库" })).toBeNull();
    // 守住 <768px 16px (text-base) 防 iOS 缩放红线。
    expect(textarea).toHaveClass("text-base", "md:text-sm");
  });

  test("已绑定仓库或项目时在顶部通用托盘展示（默认收折多条支持展开），且未绑定仓库可通过「+」菜单触发", async () => {
    const onOpenRepo = vi.fn();
    const { rerender } = render(
      <Composer
        onSend={() => {}}
        onOpenRepo={onOpenRepo}
        onSetGoal={vi.fn()}
        onGoalAction={vi.fn()}
      />,
    );
    const plusBtn = screen.getByRole("button", { name: "更多选项" });
    fireEvent.pointerDown(plusBtn, { button: 0, pointerType: "mouse" });
    fireEvent.click(plusBtn);
    // OCV5-1077: 关联 GitHub 仓库收敛进「使用插件」二级面板，一级菜单不再直接平铺
    expect(screen.queryByTestId("composer-menu-repo")).toBeNull();
    fireEvent.click(await screen.findByTestId("composer-menu-plugins"));
    const menuRepo = await screen.findByTestId("composer-menu-repo");
    expect(menuRepo).toHaveTextContent("关联 GitHub 仓库");
    fireEvent.click(menuRepo);
    expect(onOpenRepo).toHaveBeenCalledTimes(1);

    rerender(
      <Composer
        onSend={() => {}}
        onOpenRepo={onOpenRepo}
        repoSelection={{
          selected: true,
          owner: "acme",
          repo: "openclaude",
          branch: "main",
          status: "ready",
          selection_version: 1,
        }}
        projectSlot={<span data-testid="fake-project">项目 A</span>}
      />,
    );
    const trayHeader = screen.getByTestId("composer-tray-header");
    const shell = screen.getByTestId("composer-shell");
    expect(shell).toContainElement(trayHeader);
    expect(trayHeader).toContainElement(screen.getByTestId("fake-project"));
    // 默认 maxVisible=1 收折低优先级仓库条目为立体叠卡 + 「展开 2」按钮，展开后完整可见
    const overflowToggle = screen.getByTestId("composer-tray-overflow-toggle");
    expect(overflowToggle).toHaveTextContent("展开");
    expect(screen.getByTestId("composer-tray-stack-count")).toHaveTextContent("2");
    expect(screen.getByTestId("composer-tray-peek-1")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-tray-peek-2")).toBeNull();
    fireEvent.click(overflowToggle);
    expect(screen.queryByTestId("composer-tray-peek-1")).toBeNull();
    expect(trayHeader).toContainElement(screen.getByTestId("composer-repo-slot"));
    expect(screen.getByTestId("composer-tool-row")).not.toContainElement(screen.getByTestId("composer-repo-slot"));
    expect(screen.queryByTestId("composer-repo-slot-mobile")).toBeNull();
  });

  test("品牌名来自 lib/brand,不写死(M-16)", () => {
    render(<Composer onSend={() => {}} />);
    expect(screen.getByPlaceholderText(`给${BRAND.name}发消息…`)).toBeInTheDocument();
  });
});

// C-23:引用块只能点「×」取消;全局 Esc 被「停止生成」占用,只在不生成时于输入框内接管。
describe("Composer Esc 取消引用", () => {
  const replyTo = { messageId: "m1", role: "assistant" as const, text: "被引用的回答" };

  test("textarea 内按 Esc 优先取消引用（生成中同样优先取消引用并阻止触发全局 stop）", () => {
    const onCancelReply = vi.fn();
    const { rerender } = render(<Composer onSend={() => {}} replyTo={replyTo} onCancelReply={onCancelReply} />);
    fireEvent.keyDown(screen.getByLabelText("消息输入框"), { key: "Escape" });
    expect(onCancelReply).toHaveBeenCalledTimes(1);
    rerender(<Composer busy onSend={() => {}} onStop={() => {}} replyTo={replyTo} onCancelReply={onCancelReply} />);
    const prevented = !fireEvent.keyDown(screen.getByLabelText("消息输入框"), { key: "Escape" });
    expect(prevented).toBe(true);
    expect(onCancelReply).toHaveBeenCalledTimes(2);
  });

  test("无引用时 Esc 不报错也不调用", () => {
    const onCancelReply = vi.fn();
    render(<Composer onSend={() => {}} onCancelReply={onCancelReply} />);
    fireEvent.keyDown(screen.getByLabelText("消息输入框"), { key: "Escape" });
    expect(onCancelReply).not.toHaveBeenCalled();
  });
});

// C-21:草稿超过 20KB 只留内存、刷新即丢,此前没有任何预警。
describe("Composer 草稿超限预警", () => {
  afterEach(() => sessionStorage.clear());

  test("超过 sessionStorage 上限时显示「草稿过长，刷新后不保留」;未超限不显示", () => {
    render(<Composer onSend={() => {}} draftKey="s-long" />);
    const ta = screen.getByLabelText("消息输入框");
    fireEvent.change(ta, { target: { value: "a".repeat(3000) } });
    expect(screen.queryByTestId("composer-draft-volatile")).toBeNull();
    // 7000 个汉字 ≈ 21KB > 20KB。
    fireEvent.change(ta, { target: { value: "啊".repeat(7000) } });
    expect(screen.getByTestId("composer-draft-volatile")).toHaveTextContent("草稿过长，刷新后不保留");
    expect(sessionStorage.getItem("oc_v5_composer_draft:s-long")).toBeNull();
  });

  test("无 draftKey(不持久化)时不提示", () => {
    render(<Composer onSend={() => {}} />);
    fireEvent.change(screen.getByLabelText("消息输入框"), { target: { value: "啊".repeat(7000) } });
    expect(screen.queryByTestId("composer-draft-volatile")).toBeNull();
  });
});

// C-20:不支持 MediaRecorder / 未登录时麦克风只是灰掉,触屏没有 title,用户不知道为什么。
describe("Composer 语音不可用原因", () => {
  test("jsdom 无 MediaRecorder → 麦克风 aria-disabled 但可点,点击 toast 说明原因", () => {
    render(
      <ToastProvider>
        <Composer onSend={() => {}} getVoiceToken={() => "tok"} />
      </ToastProvider>,
    );
    const mic = screen.getByRole("button", { name: "语音输入" });
    expect(mic).toHaveAttribute("aria-disabled", "true");
    expect(mic).not.toBeDisabled();
    fireEvent.click(mic);
    expect(screen.getByRole("status")).toHaveTextContent("不支持语音输入");
    // 不支持时不渲染语音状态 live region(voiceEnabled=false)。
    expect(screen.queryByTestId("composer-voice-status")).toBeNull();
  });
});

describe("Composer 控件边框 token", () => {
  test("外壳使用悬浮输入坞工艺类 oc-composer-dock，不用浮层 --shadow-float 或分隔线 border-border", () => {
    render(<Composer onSend={() => {}} />);
    // OCV5-822:外壳收敛为共享材质类 oc-composer-dock（内含双层景深、发丝高光与 focus-within 暖光晕）。
    const shell = screen.getByTestId("composer-shell");
    expect(shell.className).toContain("oc-composer-dock");
    expect(shell.className).not.toContain("--shadow-float");
    expect(shell?.className).not.toMatch(/(?:^|\s)border-border(?:\s|$)/);
  });
});

describe("Composer environment preparing", () => {
  afterEach(() => vi.useRealTimers());

  test("shows a 20s prep progress in the input area", () => {
    render(<Composer onSend={() => {}} environmentPreparing />);
    expect(screen.getByRole("status")).toHaveTextContent("环境准备中，约 20 秒");
  });

  test("hides the prep progress by default", () => {
    render(<Composer onSend={() => {}} />);
    expect(screen.queryByText(/环境准备中/)).toBeNull();
  });

  // C-09:20s 时间假进度走到 100% 后停住、文案仍是「约 20 秒」,慢路径上给的是失真信号。
  test("超过 20s 后切为不确定态:文案改「仍在准备」,进度条脉动而不是停在 100%", () => {
    vi.useFakeTimers();
    render(<Composer onSend={() => {}} environmentPreparing />);
    const bar = screen.getByTestId("composer-env-prep");
    expect(bar).toHaveAttribute("data-overdue", "false");
    act(() => {
      vi.advanceTimersByTime(ENV_PREP_EXPECTED_MS + 400);
    });
    expect(bar).toHaveAttribute("data-overdue", "true");
    expect(bar).toHaveTextContent("仍在准备环境，请稍候…");
    expect(bar).not.toHaveTextContent("约 20 秒");
    expect(bar.querySelector(".oc-indeterminate-bar")).not.toBeNull();
  });
});

// OCV5-998 / OCV5-1044: 运行中主圆钮「停止 ⇄ 发送」智能切换 + 底栏紧邻次级停止钮 + 零冗余排队入口。
describe("Composer 生成中主圆钮停止⇄发送切换与底栏次级停止", () => {
  test("busy 空输入框显示停止钮、无多余排队入口；输入文字后主圆钮切换为发送，紧左侧浮现唯一次级停止钮，发送清空后切回停止", () => {
    const onSend = vi.fn();
    const onStop = vi.fn();
    render(
      <ToastProvider>
        <Composer busy onSend={onSend} onStop={onStop} />
      </ToastProvider>,
    );
    // 态 A：运行中且空输入框 -> 主圆钮为停止，无策略下拉、无独立排队钮、无次级停止钮
    expect(screen.queryByTestId("composer-running-send-mode")).toBeNull();
    expect(screen.queryByTestId("composer-running-send-btn")).toBeNull();
    expect(screen.queryByTestId("composer-inline-stop-btn")).toBeNull();
    const stopOnly = screen.getByRole("button", { name: "停止" });
    expect(stopOnly).toHaveAttribute("title", "停止生成");
    expect(screen.queryByRole("button", { name: "发送" })).toBeNull();

    // 仅输入空白仍维持停止态
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "停止" })).toBe(stopOnly);
    expect(screen.queryByTestId("composer-inline-stop-btn")).toBeNull();

    // 态 B：输入文字 -> 主圆钮切为发送，紧左侧出现次级停止钮，全屏仍仅唯一 Stop 控件（T35）
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "生成中先排上这一条" } });
    const sendBtn = screen.getByRole("button", { name: "发送" });
    expect(sendBtn).not.toBeDisabled();
    expect(sendBtn).toHaveAttribute("title", "加入待发送队列，可在上方卡片中立即发送或编辑");
    const inlineStop = screen.getByTestId("composer-inline-stop-btn");
    expect(screen.getByTestId("composer-tool-row")).toContainElement(inlineStop);
    expect(inlineStop.compareDocumentPosition(sendBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "停止" })).toEqual([inlineStop]);

    // 点击发送入队并清空输入 -> 主圆钮自动切回停止，次级停止钮消失
    fireEvent.click(sendBtn);
    expect(onSend).toHaveBeenCalledWith("生成中先排上这一条", undefined, undefined);
    expect(onStop).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(screen.getByRole("status")).toHaveTextContent("已加入队列，本轮结束后发送");
    expect(screen.queryByTestId("composer-inline-stop-btn")).toBeNull();
    expect(screen.queryByRole("button", { name: "发送" })).toBeNull();
    expect(screen.getByRole("button", { name: "停止" })).toHaveAttribute("title", "停止生成");
  });

  test("busy 输入一半时点击次级停止钮直接停止，且不丢失用户刚输入的草稿", () => {
    const onStop = vi.fn();
    render(
      <ToastProvider>
        <Composer busy onSend={() => {}} onStop={onStop} />
      </ToastProvider>,
    );
    const textbox = screen.getByRole("textbox");
    fireEvent.change(textbox, { target: { value: "我还没打完的话" } });
    fireEvent.click(screen.getByTestId("composer-inline-stop-btn"));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(textbox).toHaveValue("我还没打完的话");
  });

  test("busy 期间附件上传中主圆钮切为禁用发送并提示原因，上传完成后可发并在发送后切回停止", async () => {
    let resolveUpload!: (v: { kind: "file"; url: string; filename: string }) => void;
    const onUpload = vi.fn(
      () =>
        new Promise<{ kind: "file"; url: string; filename: string }>((resolve) => {
          resolveUpload = resolve;
        }),
    );
    const onSend = vi.fn();
    render(
      <ToastProvider>
        <Composer busy onSend={onSend} onStop={() => {}} onUpload={onUpload} />
      </ToastProvider>,
    );
    const fileInput = screen.getByLabelText("选择附件文件") as HTMLInputElement;
    const file = new File(["hello"], "spec.md", { type: "text/markdown" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    fireEvent.change(fileInput);

    // 上传中：主圆钮切为发送但禁用并给出清晰提示，次级停止钮可用
    const sendBtn = await screen.findByRole("button", { name: "发送" });
    expect(sendBtn).toBeDisabled();
    expect(sendBtn).toHaveAttribute("title", "附件上传中");
    expect(screen.getByTestId("composer-inline-stop-btn")).toBeInTheDocument();

    await act(async () => {
      resolveUpload({ kind: "file", url: "/api/media/spec.md", filename: "spec.md" });
    });

    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledWith("", [{ kind: "file", url: "/api/media/spec.md", filename: "spec.md" }], undefined);
    expect(screen.queryByTestId("composer-inline-stop-btn")).toBeNull();
    expect(screen.getByRole("button", { name: "停止" })).toBeInTheDocument();
  });

  test("busy 空输入框即使传入 ghost prediction 也绝不误切换为发送钮", () => {
    const onStop = vi.fn();
    const onSend = vi.fn();
    render(
      <ToastProvider>
        <Composer
          busy
          onSend={onSend}
          onStop={onStop}
          prediction={{
            next: { text: "继续帮我完善单元测试", source: "agent" },
            candidates: ["继续帮我完善单元测试"],
          }}
        />
      </ToastProvider>,
    );
    expect(screen.queryByRole("button", { name: "发送" })).toBeNull();
    expect(screen.queryByTestId("composer-inline-stop-btn")).toBeNull();
    const stopBtn = screen.getByRole("button", { name: "停止" });
    fireEvent.click(stopBtn);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });

  test("onSend 返回 false(如软确认选了「先不发」)→ 不提示已入队,草稿保留", async () => {
    const onSend = vi.fn(async () => false);
    render(
      <ToastProvider>
        <Composer busy onSend={onSend} onStop={() => {}} />
      </ToastProvider>,
    );
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "继续" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("textbox")).toHaveValue("继续");
    expect(screen.queryByText("已加入队列，本轮结束后发送")).toBeNull();
  });

  test("stopping 态即使有草稿也保持「正在停止」禁用态且不出现次级停止钮", () => {
    render(<Composer busy stopping onSend={() => {}} onStop={() => {}} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    expect(screen.getByRole("button", { name: "正在停止" })).toBeDisabled();
    expect(screen.queryByTestId("composer-inline-stop-btn")).toBeNull();
    expect(screen.queryByTestId("composer-running-send-btn")).toBeNull();
    expect(screen.queryByRole("button", { name: "发送" })).toBeNull();
  });
});

describe("Composer Stop ownership", () => {
  test("the composer is the sole active Stop control", () => {
    const onStop = vi.fn();
    render(<Composer busy onSend={() => {}} onStop={onStop} />);

    const stop = screen.getByRole("button", { name: "停止" });
    expect(screen.getAllByRole("button", { name: "停止" })).toHaveLength(1);
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  test("an in-flight Stop stays on the same control and cannot be submitted twice", () => {
    const onStop = vi.fn();
    render(<Composer busy stopping onSend={() => {}} onStop={onStop} />);

    const stopping = screen.getByRole("button", { name: "正在停止" });
    expect(stopping).toBeDisabled();
    expect(screen.queryByRole("button", { name: "停止" })).not.toBeInTheDocument();
    fireEvent.click(stopping);
    expect(onStop).not.toHaveBeenCalled();
  });

  test("stopping 态渲染可见「正在停止…」文案", () => {
    render(<Composer busy stopping onSend={() => {}} onStop={() => {}} />);
    expect(screen.getByText("正在停止…")).toBeInTheDocument();
  });
});

describe("会话草稿与历史同步", () => {
  test("准备期间只放开正文，不响应 Enter 或自动重放；就绪后只接收一次手动提交", () => {
    const send = vi.fn((_text: string) => true);
    const { rerender } = render(<Composer draftKey="cold-check" disabled draftOnly onSend={send} />);
    const ta = screen.getByLabelText("消息输入框");
    expect(ta).toBeEnabled();
    fireEvent.change(ta, { target: { value: "只留在本会话" } });
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    rerender(<Composer draftKey="cold-check" draftOnly onSend={send} />);
    fireEvent.keyDown(ta, { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    rerender(<Composer draftKey="cold-check" onSend={send} />);
    expect(send).not.toHaveBeenCalled();
    expect(ta).toHaveValue("只留在本会话");
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toBe("只留在本会话");
  });

  test("切换会话不串草稿，不会把同步时按下的发送加入队列", () => {
    const send = vi.fn();
    const { rerender } = render(<Composer draftKey="cold-one" busy draftOnly onSend={send} />);
    const ta = screen.getByLabelText("消息输入框");
    fireEvent.change(ta, { target: { value: "会话一的草稿" } });
    fireEvent.keyDown(ta, { key: "Enter" });
    rerender(<Composer draftKey="cold-two" onSend={send} />);
    expect(ta).toHaveValue("");
    rerender(<Composer draftKey="cold-one" onSend={send} />);
    expect(ta).toHaveValue("会话一的草稿");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("Composer 输入无障碍", () => {
  test("textarea 可用消息输入框标签取到", () => {
    render(<Composer onSend={() => {}} />);
    expect(screen.getByLabelText("消息输入框")).toBeInTheDocument();
  });
});

describe("Composer ↑ 拉上一条用户消息", () => {
  test("空输入框按 ArrowUp 填入 lastUserText", () => {
    render(<Composer onSend={() => {}} lastUserText="上一句用户消息" />);
    const ta = screen.getByLabelText("消息输入框");
    fireEvent.keyDown(ta, { key: "ArrowUp" });
    expect(ta).toHaveValue("上一句用户消息");
  });

  test("非空输入框按 ArrowUp 不改动", () => {
    render(<Composer onSend={() => {}} lastUserText="上一句用户消息" />);
    const ta = screen.getByLabelText("消息输入框");
    fireEvent.change(ta, { target: { value: "正在写" } });
    fireEvent.keyDown(ta, { key: "ArrowUp" });
    expect(ta).toHaveValue("正在写");
  });
});

describe("Composer 草稿持久化", () => {
  afterEach(() => {
    sessionStorage.clear();
    vi.useRealTimers();
  });

  test("预置 sessionStorage 后挂载带 draftKey 的 Composer，textarea 还原草稿", () => {
    sessionStorage.setItem("oc_v5_composer_draft:s1", "未发送的草稿");
    render(<Composer onSend={() => {}} draftKey="s1" />);
    expect(screen.getByLabelText("消息输入框")).toHaveValue("未发送的草稿");
  });

  test("输入后 300ms 内 sessionStorage 有值", () => {
    vi.useFakeTimers();
    render(<Composer onSend={() => {}} draftKey="s1" />);
    fireEvent.change(screen.getByLabelText("消息输入框"), { target: { value: "正在输入" } });
    vi.advanceTimersByTime(300);
    expect(sessionStorage.getItem("oc_v5_composer_draft:s1")).toBe("正在输入");
  });
});

describe("Composer 拖拽上传", () => {
  function fileDt(file?: File, types: string[] = ["Files"]) {
    const files = file ? [file] : [];
    return {
      types,
      files,
      dropEffect: "none",
      items: [],
    };
  }

  test("drop 含 File 的 dataTransfer 后附件列表出现文件名", async () => {
    const onUpload = vi.fn(async () => ({ kind: "file" as const, url: "/api/media/note.txt" }));
    render(<Composer onSend={() => {}} onUpload={onUpload} />);
    const shell = screen.getByTestId("composer-shell");
    const file = new File(["hello"], "drop-note.txt", { type: "text/plain" });
    fireEvent.drop(shell as Element, { dataTransfer: fileDt(file) });
    await waitFor(() => expect(screen.getByText("drop-note.txt")).toBeInTheDocument());
  });

  test("dragover 含 Files 时根容器出现高亮 class 与拖拽浮层；拖纯文本不高亮", () => {
    const onUpload = vi.fn(async () => ({ kind: "file" as const, url: "/x" }));
    render(<Composer onSend={() => {}} onUpload={onUpload} />);
    const shell = screen.getByTestId("composer-shell");
    fireEvent.dragOver(shell, { dataTransfer: fileDt(undefined, ["Files"]) });
    expect(shell.className).toContain("ring-2");
    expect(shell.className).toContain("ring-ring");
    expect(screen.getByTestId("composer-drop-overlay")).toHaveTextContent("松开鼠标添加附件");
    fireEvent.dragLeave(shell, { dataTransfer: fileDt(undefined, ["Files"]) });
    expect(shell.className).not.toContain("ring-2");
    expect(screen.queryByTestId("composer-drop-overlay")).toBeNull();
    fireEvent.dragOver(shell, { dataTransfer: fileDt(undefined, ["text/plain"]) });
    expect(shell.className).not.toContain("ring-2");
  });
});

describe("Composer sendKey", () => {
  test("sendKey=mod-enter 时 Enter 不发送，⌘+Enter 发送", () => {
    const onSend = vi.fn();
    render(<Composer onSend={onSend} sendKey="mod-enter" />);
    const textarea = screen.getByLabelText("消息输入框");
    fireEvent.change(textarea, { target: { value: "hello" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith("hello", undefined, undefined);
  });
});

describe("Composer 长文字数", () => {
  test("超过 2000 字时工具条显示字数", () => {
    render(<Composer onSend={() => {}} />);
    expect(screen.queryByText(/字$/)).toBeNull();
    fireEvent.change(screen.getByLabelText("消息输入框"), { target: { value: "啊".repeat(2001) } });
    expect(screen.getByText("2001 字")).toBeInTheDocument();
  });

  test("不超过 2000 字不显示字数", () => {
    render(<Composer onSend={() => {}} />);
    fireEvent.change(screen.getByLabelText("消息输入框"), { target: { value: "啊".repeat(2000) } });
    expect(screen.queryByText("2000 字")).toBeNull();
  });
});

describe("Composer goalIntentRequest 与输入框目标标签流（OCV5-1056）", () => {
  const existingGoal = {
    sessionId: "s-goal",
    goalId: "11111111-1111-4111-8111-111111111111",
    objective: "重构鉴权并补齐回归单测",
    status: "active" as const,
    tokenBudget: null,
    creditBudget: null,
    tokensUsed: 0,
    creditsUsed: "0",
    timeUsedSeconds: 0,
    stateRevision: 2,
    snapshotRevision: 2,
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
    statusChangedAt: "2026-07-16T00:00:00.000Z",
  };

  test("goalIntentRequest 点亮标签并消费 intent；重挂载 goalIntentRequest=0 绝不误触发", () => {
    const onConsumeGoalIntent = vi.fn();
    const { rerender, unmount } = render(
      <ToastProvider>
        <Composer
          onSend={() => {}}
          onSetGoal={vi.fn()}
          onGoalAction={vi.fn()}
          goalIntentRequest={0}
          onConsumeGoalIntent={onConsumeGoalIntent}
        />
      </ToastProvider>,
    );
    expect(screen.queryByTestId("composer-goal-draft-chip")).toBeNull();
    expect(onConsumeGoalIntent).not.toHaveBeenCalled();

    rerender(
      <ToastProvider>
        <Composer
          onSend={() => {}}
          onSetGoal={vi.fn()}
          onGoalAction={vi.fn()}
          goalIntentRequest={1}
          onConsumeGoalIntent={onConsumeGoalIntent}
        />
      </ToastProvider>,
    );
    expect(screen.getByTestId("composer-goal-draft-chip")).toHaveTextContent("会话目标");
    expect(screen.getByLabelText("消息输入框")).toHaveAttribute("placeholder", GOAL_DRAFT_PLACEHOLDER);
    expect(onConsumeGoalIntent).toHaveBeenCalledTimes(1);

    unmount();
    render(
      <ToastProvider>
        <Composer
          onSend={() => {}}
          onSetGoal={vi.fn()}
          onGoalAction={vi.fn()}
          goalIntentRequest={0}
          onConsumeGoalIntent={onConsumeGoalIntent}
        />
      </ToastProvider>,
    );
    expect(screen.queryByTestId("composer-goal-draft-chip")).toBeNull();
    expect(onConsumeGoalIntent).toHaveBeenCalledTimes(1);
  });

  test("空输入框 Backspace 与点击 × 均可取消目标标签", () => {
    const { rerender } = render(
      <ToastProvider>
        <Composer onSend={() => {}} onSetGoal={vi.fn()} onGoalAction={vi.fn()} goalIntentRequest={1} />
      </ToastProvider>,
    );
    expect(screen.getByTestId("composer-goal-draft-chip")).toBeInTheDocument();
    const textarea = screen.getByLabelText("消息输入框");
    fireEvent.keyDown(textarea, { key: "Backspace" });
    expect(screen.queryByTestId("composer-goal-draft-chip")).toBeNull();

    rerender(
      <ToastProvider>
        <Composer onSend={() => {}} onSetGoal={vi.fn()} onGoalAction={vi.fn()} goalIntentRequest={2} />
      </ToastProvider>,
    );
    expect(screen.getByTestId("composer-goal-draft-chip")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("composer-goal-draft-dismiss"));
    expect(screen.queryByTestId("composer-goal-draft-chip")).toBeNull();
  });

  test("/goal 斜杠命令补全直接点亮标签；已有目标时切入卡片编辑态", async () => {
    const { rerender } = render(
      <ToastProvider>
        <Composer onSend={() => {}} onSetGoal={vi.fn()} onGoalAction={vi.fn()} />
      </ToastProvider>,
    );
    const textarea = screen.getByLabelText("消息输入框") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "/g" } });
    expect(screen.getByTestId("composer-slash-menu")).toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("");
    expect(screen.getByTestId("composer-goal-draft-chip")).toBeInTheDocument();

    rerender(
      <ToastProvider>
        <Composer onSend={() => {}} goal={existingGoal} onSetGoal={vi.fn()} onGoalAction={vi.fn()} />
      </ToastProvider>,
    );
    expect(screen.queryByTestId("composer-goal-draft-chip")).toBeNull();
    const nextTextarea = screen.getByLabelText("消息输入框") as HTMLTextAreaElement;
    fireEvent.change(nextTextarea, { target: { value: "/goal" } });
    fireEvent.keyDown(nextTextarea, { key: "Enter" });
    expect(nextTextarea.value).toBe("");
    expect(await screen.findByTestId("composer-goal-edit-input", {}, { timeout: 5000 })).toBeInTheDocument();
  });

  test("带目标标签空闲发送依次调用 onSetGoal 与 onSend（携带附件）并清草稿", async () => {
    const order: string[] = [];
    const onUpload = vi.fn(async () => ({ kind: "file" as const, url: "/api/media/spec.pdf", filename: "spec.pdf" }));
    const onSetGoal = vi.fn(async (input) => {
      order.push(`set:${input.objective}`);
      return { goal: { ...existingGoal, objective: input.objective }, sessionId: "s-new", projectId: "p-1" };
    });
    const onSend = vi.fn(async () => {
      order.push("send");
      return true;
    });
    render(
      <ToastProvider>
        <Composer
          onSend={onSend}
          onUpload={onUpload}
          onSetGoal={onSetGoal}
          onGoalAction={vi.fn()}
          goalIntentRequest={1}
          draftKey="new"
        />
      </ToastProvider>,
    );
    const fileInput = screen.getByLabelText("选择附件文件") as HTMLInputElement;
    const file = new File(["pdf"], "spec.pdf", { type: "application/pdf" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    fireEvent.change(fileInput);
    await waitFor(() => expect(onUpload).toHaveBeenCalledTimes(1));

    const textarea = screen.getByLabelText("消息输入框");
    fireEvent.change(textarea, { target: { value: "完成首版重构" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    // onSend 被调用不等于发送已完成；等草稿清空后再核对最终状态。
    await waitFor(() => expect(textarea).toHaveValue(""));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["set:完成首版重构", "send"]);
    expect(onSetGoal).toHaveBeenCalledWith({
      objective: "完成首版重构",
      tokenBudget: null,
      creditBudget: null,
      expectedStateRevision: 0,
    });
    expect(onSend).toHaveBeenCalledWith(
      "完成首版重构",
      [{ kind: "file", url: "/api/media/spec.pdf", filename: "spec.pdf" }],
      undefined,
      { sessionId: "s-new", projectId: "p-1" },
    );
    expect(screen.queryByTestId("composer-goal-draft-chip")).toBeNull();
  });

  test("onSetGoal 失败阻断 onSend 并保留目标标签与草稿", async () => {
    const onSetGoal = vi.fn(async () => {
      throw new Error("保存失败：网络中断");
    });
    const onSend = vi.fn();
    render(
      <ToastProvider>
        <Composer
          onSend={onSend}
          onSetGoal={onSetGoal}
          onGoalAction={vi.fn()}
          goalIntentRequest={1}
        />
      </ToastProvider>,
    );
    const textarea = screen.getByLabelText("消息输入框");
    fireEvent.change(textarea, { target: { value: "需要保留的目标" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("保存失败：网络中断");
    expect(onSetGoal).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea).toHaveValue("需要保留的目标");
    expect(screen.getByTestId("composer-goal-draft-chip")).toBeInTheDocument();
  });

  test("busy 运行中带目标标签发送仅调用 onSetGoal 不调用 onSend", async () => {
    let resolveSave!: () => void;
    const saved = new Promise<void>((resolve) => { resolveSave = resolve; });
    const onSetGoal = vi.fn(() => saved);
    const onSend = vi.fn();
    render(
      <ToastProvider>
        <Composer
          busy
          onSend={onSend}
          onStop={vi.fn()}
          onSetGoal={onSetGoal}
          onGoalAction={vi.fn()}
          goalIntentRequest={1}
        />
      </ToastProvider>,
    );
    const textarea = screen.getByLabelText("消息输入框");
    fireEvent.change(textarea, { target: { value: "后续聚焦性能优化" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(onSetGoal).toHaveBeenCalledTimes(1));
    expect(onSetGoal).toHaveBeenCalledWith({
      objective: "后续聚焦性能优化",
      tokenBudget: null,
      creditBudget: null,
      expectedStateRevision: 0,
    });
    // 保存尚未完成时不能提前丢弃用户输入；成功提示才是提交完成的信号。
    expect(textarea).toHaveValue("后续聚焦性能优化");
    expect(screen.getByTestId("composer-goal-draft-chip")).toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => {
      resolveSave();
      await saved;
    });
    expect(await screen.findByRole("status")).toHaveTextContent("会话目标已更新，后续将按新目标推进");
    expect(onSetGoal).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea).toHaveValue("");
    expect(screen.queryByTestId("composer-goal-draft-chip")).toBeNull();
  });
});

describe("OCV5-817 Composer prefill append / slash menu / stopping indicator", () => {
  test("prefill.mode === 'append' 保留现有草稿并以空行追加，不静默覆盖", () => {
    const { rerender } = render(<Composer onSend={() => {}} />);
    const textarea = screen.getByLabelText("消息输入框") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "我已写的草稿" } });
    rerender(
      <Composer
        onSend={() => {}}
        prefill={{ text: "> 引用的要点", nonce: 1, mode: "append" }}
      />,
    );
    expect(textarea.value).toBe("我已写的草稿\n\n> 引用的要点");
  });

  test("行首输入 / 弹出 Slash 命令补全菜单，输入 /b 兼容匹配快问小窗并回车补全 /ask", () => {
    render(<Composer onSend={() => {}} onQuickAskCommand={vi.fn()} />);
    const textarea = screen.getByLabelText("消息输入框") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "/b" } });
    const menu = screen.getByTestId("composer-slash-menu");
    expect(menu).toBeInTheDocument();
    expect(menu).toHaveTextContent("快问小窗");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("/ask ");
  });

  test("stopping 为 true 时展示可见的「正在停止…」状态提示", () => {
    render(<Composer onSend={() => {}} busy stopping onStop={vi.fn()} />);
    expect(screen.getByTestId("composer-stopping-status")).toHaveTextContent("正在停止");
  });
});

describe("OCV5-831 Composer 蜂群占位符单行化与视觉重心", () => {
  test("swarmMode 开启时展示紧凑单行占位文案，未开启时回落默认品牌文案", () => {
    const { rerender } = render(<Composer onSend={() => {}} swarmSupported swarmMode />);
    const ta = screen.getByLabelText("消息输入框");
    expect(ta).toHaveAttribute("placeholder", SWARM_PLACEHOLDER);
    expect(SWARM_PLACEHOLDER.length).toBeLessThanOrEqual(22);

    rerender(<Composer onSend={() => {}} swarmSupported swarmMode={false} />);
    expect(ta).toHaveAttribute("placeholder", `给${BRAND.name}发消息…`);
  });

  test("OCV5-843: 底栏移除独立蜂群胶囊与桌面剧本按钮，保留外壳柔光与发送键高光工艺类", () => {
    const { rerender } = render(
      <Composer onSend={() => {}} swarmSupported swarmMode={false} onToggleSwarmMode={vi.fn()} />,
    );
    expect(screen.queryByTestId("composer-swarm-toggle")).toBeNull();
    expect(screen.queryByTestId("composer-swarm-playbooks")).toBeNull();
    const shell = screen.getByTestId("composer-shell");
    expect(shell).not.toHaveAttribute("data-swarm");

    const ta = screen.getByLabelText("消息输入框");
    fireEvent.change(ta, { target: { value: "写一个计划" } });
    expect(screen.getByRole("button", { name: "发送" })).toHaveClass(
      "oc-btn-primary-craft",
      "oc-spring-press",
      "oc-icon-nudge",
      "text-primary-fg",
    );

    rerender(<Composer onSend={() => {}} swarmSupported swarmMode onToggleSwarmMode={vi.fn()} />);
    expect(shell).toHaveAttribute("data-swarm", "true");
    expect(screen.queryByTestId("composer-swarm-toggle")).toBeNull();
    expect(screen.queryByTestId("swarm-mode-pill")).toBeNull();
    expect(screen.queryByTestId("composer-context-bar")).toBeNull();
    expect(screen.getByRole("button", { name: "发送" })).toHaveClass(
      "oc-btn-accent-craft",
      "text-accent-fg",
    );

    fireEvent.change(ta, { target: { value: "" } });
    rerender(<Composer onSend={() => {}} busy onStop={vi.fn()} swarmSupported swarmMode onToggleSwarmMode={vi.fn()} />);
    expect(screen.getByRole("button", { name: "停止" })).toHaveClass("oc-btn-primary-craft", "text-primary-fg");
  });

  test("OCV5-838 / OCV5-1106: 状态提示收敛至输入区上方轻提示条、「+」菜单不再展示蜂群剧本模板、textarea 软键盘高度上限与 16px 守卫", () => {
    render(
      <Composer
        onSend={() => {}}
        busy
        stopping
        onStop={vi.fn()}
        swarmSupported
        swarmMode
        onToggleSwarmMode={vi.fn()}
      />,
    );
    const ta = screen.getByLabelText("消息输入框");
    expect(ta.className).toContain("max-h-[min(140px,28dvh,calc(var(--oc-visual-height,100dvh)*0.28))]");
    expect(ta.className).toContain("sm:max-h-[min(240px,34dvh,calc(var(--oc-visual-height,100dvh)*0.34))]");
    expect(ta).toHaveClass("text-base", "md:text-sm");

    const statusStrip = screen.getByTestId("composer-status-strip");
    expect(statusStrip).toContainElement(screen.getByTestId("composer-stopping-status"));
    expect(screen.getByTestId("composer-tool-row")).not.toContainElement(screen.getByTestId("composer-stopping-status"));

    const plusBtn = screen.getByRole("button", { name: "更多选项" });
    fireEvent.pointerDown(plusBtn, { button: 0, pointerType: "mouse" });
    fireEvent.click(plusBtn);
    expect(screen.queryByTestId("composer-menu-swarm-playbooks")).toBeNull();
    expect(screen.queryByText("蜂群剧本模板")).toBeNull();
  });

  test("OCV5-872: modelSlot 渲染在底栏右侧且位于语音与发送按钮左侧，并具窄屏弹性防溢出边界", () => {
    render(
      <Composer
        onSend={() => {}}
        onUpload={async () => ({ kind: "file", url: "/x" })}
        modelSlot={<button type="button" data-testid="fake-model-trigger">Gemini 4 Neon</button>}
      />,
    );
    const toolRow = screen.getByTestId("composer-tool-row");
    const slot = screen.getByTestId("composer-model-slot");
    const modelBtn = screen.getByTestId("fake-model-trigger");
    const voiceBtn = screen.getByRole("button", { name: "语音输入" });
    const sendBtn = screen.getByRole("button", { name: "发送" });
    const plusBtn = screen.getByRole("button", { name: "更多选项" });

    expect(toolRow).toHaveClass("min-w-0");
    expect(toolRow).toContainElement(slot);
    expect(slot).toContainElement(modelBtn);
    expect(slot).toHaveClass("min-w-0", "max-w-full");
    // 位置顺序：[+] < [模型] < [语音] < [发送]
    expect(plusBtn.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(slot.compareDocumentPosition(voiceBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(voiceBtn.compareDocumentPosition(sendBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("OCV5-992 Composer + 全能上下文菜单 / 网站模式 / 运行中默认发送策略", () => {
  function openPlusMenu() {
    const plusBtn = screen.getByRole("button", { name: "更多选项" });
    fireEvent.pointerDown(plusBtn, { button: 0, pointerType: "mouse" });
    fireEvent.click(plusBtn);
  }

  test("「+」菜单支持懒拉技能 / 最近任务 / 资料库文件挂载胶囊，发送时自动拼入明确上下文", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes("/api/skills")) {
        return {
          ok: true,
          json: async () => ({
            skills: [{ name: "web-design", description: "现代网站设计与构建" }],
          }),
        } as Response;
      }
      if (String(url).includes("/api/project-assets")) {
        return {
          ok: true,
          json: async () => ({
            assets: [
              {
                id: "asset-1",
                name: "Q4-report.pdf",
                url: "/api/media/q4.pdf",
                source: "upload",
                sizeBytes: 2048,
              },
            ],
          }),
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    const onSend = vi.fn();
    render(
      <ToastProvider>
        <Composer
          onSend={onSend}
          onUpload={async () => ({ kind: "file", url: "/x" })}
          auth={{ Authorization: "Bearer tok" }}
          recentSessions={[
            { id: "sess-1", title: "竞品分析报告", updatedAt: Date.now() - 120_000 },
          ]}
        />
      </ToastProvider>,
    );

    // 1) 选择技能（同时验证 + 菜单已移除重复「本地文件」入口，唯一上传入口在底栏回形针）
    openPlusMenu();
    expect(screen.queryByTestId("composer-menu-local-files")).toBeNull();
    expect(screen.queryByText("本地文件")).toBeNull();
    expect(screen.getByTitle("添加附件")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("composer-menu-skills"));
    const skillOpt = await screen.findByTestId("composer-skill-option-web-design");
    fireEvent.click(skillOpt);
    expect(screen.getByTestId("composer-skill-chip-web-design")).toBeInTheDocument();

    // 2) 选择最近任务
    openPlusMenu();
    fireEvent.click(screen.getByTestId("composer-menu-recent-tasks"));
    const taskOpt = await screen.findByTestId("composer-task-option-sess-1");
    fireEvent.click(taskOpt);
    expect(screen.getByTestId("composer-task-chip-sess-1")).toBeInTheDocument();

    // 3) 选择资料库文件
    openPlusMenu();
    fireEvent.click(screen.getByTestId("composer-menu-library"));
    const libOpt = await screen.findByTestId("composer-library-option-asset-1");
    fireEvent.click(libOpt);
    expect(screen.getByTestId("composer-library-chip-asset-1")).toBeInTheDocument();

    // 4) 开启网站构建模式，验证迁入顶部通用托盘且底栏无旧胶囊
    openPlusMenu();
    fireEvent.click(screen.getByTestId("composer-menu-website-mode"));
    const websiteTray = screen.getByTestId("composer-website-mode-tray");
    expect(screen.getByTestId("composer-tray-header")).toContainElement(websiteTray);
    expect(websiteTray).toHaveTextContent("网站构建模式");
    expect(websiteTray).toHaveTextContent("说说需求，或发一张参考图");
    expect(screen.queryByTestId("composer-website-mode-pill")).toBeNull();
    expect(screen.getByLabelText("消息输入框")).toHaveAttribute("placeholder", WEBSITE_MODE_PLACEHOLDER);

    // 5) 发送后附带清晰上下文提示并清空已挂载胶囊
    fireEvent.change(screen.getByLabelText("消息输入框"), { target: { value: "生成一个产品落地页" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    const sentText = onSend.mock.calls[0]?.[0] as string;
    expect(sentText.split("\n")[0]).toBe("[网站构建模式]");
    expect(sentText).toContain("[使用技能] /web-design");
    expect(sentText).toContain("[引用最近任务] 《竞品分析报告》(id:sess-1)");
    expect(sentText).toContain("[引用资料库文件] Q4-report.pdf (/api/media/q4.pdf)");
    expect(sentText).toContain("生成一个产品落地页");
    expect(screen.queryByTestId("composer-context-chips")).toBeNull();

    // 6) 点托盘关闭按钮退出网站构建模式，无其他条目时托盘整体隐藏
    fireEvent.click(screen.getByRole("button", { name: "关闭网站构建模式" }));
    expect(screen.queryByTestId("composer-website-mode-tray")).toBeNull();
    expect(screen.queryByTestId("composer-tray-header")).toBeNull();
  });

  test("OCV5-1077: 通过「+」菜单挂载插件胶囊发送并在发送后清空，同时支持原地切换专家", async () => {
    const onSend = vi.fn();
    const onSelectExpert = vi.fn();
    render(
      <ToastProvider>
        <Composer
          onSend={onSend}
          activePlugins={[
            { id: "mcp:ths", name: "同花顺行情", kind: "mcp", status: "active", toolCount: 8 },
            { id: "connector:weibo", name: "微博", kind: "connector", status: "active", toolCount: 4 },
          ]}
          knownAgents={[
            { id: "main", name: "全能助手", description: "默认全能助手", isDefault: true, ready: true },
            { id: "research-assistant", name: "科研助手", description: "文献检索与论文写作", ready: true },
          ]}
          currentAgentId="main"
          onSelectExpert={onSelectExpert}
        />
      </ToastProvider>,
    );

    // 1) 挂载两个插件并移除其中一个
    openPlusMenu();
    fireEvent.click(screen.getByTestId("composer-menu-plugins"));
    fireEvent.click(screen.getByTestId("composer-active-plugin-mcp:ths"));
    expect(screen.getByTestId("composer-plugin-chip-mcp:ths")).toHaveTextContent("同花顺行情");

    openPlusMenu();
    fireEvent.click(screen.getByTestId("composer-menu-plugins"));
    fireEvent.click(screen.getByTestId("composer-active-plugin-connector:weibo"));
    expect(screen.getByTestId("composer-plugin-chip-connector:weibo")).toHaveTextContent("微博");

    fireEvent.click(screen.getByRole("button", { name: "移除插件 微博" }));
    expect(screen.queryByTestId("composer-plugin-chip-connector:weibo")).toBeNull();

    // 2) 通过「使用专家」选择科研助手
    openPlusMenu();
    fireEvent.click(screen.getByTestId("composer-menu-experts"));
    fireEvent.click(await screen.findByTestId("composer-expert-option-research-assistant"));
    expect(onSelectExpert).toHaveBeenCalledTimes(1);
    expect(onSelectExpert).toHaveBeenCalledWith(expect.objectContaining({ id: "research-assistant" }));

    // 3) 发送消息，附带 [使用插件] 提示并自动清空插件胶囊
    fireEvent.change(screen.getByLabelText("消息输入框"), { target: { value: "查一下今日沪深300走势" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    const sent = onSend.mock.calls[0]?.[0] as string;
    expect(sent).toContain("[使用插件] 同花顺行情 (MCP)");
    expect(sent).toContain("查一下今日沪深300走势");
    expect(screen.queryByTestId("composer-plugin-chip-mcp:ths")).toBeNull();
  });

  test("OCV5-998: 运行中回车按 sendKey 规则入队发送并切回停止，顶栏不渲染多余策略菜单", () => {
    const onSend = vi.fn();
    const onStop = vi.fn();
    render(
      <ToastProvider>
        <Composer busy onSend={onSend} onStop={onStop} sendKey="mod-enter" />
      </ToastProvider>,
    );

    expect(screen.queryByTestId("composer-running-send-mode")).toBeNull();
    expect(screen.queryByTestId("composer-running-send-btn")).toBeNull();

    const textarea = screen.getByLabelText("消息输入框");
    fireEvent.change(textarea, { target: { value: "补充约束" } });
    // mod-enter 模式下普通 Enter 不发送
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();

    // ⌘+Enter 入队发送
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    expect(onSend).toHaveBeenCalledWith("补充约束", undefined, undefined);
    expect(onStop).not.toHaveBeenCalled();
    expect(screen.queryByTestId("composer-inline-stop-btn")).toBeNull();
    expect(screen.getByRole("button", { name: "停止" })).toBeInTheDocument();
  });
});

describe("OCV5-1044 通用输入托盘架构与可插拔功能条", () => {
  test("运行中无激活功能条目时托盘整体隐藏，仅渲染纯圆角 oc-composer-dock", () => {
    render(
      <ToastProvider>
        <Composer busy onSend={() => {}} onStop={() => {}} />
      </ToastProvider>,
    );

    const shell = screen.getByTestId("composer-shell");
    expect(shell.className).toContain("oc-composer-dock");
    expect(shell.className).not.toContain("oc-composer-tray");
    expect(screen.queryByTestId("composer-tray-header")).toBeNull();
    expect(screen.queryByTestId("composer-pulse-bar")).toBeNull();
  });

  test("外部 trayItems 渲染自定义功能条并支持按 id 覆盖内置条目", () => {
    const onAction = vi.fn();
    const onCustomDismiss = vi.fn();
    render(
      <ToastProvider>
        <Composer
          onSend={() => {}}
          websiteMode
          onToggleWebsiteMode={() => {}}
          trayItems={[
            {
              id: "swarm-mode",
              priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE,
              tone: "accent",
              label: "蜂群协作中",
              detail: "3 位成员协作中",
              action: { label: "打开看板", onClick: onAction, testId: "tray-swarm-board" },
            },
            {
              id: "website-mode",
              priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE - 5,
              tone: "info",
              label: "自定义站点模式",
              detail: "外部覆盖内置条目",
              onDismiss: onCustomDismiss,
              testId: "overridden-website-tray",
            },
          ]}
        />
      </ToastProvider>,
    );

    const shell = screen.getByTestId("composer-shell");
    expect(shell.className).toContain("oc-composer-tray");
    // 优先级更高的蜂群协作位于主行，覆盖后的 website-mode 折叠在叠卡中，顶部露出 1 道物理背卡边
    expect(screen.getByTestId("composer-tray-item-swarm-mode")).toHaveTextContent("蜂群协作中");
    expect(screen.getByTestId("composer-tray-peek-1")).toBeInTheDocument();
    expect(screen.getByTestId("composer-tray-stacked-preview")).toHaveTextContent("自定义站点模式");
    fireEvent.click(screen.getByTestId("tray-swarm-board"));
    expect(onAction).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("composer-tray-overflow-toggle"));
    expect(screen.queryByTestId("composer-tray-peek-1")).toBeNull();
    expect(screen.queryByTestId("composer-website-mode-tray")).toBeNull();
    const overridden = screen.getByTestId("overridden-website-tray");
    expect(overridden).toHaveTextContent("自定义站点模式");
    fireEvent.click(screen.getByRole("button", { name: "关闭 自定义站点模式" }));
    expect(onCustomDismiss).toHaveBeenCalledTimes(1);
  });

  test("OCV5-1111: 同时开启 3 项托盘时最多露出 2 道渐窄背卡边，展开后背卡收起、收起后恢复", () => {
    render(
      <ToastProvider>
        <Composer
          onSend={() => {}}
          websiteMode
          trayItems={[
            {
              id: "swarm-mode",
              priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE,
              tone: "accent",
              label: "蜂群模式",
              detail: "多成员并行协作",
            },
            {
              id: "plan-mode",
              priority: COMPOSER_TRAY_PRIORITY.GOAL,
              tone: "info",
              label: "计划模式",
              detail: "先规划后执行",
            },
          ]}
        />
      </ToastProvider>,
    );

    expect(screen.getByTestId("composer-tray-peek-1")).toBeInTheDocument();
    expect(screen.getByTestId("composer-tray-peek-2")).toBeInTheDocument();
    expect(screen.getByTestId("composer-tray-stack-count")).toHaveTextContent("3");
    expect(screen.getByTestId("composer-tray-stacked-preview")).toHaveTextContent("网站构建模式 · 计划模式");

    fireEvent.click(screen.getByTestId("composer-tray-overflow-toggle"));
    expect(screen.queryByTestId("composer-tray-peek-1")).toBeNull();
    expect(screen.queryByTestId("composer-tray-peek-2")).toBeNull();
    expect(screen.getByTestId("composer-website-mode-tray")).toBeInTheDocument();
    expect(screen.getByTestId("composer-tray-item-plan-mode")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("composer-tray-overflow-toggle"));
    expect(screen.getByTestId("composer-tray-peek-1")).toBeInTheDocument();
    expect(screen.getByTestId("composer-tray-peek-2")).toBeInTheDocument();
  });

  test("网站构建模式迁入顶部托盘且底栏无旧 pill，关闭热区具备触屏与聚焦环样式", () => {
    const onToggleWebsiteMode = vi.fn();
    render(
      <ToastProvider>
        <Composer onSend={() => {}} websiteMode onToggleWebsiteMode={onToggleWebsiteMode} />
      </ToastProvider>,
    );

    expect(screen.queryByTestId("composer-website-mode-pill")).toBeNull();
    const tray = screen.getByTestId("composer-website-mode-tray");
    expect(screen.getByTestId("composer-tray-header")).toContainElement(tray);
    expect(tray).toHaveTextContent("网站构建模式");

    const closeBtn = screen.getByRole("button", { name: "关闭网站构建模式" });
    expect(closeBtn.className).toContain("[@media(hover:none)]:size-9");
    expect(closeBtn.className).toContain("focus-visible:ring-2");
    fireEvent.click(closeBtn);
    expect(onToggleWebsiteMode).toHaveBeenCalledTimes(1);
  });

  test("OCV5-1106: 斜杠建议保留 /swarm 且不再出现 /swarm-playbook，并通过「+ → 使用专家 → 专家团」原地选择专家团", async () => {
    const onSelectExpertTeam = vi.fn();
    render(
      <ToastProvider>
        <Composer
          onSend={() => {}}
          swarmSupported
          swarmMode
          knownAgents={[
            { id: "main", name: "全能助手", description: "默认助手", isDefault: true, ready: true },
            { id: "coding-assistant", name: "编程专家", description: "代码实现", ready: true },
            { id: "security-architect", name: "安全审计专家", description: "只读体检", ready: true },
          ]}
          currentAgentId="main"
          onSelectExpert={vi.fn()}
          onSelectExpertTeam={onSelectExpertTeam}
        />
      </ToastProvider>,
    );

    const ta = screen.getByLabelText("消息输入框");
    fireEvent.change(ta, { target: { value: "/swarm" } });
    const slashMenu = screen.getByTestId("composer-slash-menu");
    expect(slashMenu.querySelector('[data-slash-cmd="/swarm"]')).not.toBeNull();
    expect(slashMenu.querySelector('[data-slash-cmd="/swarm-playbook"]')).toBeNull();

    const plusBtn = screen.getByRole("button", { name: "更多选项" });
    fireEvent.pointerDown(plusBtn, { button: 0, pointerType: "mouse" });
    fireEvent.click(plusBtn);
    fireEvent.click(screen.getByTestId("composer-menu-experts"));
    fireEvent.click(await screen.findByTestId("composer-experts-tab-teams"));
    const engTeamOpt = await screen.findByTestId("composer-expert-team-option-team-engineering");
    expect(engTeamOpt).toHaveTextContent("并行开发与验收团");
    fireEvent.click(engTeamOpt);
    expect(onSelectExpertTeam).toHaveBeenCalledTimes(1);
    expect(onSelectExpertTeam).toHaveBeenCalledWith(
      expect.objectContaining({ id: "team-engineering" }),
      expect.objectContaining({ id: "coding-assistant" }),
    );
  });
});

describe("Composer 专家药丸（OCV5-1040 参考图 6）", () => {
  test("传入 activeExpert 时在输入框左上方渲染圆润专家药丸，支持点击切换与点击 × 切回默认助手", () => {
    const onClickExpertPill = vi.fn();
    const onClearExpert = vi.fn();
    const { rerender } = render(
      <ToastProvider>
        <Composer
          onSend={() => {}}
          activeExpert={{
            slug: "coding-assistant",
            name: "编程专家",
            avatarUrl: "/assets/experts/coding-assistant.webp",
          }}
          onClickExpertPill={onClickExpertPill}
          onClearExpert={onClearExpert}
        />
      </ToastProvider>,
    );

    const pill = screen.getByTestId("composer-expert-pill");
    expect(pill).toHaveTextContent("编程专家");

    const trigger = screen.getByTestId("composer-expert-pill-trigger");
    expect(trigger).toHaveAttribute("aria-label", "当前专家：编程专家，点击前往专家页切换");
    expect(trigger).toHaveAttribute("title", "当前专家：编程专家（点击前往专家页切换）");
    expect(trigger).toHaveAttribute("data-product-feature", "agents");
    fireEvent.click(trigger);
    expect(onClickExpertPill).toHaveBeenCalledTimes(1);
    expect(onClearExpert).not.toHaveBeenCalled();

    const clearBtn = screen.getByTestId("composer-expert-pill-clear");
    expect(clearBtn).toHaveAttribute("data-product-control");
    fireEvent.click(clearBtn);
    expect(onClearExpert).toHaveBeenCalledTimes(1);
    expect(onClickExpertPill).toHaveBeenCalledTimes(1);

    rerender(
      <ToastProvider>
        <Composer onSend={() => {}} activeExpert={null} />
      </ToastProvider>,
    );
    expect(screen.queryByTestId("composer-expert-pill")).toBeNull();
  });
});

describe("OCV5-1048 Composer 预填占位符自动选中", () => {
  test("selectPlaceholder=true 且含 [占位符] 时聚焦并精准选中占位符区间", () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
    try {
      const prompt = "定位并修复 [报错日志或接口路径] 的根因，给出最小改动方案并补单测验证。";
      const { rerender } = render(<Composer onSend={() => {}} />);
      const textarea = screen.getByLabelText("消息输入框") as HTMLTextAreaElement;

      rerender(
        <Composer
          onSend={() => {}}
          prefill={{ text: prompt, nonce: 101, selectPlaceholder: true }}
        />,
      );
      expect(textarea.value).toBe(prompt);

      act(() => {
        while (rafCallbacks.length > 0) rafCallbacks.shift()?.(0);
      });

      expect(document.activeElement).toBe(textarea);
      expect(prompt.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("[报错日志或接口路径]");
    } finally {
      rafSpy.mockRestore();
    }
  });

  test("selectPlaceholder=true 但无占位符时将光标置于文本末尾", () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
    try {
      const plain = "帮我梳理本周工作进展与待办";
      const { rerender } = render(<Composer onSend={() => {}} />);
      const textarea = screen.getByLabelText("消息输入框") as HTMLTextAreaElement;

      rerender(
        <Composer
          onSend={() => {}}
          prefill={{ text: plain, nonce: 102, selectPlaceholder: true }}
        />,
      );
      expect(textarea.value).toBe(plain);
      textarea.setSelectionRange(0, 0);

      act(() => {
        while (rafCallbacks.length > 0) rafCallbacks.shift()?.(0);
      });

      expect(document.activeElement).toBe(textarea);
      expect(textarea.selectionStart).toBe(plain.length);
      expect(textarea.selectionEnd).toBe(plain.length);
    } finally {
      rafSpy.mockRestore();
    }
  });

  test("OCV5-1108 / OCV5-1095: 375px 窄屏触控态下 composer-tool-row 严格单行不折行，右侧动作区 flex-1 min-w-0 收缩模型名且运行中含 inline-stop 也不裁切发送键", () => {
    render(
      <Composer
        onSend={() => {}}
        onUpload={async () => ({ kind: "file", url: "/x" })}
        busy
        onStop={vi.fn()}
        modelSlot={<button type="button" data-testid="fake-model-trigger">Gemini 4 Neon</button>}
      />,
    );
    const textarea = screen.getByLabelText("消息输入框");
    fireEvent.change(textarea, { target: { value: "运行中追加一句" } });

    const toolRow = screen.getByTestId("composer-tool-row");
    const slot = screen.getByTestId("composer-model-slot");
    const plusBtn = screen.getByRole("button", { name: "更多选项" });
    const attachBtn = screen.getByRole("button", { name: "添加附件" });
    const voiceBtn = screen.getByRole("button", { name: "语音输入" });
    const inlineStop = screen.getByTestId("composer-inline-stop-btn");
    const sendBtn = screen.getByRole("button", { name: "发送" });
    const actionsBar = slot.parentElement!;

    expect(toolRow).toHaveClass("min-w-0", "flex-nowrap");
    expect(toolRow).toHaveClass("oc-composer-tools");
    expect(toolRow).not.toHaveClass("flex-wrap");
    expect(actionsBar).toHaveClass("max-w-full", "min-w-0", "flex-1", "justify-end");
    expect(actionsBar).toContainElement(slot);
    expect(actionsBar).toContainElement(inlineStop);
    expect(actionsBar).toContainElement(sendBtn);
    for (const btn of [plusBtn, attachBtn, voiceBtn, inlineStop, sendBtn]) {
      expect(btn).toHaveClass("oc-mobile-target", "[@media(hover:none)]:size-11");
      expect(btn.className).not.toContain("before:-inset-1");
    }
  });
});
