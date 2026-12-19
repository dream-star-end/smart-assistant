import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { useComposerBuildMode } from "./useComposerBuildMode";

const preview = vi.hoisted(() => ({ imports: [] as string[], mount: vi.fn() }));
vi.mock("../ContainerWebPreview", () => {
  preview.imports.push("website");
  return { ContainerWebPreview: preview.mount };
});
vi.mock("./AppLivePreview", () => {
  preview.imports.push("app");
  return { AppLivePreview: preview.mount };
});

test("只在选择后预加载对应预览组件，不挂载、不发起会话或设备访问", async () => {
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
