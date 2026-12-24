import { describe, expect, test } from "vitest";
import {
  DEFAULT_HOTKEY_BINDINGS,
  HOTKEY_ACTION_META,
  eventToHotkeyCombo,
  formatHotkeyDisplay,
  isDialogLayerOpen,
  normalizeHotkeyCombo,
  resolveGlobalHotkey,
} from "./hotkeys";

function key(
  over: Partial<KeyboardEvent> & Pick<KeyboardEvent, "key">,
): Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "target"> & { altKey?: boolean; code?: string } {
  return {
    key: over.key,
    code: over.code,
    altKey: over.altKey ?? false,
    metaKey: over.metaKey ?? false,
    ctrlKey: over.ctrlKey ?? false,
    shiftKey: over.shiftKey ?? false,
    target: over.target ?? document.body,
  };
}

describe("resolveGlobalHotkey", () => {
  test("⌘/Ctrl+K 搜索，不触发新建", () => {
    expect(resolveGlobalHotkey(key({ key: "k", metaKey: true }))).toBe("search");
    expect(resolveGlobalHotkey(key({ key: "K", ctrlKey: true }))).toBe("search");
  });

  test("⌘/Ctrl+Shift+O 新建会话", () => {
    expect(resolveGlobalHotkey(key({ key: "o", metaKey: true, shiftKey: true }))).toBe("new");
    expect(resolveGlobalHotkey(key({ key: "O", ctrlKey: true, shiftKey: true }))).toBe("new");
  });

  test("⌘/Ctrl+. 切换侧边栏（输入框内与中文标点物理键均生效）", () => {
    expect(resolveGlobalHotkey(key({ key: ".", metaKey: true }))).toBe("toggleSidebar");
    expect(resolveGlobalHotkey(key({ key: "。", code: "Period", ctrlKey: true }))).toBe("toggleSidebar");
    const input = document.createElement("input");
    expect(resolveGlobalHotkey(key({ key: ".", metaKey: true, target: input }))).toBe("toggleSidebar");
  });

  test("⌘/Ctrl+Shift+L 复制任务链接（非输入框焦点时生效）", () => {
    expect(resolveGlobalHotkey(key({ key: "l", metaKey: true, shiftKey: true }))).toBe("copyLink");
    expect(resolveGlobalHotkey(key({ key: "L", ctrlKey: true, shiftKey: true }))).toBe("copyLink");
    const input = document.createElement("input");
    expect(resolveGlobalHotkey(key({ key: "l", metaKey: true, shiftKey: true, target: input }))).toBeNull();
  });

  test("Esc 仅在生成中请求停止确认", () => {
    expect(resolveGlobalHotkey(key({ key: "Escape" }))).toBeNull();
    expect(resolveGlobalHotkey(key({ key: "Escape" }), { sending: true })).toBe("stop");
  });

  test("Esc 不接管输入法、长按或已被组件处理的按键", () => {
    for (const over of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, { defaultPrevented: true }]) {
      expect(resolveGlobalHotkey({ ...key({ key: "Escape" }), ...over }, { sending: true })).toBeNull();
    }
  });

  test("Esc 归弹层:生成中但有对话框/菜单打开时不停止(S-02)", () => {
    expect(resolveGlobalHotkey(key({ key: "Escape" }), { sending: true, dialogOpen: true })).toBeNull();
    expect(resolveGlobalHotkey(key({ key: "Escape" }), { sending: true, dialogOpen: false })).toBe("stop");
    expect(resolveGlobalHotkey(key({ key: "Escape" }), { sending: false, dialogOpen: true })).toBeNull();
  });

  test("isDialogLayerOpen 只认 dialog / alertdialog / menu,不把 toast 的 alert/status 当弹层", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    try {
      host.innerHTML = '<div role="status">已保存</div><div role="alert">失败</div>';
      expect(isDialogLayerOpen(document)).toBe(false);
      host.innerHTML = '<div role="dialog">x</div>';
      expect(isDialogLayerOpen(document)).toBe(true);
      host.innerHTML = '<div role="alertdialog">x</div>';
      expect(isDialogLayerOpen(document)).toBe(true);
      host.innerHTML = '<div role="menu">x</div>';
      expect(isDialogLayerOpen(document)).toBe(true);
      expect(isDialogLayerOpen(null)).toBe(false);
    } finally {
      host.remove();
    }
  });

  test("⌘K 快速跳转与 ⌘⇧O 新建在输入框内也生效", () => {
    const input = document.createElement("input");
    expect(resolveGlobalHotkey(key({ key: "k", metaKey: true, target: input }))).toBe("search");
    expect(resolveGlobalHotkey(key({ key: "k", ctrlKey: true, target: document.createElement("textarea") }))).toBe("search");
    expect(
      resolveGlobalHotkey(key({ key: "o", metaKey: true, shiftKey: true, target: input })),
    ).toBe("new");
  });

  test("⌘/Ctrl+F 会话内查找，输入框内忽略，Shift 不触发", () => {
    expect(resolveGlobalHotkey(key({ key: "f", metaKey: true }))).toBe("find");
    expect(resolveGlobalHotkey(key({ key: "F", ctrlKey: true }))).toBe("find");
    expect(resolveGlobalHotkey(key({ key: "f", metaKey: true, shiftKey: true }))).toBeNull();
    const input = document.createElement("input");
    expect(resolveGlobalHotkey(key({ key: "f", metaKey: true, target: input }))).toBeNull();
    const plainTextarea = document.createElement("textarea");
    expect(resolveGlobalHotkey(key({ key: "f", metaKey: true, target: plainTextarea }))).toBeNull();
  });

  test("A5: ⌘/Ctrl+F 在 Composer 输入框与 Electron 桌面壳内聚焦可编辑元素时可直接唤起会话内查找", () => {
    const composerHost = document.createElement("div");
    composerHost.setAttribute("data-product-entry-scope", "composer-primary");
    const composerTextarea = document.createElement("textarea");
    composerHost.appendChild(composerTextarea);
    document.body.appendChild(composerHost);
    try {
      expect(resolveGlobalHotkey(key({ key: "f", metaKey: true, target: composerTextarea }))).toBe("find");
      expect(resolveGlobalHotkey(key({ key: "F", ctrlKey: true, target: composerTextarea }))).toBe("find");
      // 非 find 动作（如 copyLink）仍尊重 allowInEditable: false
      expect(
        resolveGlobalHotkey(key({ key: "l", metaKey: true, shiftKey: true, target: composerTextarea })),
      ).toBeNull();
    } finally {
      composerHost.remove();
    }

    // 桌面端无浏览器原生 Ctrl+F，普通输入框聚焦时也允许触发 find
    const prevUa = navigator.userAgent;
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 ClarvyDesktop/0.6.0 (win32; x64)",
      configurable: true,
    });
    try {
      const input = document.createElement("input");
      expect(resolveGlobalHotkey(key({ key: "f", ctrlKey: true, target: input }))).toBe("find");
    } finally {
      Object.defineProperty(navigator, "userAgent", { value: prevUa, configurable: true });
    }
  });

  test("⌘/Ctrl+\\ 开合详情面板:输入框内也生效;中文标点模式按物理键认;Shift 不触发", () => {
    expect(resolveGlobalHotkey(key({ key: "\\", metaKey: true }))).toBe("pane");
    expect(resolveGlobalHotkey(key({ key: "、", code: "Backslash", ctrlKey: true }))).toBe("pane");
    expect(resolveGlobalHotkey(key({ key: "\\", ctrlKey: true, target: document.createElement("textarea") }))).toBe("pane");
    expect(resolveGlobalHotkey(key({ key: "|", code: "Backslash", metaKey: true, shiftKey: true }))).toBeNull();
    expect(resolveGlobalHotkey(key({ key: "\\" }))).toBeNull();
  });

  test("Alt/⌥+K 开合快问小窗:输入框内也生效;组合修饰键或输入法组合态不触发", () => {
    expect(resolveGlobalHotkey(key({ key: "k", altKey: true }))).toBe("quickAsk");
    expect(resolveGlobalHotkey(key({ key: "˚", code: "KeyK", altKey: true }))).toBe("quickAsk");
    expect(resolveGlobalHotkey(key({ key: "k", altKey: true, target: document.createElement("textarea") }))).toBe("quickAsk");
    expect(resolveGlobalHotkey(key({ key: "k", altKey: true, ctrlKey: true }))).toBeNull();
    expect(resolveGlobalHotkey(key({ key: "k", altKey: true, shiftKey: true }))).toBeNull();
    expect(resolveGlobalHotkey({ ...key({ key: "k", altKey: true }), isComposing: true })).toBeNull();
  });

  test("⌘/Ctrl+Shift+, 打开设置（输入框内、Shift+< 与中文标点物理键均生效）（导航 A-P0-3）", () => {
    expect(resolveGlobalHotkey(key({ key: ",", code: "Comma", metaKey: true, shiftKey: true }))).toBe("openSettings");
    expect(resolveGlobalHotkey(key({ key: "<", code: "Comma", ctrlKey: true, shiftKey: true }))).toBe("openSettings");
    expect(resolveGlobalHotkey(key({ key: "<", metaKey: true, shiftKey: true }))).toBe("openSettings");
    expect(resolveGlobalHotkey(key({ key: "《", code: "Comma", ctrlKey: true, shiftKey: true }))).toBe("openSettings");
    const input = document.createElement("input");
    expect(resolveGlobalHotkey(key({ key: "<", code: "Comma", metaKey: true, shiftKey: true, target: input }))).toBe("openSettings");
  });

  test("支持用户自定义 overrides：优先匹配覆写、空串禁用、未覆写回退默认", () => {
    const overrides = {
      new: "mod+shift+n",
      toggleSidebar: "mod+b",
      copyLink: "",
    };
    // 新绑定生效
    expect(resolveGlobalHotkey(key({ key: "n", metaKey: true, shiftKey: true }), overrides)).toBe("new");
    expect(resolveGlobalHotkey(key({ key: "b", ctrlKey: true }), overrides)).toBe("toggleSidebar");
    // 旧默认被覆写后不再触发
    expect(resolveGlobalHotkey(key({ key: "o", metaKey: true, shiftKey: true }), overrides)).toBeNull();
    expect(resolveGlobalHotkey(key({ key: ".", metaKey: true }), overrides)).toBeNull();
    // 空串表示清除禁用
    expect(resolveGlobalHotkey(key({ key: "l", metaKey: true, shiftKey: true }), overrides)).toBeNull();
    // 未覆写动作仍回退默认
    expect(resolveGlobalHotkey(key({ key: "k", metaKey: true }), overrides)).toBe("search");
    // 也支持 opts + overrides 三参/对象嵌套写法
    expect(
      resolveGlobalHotkey(key({ key: "n", metaKey: true, shiftKey: true }), { sending: true, overrides }),
    ).toBe("new");
    expect(resolveGlobalHotkey(key({ key: "Escape" }), { sending: true }, overrides)).toBe("stop");
  });
});

