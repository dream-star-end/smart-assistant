import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as apiModule from "../lib/api";
import { api } from "../lib/api";
import { BRAND } from "../lib/brand";
import { PRODUCT_CAPABILITIES } from "../lib/productCapabilities";
import type { AuthSession } from "../lib/types";
import { createMemoryAuthSession } from "../lib/authSession";
import { appUpdate } from "../lib/appUpdate";
import { SettingsCenter, fetchServerBuild } from "./SettingsCenter";

vi.mock("./settings/AccountTab", () => ({ AccountTab: () => <div>账户页</div> }));
vi.mock("./settings/UsageTab", () => ({ UsageTab: () => <div>用量页</div> }));
const preferencesProps = vi.hoisted(() => vi.fn());
const hotkeysProps = vi.hoisted(() => vi.fn());
vi.mock("./settings/PreferencesTab", () => ({
  PreferencesTab: (props: unknown) => {
    preferencesProps(props);
    return <div>偏好页</div>;
  },
  BuiltinHotkeysTable: (props: unknown) => {
    hotkeysProps(props);
    return <div>快捷键页</div>;
  },
}));
const subscriptionDialogProps = vi.hoisted(() => vi.fn());
vi.mock("./settings/SubscriptionDialog", () => ({
  SubscriptionDialog: (props: { open: boolean; onClose: () => void }) => {
    subscriptionDialogProps(props);
    return props.open ? <div data-testid="mock-sub-dialog">模拟订阅弹窗</div> : null;
  },
}));
const apiAccessProps = vi.hoisted(() => vi.fn());
vi.mock("./settings/ApiAccessTab", () => ({
  ApiAccessTab: (props: unknown) => {
    apiAccessProps(props);
    return <div>API 接入页</div>;
  },
}));
const desktopDevicesProps = vi.hoisted(() => vi.fn());
vi.mock("./settings/DesktopDevicesSection", () => ({
  DesktopDevicesSection: (props: unknown) => {
    desktopDevicesProps(props);
    return <div data-testid="mock-desktop-devices">桌面设备与下载区</div>;
  },
}));
const memoryWorkspaceProps = vi.hoisted(() => vi.fn());
vi.mock("./manage/MemoryWorkspaceView", () => ({
  MemoryWorkspaceView: (props: unknown) => {
    memoryWorkspaceProps(props);
    return <div data-testid="mock-embedded-memory">内嵌记忆工作区</div>;
  },
}));

const auth: AuthSession = createMemoryAuthSession(() => {}, "token");

const base = {
  open: true as const,
  auth,
  user: { id: "u1", displayName: "用户", roles: ["user"] as string[], role: "user" as const },
  theme: "light" as const,
  onClose: () => {},
  onSetTheme: () => {},
};

const DEFAULT_PUBLIC_CONFIG = {
  turnstileSiteKey: "",
  turnstileBypass: true,
  requireEmailVerified: false,
  featureRemoteSsh: false,
  featureImage2: false,
  allowRegistration: true,
  featureDeveloperApiPublic: false,
};

beforeEach(() => {
  vi.spyOn(api, "getPublicConfig").mockResolvedValue(DEFAULT_PUBLIC_CONFIG);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  preferencesProps.mockClear();
  hotkeysProps.mockClear();
  apiAccessProps.mockClear();
  desktopDevicesProps.mockClear();
  memoryWorkspaceProps.mockClear();
  window.matchMedia = originalMatchMedia;
});

const originalMatchMedia = window.matchMedia;

