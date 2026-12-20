import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChangelog } from "../hooks/useChangelog";
import { api, type ChangelogResponse } from "../lib/api";
import { ChangelogDialog } from "./ChangelogDialog";

const SAMPLE_CHANGELOG: ChangelogResponse = {
  schemaVersion: 2,
  currentVersion: "1.0.0.2",
  releases: [
    {
      version: "1.0.0.2",
      date: "2026-12-06",
      title: "更新日志与体验焕新",
      summary: "带来图文并茂的版本日志，随时了解从简的新变化。",
      channel: "preview",
      cover: {
        src: "/changelog/v1-cover.png",
        alt: "更新日志总览图",
        caption: "全新版本日志弹窗预览",
      },
      highlights: [
        {
          tag: "feature",
          title: "图文更新日志",
          description: "支持封面图、结构化亮点与点击放大预览。",
          tip: "在左下角账号菜单点击「更新日志」随时查看。",
          image: {
            src: "/changelog/v1-highlight.png",
            alt: "亮点配图示例",
            caption: "点击即可进入大图灯箱",
          },
        },
        {
          tag: "improvement",
          title: "更轻快的登录流程",
          description: "移除不必要的探测请求，首屏进入更迅速。",
        },
      ],
    },
    {
      version: "1.0.0.1",
      date: "2026-11-28",
      title: "稳定性修复与基础升级",
      items: ["修复多账号切换时偶发的缓存串味问题", "优化移动端侧栏抽屉滚动手感"],
    },
  ],
};

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function flushRadixTimers() {
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, 20));
  });
}

function realClick(target: Element) {
  const PointerCtor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
  target.dispatchEvent(
    new PointerCtor("pointerdown", { bubbles: true, cancelable: true, button: 0 }),
  );
  target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  target.dispatchEvent(
    new PointerCtor("pointerup", { bubbles: true, cancelable: true, button: 0 }),
  );
  target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
  target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
}

