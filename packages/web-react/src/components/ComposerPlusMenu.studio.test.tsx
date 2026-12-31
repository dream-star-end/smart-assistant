import "@testing-library/jest-dom/vitest";
import type { CodexNativeCatalog, CodexNativePlugin } from "@openclaude/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { codexNativeApi } from "../lib/api/codexNativeApi";
import { createMemoryAuthSession } from "../lib/authSession";
import { loadBeforeAll } from "../test/moduleLoad";
import { Composer } from "./Composer";
import { preloadComposerPlusMenuContent } from "./ComposerPlusMenu";

loadBeforeAll(() => preloadComposerPlusMenuContent());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const plugin: CodexNativePlugin = {
  name: "product-design", source: "clarvy-studio", studioReady: true,
  title: "Source label", description: "", category: "", version: "1", installedVersion: "1",
  installed: true, enabled: true, hasSkills: true, hasApps: false, hasMcp: false, blocked: null,
};
const catalog: CodexNativeCatalog = { plugins: [plugin], skills: [], skillErrors: 0 };
function openPlus() {
  fireEvent.keyDown(screen.getByRole("button", { name: "更多选项" }), { key: "ArrowDown" });
  return screen.getByTestId("composer-menu-plugins");
}

test("只在插件子菜单查可用性与目录，已启用创意入口沿用本轮挂载，不预填、不自动发送", async () => {
  const auth = createMemoryAuthSession(() => {}, "mock");
  const onSend = vi.fn();
  const read = vi.spyOn(codexNativeApi, "read")
    .mockResolvedValueOnce({ enabled: true })
    .mockResolvedValueOnce({
      ...catalog,
      plugins: ["product-design", "creative-production", "data-analytics", "clarvy-svg-3d"]
        .map((name) => ({ ...plugin, name })),
    });
  render(<Composer studioEligible auth={auth} onSend={onSend} />);
  const input = screen.getByLabelText("消息输入框");
  fireEvent.change(input, { target: { value: "做一个交互原型" } });
  const menu = openPlus();
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(menu);
  const panel = screen.getByTestId("composer-menu-plugins-panel");
  expect(await screen.findByText("产品设计")).toBeVisible();
  for (const title of ["自动匹配", "数据分析", "创意画板", "矢量与三维设计"]) {
    expect(panel).toHaveTextContent(title);
  }
  const search = screen.getByPlaceholderText("搜索已启用插件…");
  fireEvent.change(search, { target: { value: "原型" } });
  expect(panel).not.toHaveTextContent("数据分析");
  expect(read.mock.calls.map((args) => args[2])).toEqual(["availability", "catalog"]);
  fireEvent.click(screen.getByTestId("composer-active-plugin-native:product-design"));
  expect(onSend).not.toHaveBeenCalled();
  expect(input).toHaveValue("做一个交互原型");
  expect(screen.getByTestId("composer-plugin-chip-native:product-design")).toHaveTextContent("产品设计");
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(onSend.mock.calls[0][0]).toContain("[使用插件] 产品设计 (插件)");
  expect(screen.queryByTestId("composer-plugin-chip-native:product-design")).toBeNull();
});

test("不展示同名其他来源、未知、已停用、失效或未安装的能力", async () => {
  const auth = createMemoryAuthSession(() => {}, "mock");
  vi.spyOn(codexNativeApi, "read").mockResolvedValueOnce({ enabled: true }).mockResolvedValueOnce({
    ...catalog, plugins: [
      { ...plugin, source: undefined },
      { ...plugin, name: "not-registered" },
      { ...plugin, name: "data-analytics", studioReady: false },
      { ...plugin, name: "creative-production", enabled: false },
      { ...plugin, name: "clarvy-svg-3d", installed: false },
    ],
  });
  render(<Composer studioEligible auth={auth} onSend={vi.fn()} />);
  fireEvent.click(openPlus());
  expect(await screen.findByText("暂无已启用插件")).toBeVisible();
  expect(screen.queryByTestId("composer-menu-active-plugins")).toBeNull();
});

test("非目标会话不探测，取消身份后晚到结果不会越过账号边界", async () => {
  const auth = createMemoryAuthSession(() => {}, "mock");
  let finish!: (data: CodexNativeCatalog) => void;
  const late = new Promise<CodexNativeCatalog>((resolve) => { finish = resolve; });
  const read = vi.spyOn(codexNativeApi, "read")
    .mockResolvedValueOnce({ enabled: true })
    .mockReturnValueOnce(late);
  const props = { auth, onSend: vi.fn() };
  const { rerender } = render(<Composer {...props} />);
  fireEvent.click(openPlus());
  expect(read).not.toHaveBeenCalled();
  rerender(<Composer {...props} studioEligible />);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  act(() => { auth.beginIdentity(); });
  await act(async () => { finish(catalog); });
  expect(read.mock.calls[1][1].aborted).toBe(true);
  expect(screen.queryByText("产品设计")).toBeNull();
});

test("挂载后切到不兼容的执行环境，不把本地插件提示发送过去", async () => {
  const auth = createMemoryAuthSession(() => {}, "mock");
  const props = { auth, onSend: vi.fn() };
  vi.spyOn(codexNativeApi, "read")
    .mockResolvedValueOnce({ enabled: true })
    .mockResolvedValueOnce(catalog);
  const { rerender } = render(<Composer {...props} studioEligible />);
  fireEvent.click(openPlus());
  fireEvent.click(await screen.findByTestId("composer-active-plugin-native:product-design"));
  expect(screen.getByTestId("composer-plugin-chip-native:product-design")).toBeVisible();
  rerender(<Composer {...props} studioEligible={false} />);
  expect(screen.queryByTestId("composer-plugin-chip-native:product-design")).toBeNull();
  fireEvent.change(screen.getByLabelText("消息输入框"), { target: { value: "检查原型" } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  expect(props.onSend.mock.calls[0][0]).toBe("检查原型");
});