function stubMd(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query.includes("768") ? matches : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

test("移动端默认进入原生全屏分组首页，可发现反馈分区并钻入真实反馈表单与返回", () => {
  render(<SettingsCenter {...base} />);

  const home = screen.getByTestId("settings-mobile-home");
  expect(home).toBeVisible();
  expect(home.firstElementChild).toHaveClass("max-w-lg", "sm:max-w-2xl");
  expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /快捷键/ })).not.toBeInTheDocument();
  expect(screen.getByTestId("settings-mobile-account-card")).toHaveTextContent("用户");
  expect(screen.getByText("常用设置")).toBeInTheDocument();
  expect(screen.getByText("开发与支持")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /通用/ })).toHaveTextContent("浅色");
  expect(screen.getByText("设置")).toHaveClass("text-title");
  const dialog = screen.getByRole("dialog", { name: "设置" });
  expect(dialog).not.toHaveClass("oc-center-dialog");
  expect(dialog).toHaveClass("w-full", "max-w-none");

  const feedbackRow = screen.getByRole("button", { name: /反馈/ });
  fireEvent.click(feedbackRow);

  expect(screen.getByTestId("settings-mobile-detail-title")).toHaveTextContent("反馈");
  expect(screen.getByRole("form", { name: "反馈表单" })).toBeInTheDocument();
  expect(screen.getByRole("group", { name: "反馈类型" })).toBeInTheDocument();
  expect(screen.getByLabelText("反馈内容")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "关闭" })).toHaveClass("[@media(hover:none)]:size-11");

  fireEvent.click(screen.getByRole("button", { name: "返回设置" }));
  expect(screen.getByTestId("settings-mobile-home")).toBeVisible();
});

test("聊天应用启用时通用页不再请求或显示独立的 QQ 绑定卡", async () => {
  vi.spyOn(apiModule, "getCachedPublicConfig").mockReturnValue({ ...DEFAULT_PUBLIC_CONFIG, featureChatApps: true });
  vi.spyOn(api, "getPreferences").mockResolvedValue({ prefs: {} });
  const legacy = vi.spyOn(api, "getQqBinding").mockResolvedValue({ available:true, bound:true });
  render(<SettingsCenter {...base} initialSection="preferences" />);
  expect(await screen.findByText("偏好页")).toBeInTheDocument();
  expect(legacy).not.toHaveBeenCalled();
  expect(screen.queryByText("QQ 对话与通知")).not.toBeInTheDocument();
});

test("移动端首页不预拉取偏好接口，钻入「通用」后才按需加载，且账户主卡可钻入账户页", async () => {
  const prefSpy = vi.spyOn(api, "getPreferences").mockResolvedValue({ prefs: {} } as never);
  render(<SettingsCenter {...base} theme="dark" />);

  expect(prefSpy).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: /通用/ })).toHaveTextContent("深色");

  fireEvent.click(screen.getByTestId("settings-mobile-account-card"));
  expect(screen.getByTestId("settings-mobile-detail-title")).toHaveTextContent("账户");
  expect(screen.getByText("账户页")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "返回设置" }));
  fireEvent.click(screen.getByRole("button", { name: /通用/ }));
  expect(screen.getByTestId("settings-mobile-detail-title")).toHaveTextContent("通用");
  expect(await screen.findByText("偏好页")).toBeInTheDocument();
  expect(prefSpy).toHaveBeenCalledTimes(1);
});

test("关于分区说明使用 text-caption text-faint，顶栏标题保持 text-title", () => {
  render(<SettingsCenter {...base} initialSection="about" />);

  expect(screen.getByTestId("settings-mobile-detail-title")).toHaveTextContent("关于");
  expect(screen.getByTestId("settings-mobile-detail-title")).toHaveClass("text-title");
  expect(screen.getByText(`${BRAND.nameEn} · ${BRAND.slogan}`)).toHaveClass(
    "text-caption",
    "text-faint",
  );
});

