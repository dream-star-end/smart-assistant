import "@testing-library/jest-dom/vitest";
import type { CodexNativePlugin } from "@openclaude/protocol";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { codexNativeApi } from "../../../lib/api/codexNativeApi";
import { createMemoryAuthSession } from "../../../lib/authSession";
import { ToastProvider, TooltipProvider } from "../../ui";
import { StoreSkillPlugin } from "./StoreSkillPlugin";
import { mergePluginStoreItems } from "./nativeStoreItems";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mount(name: string, patch: Partial<CodexNativePlugin> = {}, skillEnabled = true) {
  const auth = createMemoryAuthSession(() => {}, "test");
  const plugin: CodexNativePlugin = {
    name, title: "Fixture", description: "Fixture", category: "Creativity", version: "1",
    installedVersion: "1", installed: true, enabled: true, hasSkills: true,
    hasApps: false, hasMcp: false, blocked: null, source: "clarvy-studio", studioReady: true,
    ...patch,
  };
  const [item] = mergePluginStoreItems([], [plugin]);
  if (!("nativePlugin" in item)) throw Error("missing native listing");
  vi.spyOn(codexNativeApi, "read").mockResolvedValue({
    plugin, revision: "1", apps: [], mcpServers: [],
    skills: [{ name: `${name}:index`, enabled: skillEnabled, toggleable: true, explicitOnly: false,
      scope: "plugin", description: "", id: "skill" }],
  });
  const changes = {
    busy: false, busyKey: null, revision: 0, confirmation: null, issue: null,
    change: vi.fn(), review: vi.fn(), refresh: vi.fn(), clearIssue: vi.fn(),
  };
  const draft = vi.fn();
  render(
    <ToastProvider><TooltipProvider>
      <StoreSkillPlugin auth={auth} item={item} changes={changes} onBack={vi.fn()} onAskInChat={draft} />
    </TooltipProvider></ToastProvider>,
  );
  return { draft, changes, item };
}

test.each([
  ["product-design", "产品设计", "旅行预订", "目的地"],
  ["creative-production", "创意画板", "咖啡海报", "咖啡市集"],
  ["data-analytics", "数据分析", "销售趋势", "回落月份"],
  ["clarvy-svg-3d", "矢量与三维设计", "山海图标", "可编辑 SVG"],
])("%s：实时技能可用才展示三项作品，点击只填写中文草稿", async (name, label, example, phrase) => {
  const { draft, changes, item } = mount(name);
  expect(item.label).toBe(label);
  expect(item.meta.developer).toBe("从简 · 本地技能包");
  const section = await screen.findByRole("region", { name: "试试这样问我" });
  const cards = within(section).getAllByRole("button");
  expect(cards).toHaveLength(3);
  expect(cards[0]).toHaveTextContent(example);
  expect(draft).not.toHaveBeenCalled();
  for (const card of cards) {
    expect(card.querySelector("svg[viewBox='0 0 144 84']")).toBeInTheDocument();
    fireEvent.click(card);
  }
  const prompts = draft.mock.calls.map(([text]) => text);
  expect(prompts).toHaveLength(3);
  expect(new Set(prompts).size).toBe(3);
  expect(prompts[0]).toContain(phrase);
  for (const prompt of prompts) expect(prompt.startsWith(`@${label} `)).toBe(true);
  expect(changes.change).not.toHaveBeenCalled();
  expect(changes.review).not.toHaveBeenCalled();
});

test.each([
  ["插件停用", { enabled: false }, true],
  ["技能停用", {}, false],
  ["状态未知", { studioReady: undefined }, true],
  ["缺少运行条件", { studioReady: false }, true],
  ["不可使用", { blocked: "仅可管理" }, true],
] as const)("%s：不提供试用入口", async (_, patch, skillEnabled) => {
  mount("product-design", patch, skillEnabled);
  await screen.findByRole("button", { name: "卸载插件" });
  expect(screen.queryByTestId("plugin-store-prompts")).toBeNull();
  expect(screen.queryByRole("button", { name: "去使用" })).toBeNull();
});

test("同名但不同源的插件不继承本地文案和示例", async () => {
  const { item } = mount("product-design", { source: undefined });
  await screen.findByRole("button", { name: "去使用" });
  expect(item.label).toBe("Fixture");
  expect(screen.queryByTestId("plugin-store-prompts")).toBeNull();
});
