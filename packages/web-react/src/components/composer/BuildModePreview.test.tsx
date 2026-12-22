import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useComposerBuildMode } from "./useComposerBuildMode";

const preview = vi.hoisted(() => ({ imports: [] as string[], mount: vi.fn() }));
vi.mock("../ContainerWebPreview", () => {
  preview.imports.push("website");
  return { ContainerWebPreview: preview.mount };
});
vi.mock("./HarmonySimulator", () => {
  preview.imports.push("app");
  return { DeviceSimulator: preview.mount };
});

afterEach(() => {
  localStorage.clear();
  preview.imports.length = 0;
  preview.mount.mockReset();
});

test("只在选择后预加载对应预览组件（含 HarmonySimulator），不挂载、不发起会话或设备访问", async () => {
  const ref = { current: null };
  const hook = renderHook((assistant: boolean) => useComposerBuildMode("s1", assistant, ref), { initialProps: true });
  act(() => hook.result.current.toggleWebsite());
  hook.rerender(false);
  expect(preview.imports).toEqual([]);
  act(() => hook.result.current.toggleWebsite());
  await waitFor(() => expect(preview.imports).toEqual(["website"]));
  act(() => hook.result.current.toggleApp());
  await waitFor(() => expect(preview.imports).toEqual(["website", "app"]));
  expect(preview.mount).not.toHaveBeenCalled();
  hook.unmount();
});

test("历史消息回水自动激活应用模式，显式关闭后落盘 off 不再弹回", () => {
  const ref = { current: null };
  const history = [
    { role: "user", text: "[应用开发模式]\n\n做个记账应用" },
    { role: "assistant", text: "好的，开始创建项目" },
  ];
  const hook = renderHook(
    ({ owner }: { owner: string }) => useComposerBuildMode(owner, false, ref, undefined, undefined, history),
    { initialProps: { owner: "alice:s-history" } },
  );
  expect(hook.result.current.app).toBe(true);
  act(() => hook.result.current.toggleApp());
  expect(hook.result.current.app).toBe(false);
  hook.rerender({ owner: "alice:other" });
  hook.rerender({ owner: "alice:s-history" });
  expect(hook.result.current.app).toBe(false);
  hook.unmount();
});