test.each([
  ["preferences", "通用", "偏好页"],
  ["account", "账户", "账户页"],
  ["feedback", "反馈", null],
] as const)(
  "教程深链 settings.section=%s 在移动端直达对应二级详情页且可返回分组首页",
  async (section, heading, panel) => {
    expect(PRODUCT_CAPABILITIES.preferences.destination).toEqual({
      kind: "settings",
      section: "preferences",
    });
    expect(PRODUCT_CAPABILITIES.billing.destination).toEqual({
      kind: "settings",
      section: "account",
    });
    expect(PRODUCT_CAPABILITIES.feedback.destination).toEqual({
      kind: "settings",
      section: "feedback",
    });
    expect(PRODUCT_CAPABILITIES.connectors.destination).toEqual({
      kind: "manage",
      tab: "connectors",
    });

    if (section === "preferences") {
      vi.spyOn(api, "getPreferences").mockResolvedValue({ prefs: {} } as never);
    }
    render(<SettingsCenter {...base} initialSection={section} />);
    expect(screen.getByTestId("settings-mobile-detail-title")).toHaveTextContent(heading);
    if (panel) expect(await screen.findByText(panel)).toBeInTheDocument();
    if (section === "feedback")
      expect(screen.getByRole("form", { name: "反馈表单" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "返回设置" }));
    expect(screen.getByTestId("settings-mobile-home")).toBeInTheDocument();
  },
);

test("md 以上用响应式分组竖导航（含账号卡、搜索框、图标），缩窄到移动端保留当前详情并可退回原生分组首页", () => {
  stubMd(true);
  const { rerender } = render(<SettingsCenter {...base} />);
  const dialog = screen.getByRole("dialog");
  expect(dialog).toHaveClass(
    "md:rounded-2xl",
    "md:max-w-[min(1040px,calc(100vw-2rem))]",
    "md:h-[min(88dvh,760px)]",
    "md:max-h-[min(88dvh,calc(var(--oc-visual-height,100dvh)-24px))]",
  );

  const desktopNav = screen.getByRole("tablist", { name: "设置分区" });
  expect(desktopNav).toHaveAttribute("aria-orientation", "vertical");
  const navAside = desktopNav.closest(".w-\\[184px\\]");
  expect(navAside).not.toBeNull();
  expect(navAside).toHaveClass("lg:w-[228px]");
  expect(screen.getByTestId("settings-account-card")).toHaveTextContent("用户");
  expect(screen.getByTestId("settings-account-card")).toHaveTextContent("个人版");
  expect(screen.getByRole("searchbox", { name: "搜索" })).toBeInTheDocument();
  expect(screen.getByRole("tab", { name: "账户" })).toHaveAttribute(
    "aria-controls",
    "settings-panel-account",
  );
  expect(screen.getByRole("tab", { name: "用量与计费" })).toBeInTheDocument();
  expect(screen.getByRole("tab", { name: "通用" })).toBeInTheDocument();
  expect(screen.queryByRole("tab", { name: "开发者 API" })).not.toBeInTheDocument();
  // 图标导航每项含 svg 线框图标
  for (const tab of screen.getAllByRole("tab")) {
    expect(tab.querySelector("svg")).not.toBeNull();
  }

  stubMd(false);
  rerender(<SettingsCenter {...base} />);
  expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
  expect(screen.getByTestId("settings-mobile-detail-title")).toHaveTextContent("账户");
  fireEvent.click(screen.getByRole("button", { name: "返回设置" }));
  expect(screen.getByTestId("settings-mobile-home")).toBeVisible();
  expect(screen.queryByRole("button", { name: /快捷键/ })).not.toBeInTheDocument();
});

test("桌面左导搜索实时按标签与关键词过滤，无命中显示轻提示", () => {
  stubMd(true);
  render(<SettingsCenter {...base} />);
  const search = screen.getByRole("searchbox", { name: "搜索" });

  fireEvent.change(search, { target: { value: "主题" } });
  expect(screen.getByRole("tab", { name: "通用" })).toBeInTheDocument();
  expect(screen.queryByRole("tab", { name: "关于" })).not.toBeInTheDocument();

  fireEvent.change(search, { target: { value: "不存在的设置xyz" } });
  expect(screen.getByText("未找到匹配项")).toBeInTheDocument();
  expect(screen.queryAllByRole("tab")).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "清空搜索" }));
  expect(screen.getByRole("tab", { name: "关于" })).toBeInTheDocument();
});