describe("hotkey helpers", () => {
  test("DEFAULT_HOTKEY_BINDINGS 与 HOTKEY_ACTION_META 完整对齐", () => {
    expect(DEFAULT_HOTKEY_BINDINGS.toggleSidebar).toBe("mod+.");
    expect(DEFAULT_HOTKEY_BINDINGS.copyLink).toBe("mod+shift+l");
    expect(DEFAULT_HOTKEY_BINDINGS.openSettings).toBe("mod+shift+,");
    const actions = HOTKEY_ACTION_META.map((m) => m.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "new",
        "search",
        "toggleSidebar",
        "copyLink",
        "pane",
        "quickAsk",
        "find",
        "openSettings",
      ]),
    );
  });

  test("normalizeHotkeyCombo 归一修饰键顺序与别名", () => {
    expect(normalizeHotkeyCombo("Shift+Cmd+O")).toBe("mod+shift+o");
    expect(normalizeHotkeyCombo("⌘ + ⇧ + L")).toBe("mod+shift+l");
    expect(normalizeHotkeyCombo("Option+K")).toBe("alt+k");
    expect(normalizeHotkeyCombo("mod+Period")).toBe("mod+.");
    expect(normalizeHotkeyCombo("Shift")).toBe("");
    expect(normalizeHotkeyCombo("   ")).toBe("");
  });

  test("formatHotkeyDisplay 按平台输出独立键帽数组", () => {
    expect(formatHotkeyDisplay("mod+shift+o", true)).toEqual(["⌘", "⇧", "O"]);
    expect(formatHotkeyDisplay("mod+shift+o", false)).toEqual(["Ctrl", "Shift", "O"]);
    expect(formatHotkeyDisplay("mod+.", true)).toEqual(["⌘", "."]);
    expect(formatHotkeyDisplay("alt+k", true)).toEqual(["⌥", "K"]);
    expect(formatHotkeyDisplay("alt+k", false)).toEqual(["Alt", "K"]);
    expect(formatHotkeyDisplay("", true)).toEqual([]);
  });

  test("eventToHotkeyCombo 忽略纯修饰键与无修饰键普通输入", () => {
    expect(eventToHotkeyCombo(key({ key: "Shift", shiftKey: true }))).toBeNull();
    expect(eventToHotkeyCombo(key({ key: "a" }))).toBeNull();
    expect(eventToHotkeyCombo(key({ key: "a", shiftKey: true }))).toBeNull();
    expect(eventToHotkeyCombo(key({ key: "k", metaKey: true }))).toBe("mod+k");
    expect(eventToHotkeyCombo(key({ key: "。", code: "Period", ctrlKey: true }))).toBe("mod+.");
  });
});