describe("ChangelogDialog", () => {
  it("完整渲染图文版本、版本号、中文日期、抢先体验标签、亮点小贴士与旧版 items 兼容列表", () => {
    render(
      <ChangelogDialog
        open
        onOpenChange={() => {}}
        data={SAMPLE_CHANGELOG}
      />,
    );

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByTestId("changelog-current-version")).toHaveTextContent("v1.0.0.2");
    expect(screen.getByText("看看从简最近为你带来了哪些新变化")).toBeInTheDocument();
    expect(screen.getByText("2026年12月6日")).toBeInTheDocument();
    expect(screen.getByText("抢先体验")).toBeInTheDocument();
    expect(screen.getByText("更新日志与体验焕新")).toBeInTheDocument();
    expect(screen.getByText("全新版本日志弹窗预览")).toBeInTheDocument();
    expect(screen.getByText("图文更新日志")).toBeInTheDocument();
    expect(screen.getByText(/在左下角账号菜单点击「更新日志」随时查看/)).toBeInTheDocument();

    // 旧版仅 items[] 的版本兼容渲染
    const legacyRelease = screen.getByTestId("changelog-release-1.0.0.1");
    expect(within(legacyRelease).getByText("2026年11月28日")).toBeInTheDocument();
    expect(within(legacyRelease).getByText("修复多账号切换时偶发的缓存串味问题")).toBeInTheDocument();
    expect(within(legacyRelease).getByText("优化移动端侧栏抽屉滚动手感")).toBeInTheDocument();
  });

  it("支持按类别筛选并在筛选结果为空时提供一键重置", () => {
    render(
      <ChangelogDialog
        open
        onOpenChange={() => {}}
        data={SAMPLE_CHANGELOG}
      />,
    );

    const filterGroup = screen.getByRole("group", { name: "按类别筛选更新内容" });

    // 切到「体验优化」
    fireEvent.click(within(filterGroup).getByRole("button", { name: /体验优化/ }));
    expect(screen.getByText("更轻快的登录流程")).toBeInTheDocument();
    expect(screen.queryByText("图文更新日志")).toBeNull();
    expect(screen.queryByTestId("changelog-release-1.0.0.1")).toBeNull();

    // 切到「问题修复」（样本中没有 fix 条目）→ 温和空态
    fireEvent.click(within(filterGroup).getByRole("button", { name: /问题修复/ }));
    expect(screen.getByTestId("changelog-filter-empty")).toBeInTheDocument();

    // 点「查看全部更新」恢复
    fireEvent.click(screen.getByRole("button", { name: "查看全部更新" }));
    expect(screen.getByText("图文更新日志")).toBeInTheDocument();
    expect(screen.getByTestId("changelog-release-1.0.0.1")).toBeInTheDocument();
  });

  it("点击配图打开大图灯箱，显式恢复 pointer-events 且关闭灯箱不级联关闭外层弹窗（OCV5-1091）", async () => {
    const onOpenChange = vi.fn();
    render(
      <ChangelogDialog
        open
        onOpenChange={onOpenChange}
        data={SAMPLE_CHANGELOG}
      />,
    );
    await flushRadixTimers();

    // 打开封面图灯箱：底层 Modal 给 body 施加 pointer-events: none，顶层灯箱与遮罩必须显式 pointer-events: auto
    // 且采用全视口 inset-0 布局（禁止 left-1/2 + w-fit 导致 50vw 缩图，OCV5-1094）
    fireEvent.click(screen.getByRole("button", { name: "放大查看：更新日志总览图" }));
    await flushRadixTimers();
    const lightbox = screen.getByTestId("changelog-lightbox");
    const overlay = screen.getByTestId("changelog-lightbox-overlay");
    expect(lightbox).toBeInTheDocument();
    expect(lightbox.className).toContain("inset-0");
    expect(lightbox.className).not.toContain("w-fit");
    expect(lightbox.className).not.toContain("left-1/2");
    expect(document.body.style.pointerEvents).toBe("none");
    expect(lightbox.style.pointerEvents).toBe("auto");
    expect(overlay.style.pointerEvents).toBe("auto");
    expect(within(lightbox).getByAltText("更新日志总览图")).toHaveAttribute(
      "src",
      "/changelog/v1-cover.png",
    );
    expect(within(lightbox).getByText("全新版本日志弹窗预览")).toBeInTheDocument();

    // 点击图片本身不会误关灯箱
    realClick(within(lightbox).getByAltText("更新日志总览图"));
    await flushRadixTimers();
    expect(screen.getByTestId("changelog-lightbox")).toBeInTheDocument();

    // 第一次 Escape 只关闭灯箱，不触发外层关闭
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    await flushRadixTimers();
    expect(screen.queryByTestId("changelog-lightbox")).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();

    // 再次打开亮点配图灯箱，按真实浏览器事件序列点击关闭按钮只关灯箱，不级联关外层弹窗
    fireEvent.click(screen.getByRole("button", { name: "放大查看：亮点配图示例" }));
    await flushRadixTimers();
    expect(screen.getByTestId("changelog-lightbox")).toBeInTheDocument();
    realClick(screen.getByRole("button", { name: "关闭大图预览" }));
    await flushRadixTimers();
    expect(screen.queryByTestId("changelog-lightbox")).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();

    // 再次打开后点击画布暗色空白处（全视口舞台背景）只关灯箱，不级联关外层弹窗
    fireEvent.click(screen.getByRole("button", { name: "放大查看：亮点配图示例" }));
    await flushRadixTimers();
    realClick(screen.getByTestId("changelog-lightbox-stage"));
    await flushRadixTimers();
    expect(screen.queryByTestId("changelog-lightbox")).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();

    // 再次打开后按真实浏览器事件序列点击遮罩只关灯箱，不级联关外层弹窗
    fireEvent.click(screen.getByRole("button", { name: "放大查看：亮点配图示例" }));
    await flushRadixTimers();
    realClick(screen.getByTestId("changelog-lightbox-overlay"));
    await flushRadixTimers();
    expect(screen.queryByTestId("changelog-lightbox")).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();

    // 灯箱已关闭时立刻按 Escape 即可关闭外层弹窗
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    await flushRadixTimers();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("大图灯箱支持工具栏按钮、双击图片与快捷键（+/-/0）缩放并还原（OCV5-1094）", async () => {
    render(
      <ChangelogDialog
        open
        onOpenChange={() => {}}
        data={SAMPLE_CHANGELOG}
      />,
    );
    await flushRadixTimers();

    fireEvent.click(screen.getByRole("button", { name: "放大查看：更新日志总览图" }));
    await flushRadixTimers();

    const lightbox = screen.getByTestId("changelog-lightbox");
    const zoomPill = screen.getByTestId("changelog-lightbox-zoom-pill");
    const zoomInBtn = screen.getByRole("button", { name: "放大图片" });
    const zoomOutBtn = screen.getByRole("button", { name: "缩小图片" });
    const img = within(lightbox).getByAltText("更新日志总览图");

    expect(zoomPill).toHaveTextContent("100%");
    expect(zoomOutBtn).toBeDisabled();
    expect(img.style.transform).toContain("scale(1)");

    // 点击「+」逐步放大
    fireEvent.click(zoomInBtn);
    expect(zoomPill).toHaveTextContent("175%");
    expect(zoomPill).toHaveTextContent("还原");
    expect(zoomOutBtn).not.toBeDisabled();
    expect(img.style.transform).toContain("scale(1.75)");

    // 点击百分比胶囊一键还原 100%
    fireEvent.click(zoomPill);
    expect(zoomPill).toHaveTextContent("100%");
    expect(img.style.transform).toContain("scale(1)");

    // 双击图片放大至 200%，再双击还原
    fireEvent.doubleClick(img);
    expect(zoomPill).toHaveTextContent("200%");
    expect(img.style.transform).toContain("scale(2)");
    fireEvent.doubleClick(img);
    expect(zoomPill).toHaveTextContent("100%");

    // 快捷键 + / - / 0
    fireEvent.keyDown(lightbox, { key: "+" });
    expect(zoomPill).toHaveTextContent("175%");
    fireEvent.keyDown(lightbox, { key: "0" });
    expect(zoomPill).toHaveTextContent("100%");
  });

  it("封面图或亮点配图加载失败时优雅隐藏，不留裂图图标", () => {
    render(
      <ChangelogDialog
        open
        onOpenChange={() => {}}
        data={SAMPLE_CHANGELOG}
      />,
    );

    const coverImg = screen.getByAltText("更新日志总览图");
    fireEvent.error(coverImg);
    expect(screen.queryByAltText("更新日志总览图")).toBeNull();

    const highlightImg = screen.getByAltText("亮点配图示例");
    fireEvent.error(highlightImg);
    expect(screen.queryByAltText("亮点配图示例")).toBeNull();
  });

  it("支持加载骨架屏、错误重试态与空态", () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <ChangelogDialog open onOpenChange={() => {}} data={null} loading />,
    );
    expect(screen.getByTestId("changelog-loading")).toBeInTheDocument();

    rerender(
      <ChangelogDialog
        open
        onOpenChange={() => {}}
        data={null}
        error="网络连接超时"
        onRetry={onRetry}
      />,
    );
    expect(screen.getByText("暂时无法加载更新日志")).toBeInTheDocument();
    expect(screen.getByText("网络连接超时")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <ChangelogDialog
        open
        onOpenChange={() => {}}
        data={SAMPLE_CHANGELOG}
        error="网络连接超时"
        onRetry={onRetry}
      />,
    );
    expect(screen.getByText("刷新失败，以下是上次加载的更新日志")).toBeInTheDocument();
    expect(screen.getByText("更新日志与体验焕新")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledTimes(2);

    rerender(
      <ChangelogDialog
        open
        onOpenChange={() => {}}
        data={{ schemaVersion: 2, currentVersion: "", releases: [] }}
      />,
    );
    expect(screen.getByTestId("changelog-empty")).toBeInTheDocument();
    expect(screen.getByText("暂无更新记录")).toBeInTheDocument();
  });
});