test("桌面左栏「记忆」作为设置一级分区位于「通用」与「快捷键」之间，内嵌 MemoryWorkspaceView；「工作区直达」仅在搜索时动态呈现技能/插件/定时任务", async () => {
  stubMd(true);
  const onClose = vi.fn();
  const onSwitchToManage = vi.fn();
  const onOpenHelp = vi.fn();
  render(
    <SettingsCenter
      {...base}
      agentId="coder"
      agents={[
        { id: "main", name: "全能助手" },
        { id: "coder", name: "编程助手" },
      ]}
      onClose={onClose}
      onSwitchToManage={onSwitchToManage}
      onOpenHelp={onOpenHelp}
    />,
  );

  // 「记忆」位于「通用」之后、「快捷键」之前
  const tabNames = screen.getAllByRole("tab").map((t) => t.textContent);
  expect(tabNames.indexOf("记忆")).toBe(tabNames.indexOf("通用") + 1);
  expect(tabNames.indexOf("快捷键")).toBe(tabNames.indexOf("记忆") + 1);

  // 点击「记忆」直接内嵌渲染 MemoryWorkspaceView（embedded=true）
  fireEvent.click(screen.getByRole("tab", { name: "记忆" }));
  expect(await screen.findByTestId("mock-embedded-memory")).toBeInTheDocument();
  expect(memoryWorkspaceProps).toHaveBeenLastCalledWith(
    expect.objectContaining({
      embedded: true,
      auth,
      agentId: "coder",
      agents: [
        { id: "main", name: "全能助手" },
        { id: "coder", name: "编程助手" },
      ],
      onOpenHelp,
    }),
  );

  // 空搜索态不展示重复的「功能」分组与快捷入口
  expect(screen.queryByText("功能")).not.toBeInTheDocument();
  expect(screen.queryByText("工作区直达")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "技能" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "插件" })).not.toBeInTheDocument();

  // 输入搜索词后动态出现匹配的「工作区直达」（不再含旧记忆外链）
  const search = screen.getByRole("searchbox", { name: "搜索" });
  fireEvent.change(search, { target: { value: "技能" } });
  expect(screen.getByText("工作区直达")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "技能" }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onSwitchToManage).toHaveBeenCalledWith("skills");

  fireEvent.change(search, { target: { value: "插件" } });
  fireEvent.click(screen.getByRole("button", { name: "插件" }));
  expect(onSwitchToManage).toHaveBeenCalledWith("connectors");

  fireEvent.change(search, { target: { value: "定时任务" } });
  fireEvent.click(screen.getByRole("button", { name: "定时任务" }));
  expect(onSwitchToManage).toHaveBeenCalledWith("cron");

  fireEvent.change(search, { target: { value: "记忆" } });
  expect(screen.getByRole("tab", { name: "记忆" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "记忆" })).not.toBeInTheDocument();

  // 清空搜索后「工作区直达」再次隐藏
  fireEvent.click(screen.getByRole("button", { name: "清空搜索" }));
  expect(screen.queryByText("工作区直达")).not.toBeInTheDocument();
});

test("桌面竖导航方向键移动焦点到新 tab", () => {
  stubMd(true);
  render(<SettingsCenter {...base} />);
  const current = screen.getByRole("tab", { name: "账户" });
  current.focus();
  fireEvent.keyDown(screen.getByRole("tablist", { name: "设置分区" }), { key: "ArrowDown" });
  expect(screen.getByRole("tab", { name: "用量与计费" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("tab", { name: "用量与计费" })).toHaveFocus();
  expect(screen.getByRole("tab", { name: "用量与计费" })).toHaveAttribute(
    "aria-controls",
    "settings-panel-usage",
  );
  expect(screen.getByRole("tab", { name: "账户" })).not.toHaveAttribute("aria-controls");
});

test("设置中心不再有 GitHub / 插件分区，未知 section 回落账户", () => {
  render(<SettingsCenter {...base} initialSection={"github" as never} />);
  expect(screen.queryByRole("tab", { name: "GitHub" })).not.toBeInTheDocument();
  expect(screen.queryByRole("tab", { name: "插件" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "绑定/更换仓库" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "打开插件" })).not.toBeInTheDocument();
  expect(screen.getByTestId("settings-mobile-detail-title")).toHaveTextContent("账户");
  expect(screen.getByText("账户页")).toBeInTheDocument();
});

test("快捷键分区即使偏好接口故障也照常立即渲染（不阻塞），并透传保存回调", async () => {
  vi.spyOn(api, "getPreferences").mockRejectedValue(new Error("backend unavailable"));
  vi.spyOn(api, "getPublicModels").mockRejectedValue(new Error("backend unavailable"));
  render(<SettingsCenter {...base} initialSection="hotkeys" />);
  expect(await screen.findByText("快捷键页")).toBeInTheDocument();
  expect(screen.queryByText("加载偏好失败")).not.toBeInTheDocument();
  expect(preferencesProps).not.toHaveBeenCalled();
  expect(hotkeysProps).toHaveBeenCalledWith(
    expect.objectContaining({ onSaveHotkeys: expect.any(Function) }),
  );
});

test("关于页显示构建号与法务入口（构建号不用 oc-kbd，法务链接含焦点环与触屏高度）", () => {
  const meta = document.createElement("meta");
  meta.setAttribute("name", "oc-build");
  meta.setAttribute("content", "build-2026.09.15-abc");
  document.head.appendChild(meta);
  try {
    render(<SettingsCenter {...base} initialSection="about" />);
    const buildEl = screen.getByTestId("about-build");
    expect(buildEl).toHaveTextContent("build-2026.09.15-abc");
    expect(buildEl).not.toHaveClass("oc-kbd");
    expect(buildEl).toHaveClass("rounded-md", "font-mono", "text-caption");
    const terms = screen.getByRole("link", { name: "用户协议" });
    const privacy = screen.getByRole("link", { name: "隐私政策" });
    expect(terms).toHaveAttribute("href", "/terms");
    expect(terms).toHaveClass("focus-visible:ring-2", "[@media(hover:none)]:min-h-11");
    expect(privacy).toHaveAttribute("href", "/privacy");
    expect(privacy).toHaveClass("focus-visible:ring-2", "[@media(hover:none)]:min-h-11");
  } finally {
    meta.remove();
  }
});

test("关于页展示产品版本并支持点击「查看更新日志」关闭设置并打开更新日志", () => {
  const onClose = vi.fn();
  const onOpenChangelog = vi.fn();
  render(
    <SettingsCenter
      {...base}
      onClose={onClose}
      initialSection="about"
      changelogVersion="1.0.0.1"
      onOpenChangelog={onOpenChangelog}
    />,
  );
  expect(screen.getByTestId("about-product-version")).toHaveTextContent("v1.0.0.1");
  fireEvent.click(screen.getByRole("button", { name: "查看更新日志" }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onOpenChangelog).toHaveBeenCalledTimes(1);
});

test("开发者 API 仅对管理员可见：普通用户隐藏入口且深链降级到账户页", async () => {
  const first = render(<SettingsCenter {...base} initialSection="api-access" />);
  expect(screen.getByTestId("settings-mobile-detail-title")).toHaveTextContent("账户");
  expect(screen.getByText("账户页")).toBeInTheDocument();
  expect(apiAccessProps).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "返回设置" }));
  expect(screen.queryByRole("button", { name: /开发者 API/ })).not.toBeInTheDocument();
  first.unmount();

  render(
    <SettingsCenter
      {...base}
      user={{ id: "2", displayName: "管理员", roles: ["admin"], role: "admin" }}
    />,
  );
  const apiRow = screen.getByRole("button", { name: /开发者 API/ });
  fireEvent.click(apiRow);
  expect(screen.getByTestId("settings-mobile-detail-title")).toHaveTextContent("开发者 API");
  expect(await screen.findByText("API 接入页")).toBeInTheDocument();
  expect(apiAccessProps).toHaveBeenLastCalledWith(
    expect.objectContaining({ isAdmin: true, canAccess: true }),
  );
});