describe("useChangelog", () => {
  const previous: ChangelogResponse = {
    ...SAMPLE_CHANGELOG,
    currentVersion: "1.0.0.1",
    releases: SAMPLE_CHANGELOG.releases.slice(1),
  };

  it("长开页面打开日志时重新校验，打开期间读到的新版才记为已读", async () => {
    const get = vi.spyOn(api, "getChangelog")
      .mockResolvedValueOnce(previous)
      .mockResolvedValue(SAMPLE_CHANGELOG);
    const { result, rerender } = renderHook(
      (open: boolean) => useChangelog({ open, userId: "reader" }),
      { initialProps: false },
    );
    await waitFor(() => expect(result.current.latestVersion).toBe("1.0.0.1"));
    expect(result.current.hasUnread).toBe(true);
    rerender(true);
    await waitFor(() => expect(result.current.latestVersion).toBe("1.0.0.2"));
    expect(result.current.hasUnread).toBe(false);
    expect(localStorage.getItem("oc_changelog_seen_v2_reader")).toBe("1.0.0.2");
    rerender(false);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("返回前台与账号菜单共用刷新冷却和在途请求，关闭后返回的新版保持未读", async () => {
    let finish!: (value: ChangelogResponse) => void;
    const pending = new Promise<ChangelogResponse>((resolve) => { finish = resolve; });
    const get = vi.spyOn(api, "getChangelog")
      .mockResolvedValueOnce(previous)
      .mockReturnValue(pending);
    const { result, rerender, unmount } = renderHook(
      (open: boolean) => useChangelog({ open, userId: "reader" }),
      { initialProps: false },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.refreshIfStale());
    expect(get).toHaveBeenCalledTimes(1);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(get).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue("visible");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(get).toHaveBeenCalledTimes(2);
    act(() => result.current.refreshIfStale());
    rerender(true);
    rerender(false);
    expect(get).toHaveBeenCalledTimes(2);
    await act(async () => finish(SAMPLE_CHANGELOG));
    expect(result.current.hasUnread).toBe(true);
    expect(localStorage.getItem("oc_changelog_seen_v2_reader")).toBe("1.0.0.1");
    unmount();
    clock.mockReturnValue(now + 125_000);
    fireEvent.focus(window);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("真实请求要求浏览器重新校验缓存，停用后取消请求且旧响应不能覆盖新结果", async () => {
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(Response.json(SAMPLE_CHANGELOG));
    const { result, rerender } = renderHook(
      (enabled: boolean) => useChangelog({ enabled }),
      { initialProps: true },
    );
    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(
      "/api/public/changelog",
      expect.objectContaining({ cache: "no-cache" }),
    ));
    const signal = fetcher.mock.calls[0]?.[1]?.signal;
    rerender(false);
    expect(signal?.aborted).toBe(true);
    rerender(true);
    await waitFor(() => expect(result.current.latestVersion).toBe("1.0.0.2"));
    await act(async () => finish(Response.json(previous)));
    expect(result.current.latestVersion).toBe("1.0.0.2");
  });

  it("后台刷新失败保留旧内容，重试成功后更新未读提示", async () => {
    vi.spyOn(api, "getChangelog")
      .mockResolvedValueOnce(previous)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(SAMPLE_CHANGELOG);
    const { result } = renderHook(() => useChangelog({ userId: "reader" }));
    await waitFor(() => expect(result.current.latestVersion).toBe("1.0.0.1"));
    act(() => result.current.markSeen());
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(result.current.data).toEqual(previous);
    await act(async () => result.current.reload());
    expect(result.current.error).toBeNull();
    expect(result.current.latestVersion).toBe("1.0.0.2");
    expect(result.current.hasUnread).toBe(true);
  });

  it("按 userId 隔离已读记录，切换账号互不污染，markSeen 清除未读提示", async () => {
    const spy = vi.spyOn(api, "getChangelog").mockResolvedValue(SAMPLE_CHANGELOG);

    const { result, rerender } = renderHook(
      ({ userId }: { userId: string | null }) => useChangelog({ demo: false, userId }),
      { initialProps: { userId: "user-a" as string | null } },
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.current.latestVersion).toBe("1.0.0.2");
    expect(result.current.hasUnread).toBe(true);

    act(() => {
      result.current.markSeen();
    });
    expect(result.current.hasUnread).toBe(false);
    expect(window.localStorage.getItem("oc_changelog_seen_v2_user-a")).toBe("1.0.0.2");

    // 切换到 user-b，未读态独立不受 user-a 影响
    rerender({ userId: "user-b" });
    expect(result.current.hasUnread).toBe(true);
    expect(window.localStorage.getItem("oc_changelog_seen_v2_user-b")).toBeNull();
  });

  it("demo 模式不请求后端接口且提供优雅示例", () => {
    const spy = vi.spyOn(api, "getChangelog");
    const { result } = renderHook(() => useChangelog({ demo: true, userId: null }));
    expect(spy).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(false);
    expect(result.current.data?.releases.length).toBeGreaterThan(0);
  });
});