test("当 featureDeveloperApiPublic=true 时，普通登录用户也可见「开发者 API」并支持 OpenAI/Gemini/Playground 搜索与深链", async () => {
  stubMd(true);
  vi.spyOn(api, "getPublicConfig").mockResolvedValue({
    ...DEFAULT_PUBLIC_CONFIG,
    featureDeveloperApiPublic: true,
  });
  render(<SettingsCenter {...base} initialSection="api-access" />);

  expect(await screen.findByRole("tab", { name: "开发者 API" })).toBeInTheDocument();
  expect(await screen.findByText("API 接入页")).toBeInTheDocument();
  expect(apiAccessProps).toHaveBeenLastCalledWith(
    expect.objectContaining({ isAdmin: false, canAccess: true }),
  );

  const search = screen.getByRole("searchbox", { name: "搜索" });
  fireEvent.change(search, { target: { value: "Playground" } });
  expect(screen.getByRole("tab", { name: "开发者 API" })).toBeInTheDocument();

  fireEvent.change(search, { target: { value: "Gemini" } });
  expect(screen.getByRole("tab", { name: "开发者 API" })).toBeInTheDocument();
});

test("移动端不再渲染重复的「更多功能」顶栏跳转条", () => {
  stubMd(false);
  const onClose = vi.fn();
  const onSwitchToManage = vi.fn();
  render(<SettingsCenter {...base} onClose={onClose} onSwitchToManage={onSwitchToManage} />);

  expect(screen.queryByTestId("settings-mobile-manage-bar")).not.toBeInTheDocument();
  expect(screen.queryByText("更多功能")).not.toBeInTheDocument();
});

test("桌面左导搜索展示二级设置子项，点击切分区并滚动高亮目标锚点 1.5s", async () => {
  vi.useFakeTimers();
  try {
    stubMd(true);
    vi.spyOn(api, "getPreferences").mockResolvedValue({ prefs: {} } as never);
    const scrollIntoView = vi.fn();
    const anchor = document.createElement("section");
    anchor.id = "settings-pref-model";
    anchor.scrollIntoView = scrollIntoView;
    document.body.appendChild(anchor);

    try {
      render(<SettingsCenter {...base} />);
      const search = screen.getByRole("searchbox", { name: "搜索" });
      // 已移除的运行中发送策略不再出现在搜索子项中
      fireEvent.change(search, { target: { value: "运行中发送策略" } });
      expect(screen.queryByRole("button", { name: /运行中发送策略/ })).not.toBeInTheDocument();

      fireEvent.change(search, { target: { value: "思考" } });

      const subBtn = screen.getByRole("button", { name: /默认模型与思考深度/ });
      expect(subBtn).toBeInTheDocument();
      fireEvent.click(subBtn);

      expect(screen.getByRole("tab", { name: "通用" })).toHaveAttribute("aria-selected", "true");
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
      expect(anchor).toHaveClass("oc-settings-anchor-highlight");
      expect(anchor).toHaveAttribute("data-search-highlight", "true");

      vi.advanceTimersByTime(1500);
      expect(anchor).not.toHaveClass("oc-settings-anchor-highlight");
      expect(anchor).not.toHaveAttribute("data-search-highlight");
    } finally {
      anchor.remove();
    }
  } finally {
    vi.useRealTimers();
  }
});

const brandIcpSnapshot = BRAND.icp;

async function withBuildMeta(build: string, run: () => Promise<void>) {
  const meta = document.createElement("meta");
  meta.setAttribute("name", "oc-build");
  meta.setAttribute("content", build);
  document.head.appendChild(meta);
  try {
    await run();
  } finally {
    meta.remove();
  }
}

function htmlWithBuild(
  build: string | null,
  attrOrder: "name-first" | "content-first" = "name-first",
) {
  const meta =
    build === null
      ? ""
      : attrOrder === "name-first"
        ? `<meta name="oc-build" content="${build}">`
        : `<meta content="${build}" name="oc-build">`;
  return `<!doctype html><html><head><meta charset="utf-8">${meta}<title>x</title></head><body><div id="root"></div></body></html>`;
}

test("关于页:备案占位文案不渲染,真实备案号才出现", () => {
  try {
    BRAND.icp = "备案信息更新中";
    const first = render(<SettingsCenter {...base} initialSection="about" />);
    expect(screen.queryByText("备案")).toBeNull();
    expect(document.body.textContent).not.toContain("备案信息更新中");
    first.unmount();

    BRAND.icp = "赣ICP备2026123456号-1";
    const second = render(<SettingsCenter {...base} initialSection="about" />);
    expect(screen.getByText("备案")).toBeInTheDocument();
    expect(screen.getByText("赣ICP备2026123456号-1")).toBeInTheDocument();
    second.unmount();

    BRAND.icp = "  赣公网安备 36010002000123号  ";
    render(<SettingsCenter {...base} initialSection="about" />);
    expect(screen.getByText("赣公网安备 36010002000123号")).toBeInTheDocument();
  } finally {
    BRAND.icp = brandIcpSnapshot;
  }
});

test("关于页:没有构建号时不渲染「检查更新」", () => {
  render(<SettingsCenter {...base} initialSection="about" />);
  expect(screen.queryByTestId("about-build")).toBeNull();
  expect(screen.queryByRole("button", { name: "检查更新" })).toBeNull();
});

test("关于页:展示官方微信公众号关注卡片，二维码使用本地静态资源", () => {
  render(<SettingsCenter {...base} initialSection="about" />);
  expect(screen.getByTestId("about-wechat-follow")).toBeInTheDocument();
  expect(screen.getByText(BRAND.wechatMp.name)).toBeInTheDocument();
  expect(screen.getByAltText(`${BRAND.wechatMp.name}微信公众号二维码`)).toHaveAttribute(
    "src",
    BRAND.wechatMp.qrSrc,
  );
  expect(screen.queryByTestId("mock-desktop-devices")).toBeNull();
});

test("搜索桌面进入独立设备管理分区，传递当前登录身份", () => {
  stubMd(true);
  render(<SettingsCenter {...base} />);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "桌面" } });
  fireEvent.click(screen.getByRole("tab", { name: "设备管理" }));
  expect(screen.getByTestId("mock-desktop-devices")).toBeInTheDocument();
  expect(desktopDevicesProps).toHaveBeenCalledWith(expect.objectContaining({ auth }));
});

test("设备管理支持直接打开，不嵌在关于页面", () => {
  render(<SettingsCenter {...base} initialSection="devices" />);
  expect(screen.getByTestId("mock-desktop-devices")).toBeInTheDocument();
  expect(screen.queryByTestId("about-wechat-follow")).toBeNull();
});

test("关于页:检查更新 → 服务端同构建号时提示已是最新,不出现刷新按钮", async () => {
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(htmlWithBuild("build-2026.09.15-abc"), { status: 200 }));
  await withBuildMeta("build-2026.09.15-abc", async () => {
    render(<SettingsCenter {...base} initialSection="about" />);
    const status = screen.getByTestId("about-update-status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toBeEmptyDOMElement();
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    expect(await screen.findByText("已是最新版本")).toBeInTheDocument();
    expect(screen.getByTestId("about-update-status")).toBe(status);
    expect(screen.queryByRole("button", { name: "立即刷新" })).toBeNull();
  });
  expect(fetchSpy).toHaveBeenCalledWith("/", expect.objectContaining({ cache: "no-store" }));
});

test("关于页:检查更新 → 服务端是新构建时给出「立即刷新」,走 appUpdate.reloadNow", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(htmlWithBuild("build-2026.09.16-def"), { status: 200 }),
  );
  const reloadNow = vi.spyOn(appUpdate, "reloadNow").mockImplementation(() => {});
  await withBuildMeta("build-2026.09.15-abc", async () => {
    render(<SettingsCenter {...base} initialSection="about" />);
    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    expect(await screen.findByText(/发现新版本 build-2026\.09\.1/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "立即刷新" }));
    expect(reloadNow).toHaveBeenCalledTimes(1);
  });
});

test("关于页:检查更新失败 / 读不到服务端版本时给出可重试的说明,不抛错", async () => {
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(new Response(htmlWithBuild(null), { status: 200 }));
  await withBuildMeta("build-2026.09.15-abc", async () => {
    render(<SettingsCenter {...base} initialSection="about" />);
    const btn = screen.getByRole("button", { name: "检查更新" });
    fireEvent.click(btn);
    expect(await screen.findByText("检查失败，请检查网络后重试")).toBeInTheDocument();
    fireEvent.click(btn);
    expect(await screen.findByText("暂时读不到服务端版本，请稍后再试")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "立即刷新" })).toBeNull();
  });
  expect(fetchSpy).toHaveBeenCalledTimes(2);
});

test("fetchServerBuild:两种属性顺序的 meta 都能读到;非 2xx 抛错", async () => {
  const ok = (html: string) => async () => new Response(html, { status: 200 });
  await expect(fetchServerBuild(ok(htmlWithBuild("abc12345")) as typeof fetch)).resolves.toBe(
    "abc12345",
  );
  await expect(
    fetchServerBuild(ok(htmlWithBuild("abc12345", "content-first")) as typeof fetch),
  ).resolves.toBe("abc12345");
  await expect(fetchServerBuild(ok(htmlWithBuild(null)) as typeof fetch)).resolves.toBeNull();
  await expect(
    fetchServerBuild((async () => new Response("", { status: 503 })) as typeof fetch),
  ).rejects.toThrow(/503/);
});

test("偏好首次加载失败可原地重试，成功后恢复完整偏好页", async () => {
  vi.spyOn(api, "getPreferences")
    .mockRejectedValueOnce(new Error("backend unavailable"))
    .mockResolvedValueOnce({ prefs: {} } as never);
  render(<SettingsCenter {...base} user={null} />);

  fireEvent.click(screen.getByRole("button", { name: /通用/ }));
  expect(await screen.findByText("加载偏好失败")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByText("偏好页")).toBeInTheDocument();
  expect(api.getPreferences).toHaveBeenCalledTimes(2);
});

test("subscribeOpenSignal 是一次性信号：消费后回调归零，不重置用户所选分区且重挂不再误弹（OCV5-845）", () => {
  stubMd(true);
  vi.spyOn(api, "getPreferences").mockResolvedValue({ prefs: {} } as never);
  const onConsumed = vi.fn();
  const { rerender, unmount } = render(
    <SettingsCenter
      {...base}
      initialSection="account"
      subscribeOpenSignal={1}
      onSubscribeSignalConsumed={onConsumed}
    />,
  );
  expect(screen.getByTestId("mock-sub-dialog")).toBeInTheDocument();
  expect(onConsumed).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("tab", { name: "快捷键" }));
  expect(screen.getByRole("tab", { name: "快捷键" })).toHaveAttribute("aria-selected", "true");
  rerender(
    <SettingsCenter
      {...base}
      initialSection="account"
      subscribeOpenSignal={0}
      onSubscribeSignalConsumed={onConsumed}
    />,
  );
  expect(screen.getByRole("tab", { name: "快捷键" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByTestId("mock-sub-dialog")).toBeInTheDocument();

  unmount();
  render(
    <SettingsCenter
      {...base}
      initialSection="hotkeys"
      subscribeOpenSignal={0}
      onSubscribeSignalConsumed={onConsumed}
    />,
  );
  expect(screen.queryByTestId("mock-sub-dialog")).toBeNull();
  expect(screen.getByRole("tab", { name: "快捷键" })).toHaveAttribute("aria-selected", "true");
});

test("OCV5-1484: 桌面双栏模式切换左侧设置分区时，右侧内容面板重置滚动位置至顶部", () => {
  stubMd(true);
  render(<SettingsCenter {...base} />);
  const tabpanel = screen.getByRole("tabpanel");
  tabpanel.scrollTop = 420;
  const scrollToSpy = vi.fn((_x?: number | ScrollToOptions, y?: number) => {
    tabpanel.scrollTop = typeof y === "number" ? y : 0;
  });
  tabpanel.scrollTo = scrollToSpy as unknown as typeof tabpanel.scrollTo;

  fireEvent.click(screen.getByRole("tab", { name: "快捷键" }));
  expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
  expect(tabpanel.scrollTop).toBe(0);
});
