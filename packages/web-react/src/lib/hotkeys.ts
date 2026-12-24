import { isRunningInDesktopApp } from "./desktopClientDetect";

export type GlobalHotkeyAction =
  | "search"
  | "new"
  | "stop"
  | "find"
  | "pane"
  | "quickAsk"
  | "toggleSidebar"
  | "copyLink"
  | "openSettings"
  | null;

export type CustomizableHotkeyAction = Exclude<GlobalHotkeyAction, null | "stop">;

export type HotkeyActionMeta = {
  action: CustomizableHotkeyAction;
  label: string;
  description?: string;
  defaultCombo: string;
  allowInEditable: boolean;
};

export const DEFAULT_HOTKEY_BINDINGS: Readonly<Record<CustomizableHotkeyAction, string>> = {
  new: "mod+shift+o",
  search: "mod+k",
  toggleSidebar: "mod+.",
  copyLink: "mod+shift+l",
  pane: "mod+\\",
  quickAsk: "alt+k",
  find: "mod+f",
  openSettings: "mod+shift+,",
};

export const HOTKEY_ACTION_META: readonly HotkeyActionMeta[] = [
  {
    action: "new",
    label: "新建会话",
    defaultCombo: DEFAULT_HOTKEY_BINDINGS.new,
    allowInEditable: true,
  },
  {
    action: "search",
    label: "搜索与跳转（项目、会话、文件）",
    defaultCombo: DEFAULT_HOTKEY_BINDINGS.search,
    allowInEditable: true,
  },
  {
    action: "toggleSidebar",
    label: "切换侧边栏",
    defaultCombo: DEFAULT_HOTKEY_BINDINGS.toggleSidebar,
    allowInEditable: true,
  },
  {
    action: "copyLink",
    label: "复制会话链接",
    description: "打开会话时生效",
    defaultCombo: DEFAULT_HOTKEY_BINDINGS.copyLink,
    allowInEditable: false,
  },
  {
    action: "pane",
    label: "展开 / 收起会话工作区",
    defaultCombo: DEFAULT_HOTKEY_BINDINGS.pane,
    allowInEditable: true,
  },
  {
    action: "quickAsk",
    label: "打开 / 关闭快问小窗",
    defaultCombo: DEFAULT_HOTKEY_BINDINGS.quickAsk,
    allowInEditable: true,
  },
  {
    action: "find",
    label: "会话内查找",
    description: "非输入框焦点时生效",
    defaultCombo: DEFAULT_HOTKEY_BINDINGS.find,
    allowInEditable: false,
  },
  {
    action: "openSettings",
    label: "打开设置",
    defaultCombo: DEFAULT_HOTKEY_BINDINGS.openSettings,
    allowInEditable: true,
  },
];

const ACTION_ALLOW_EDITABLE: Readonly<Record<CustomizableHotkeyAction, boolean>> = {
  new: true,
  search: true,
  toggleSidebar: true,
  copyLink: false,
  pane: true,
  quickAsk: true,
  find: false,
  openSettings: true,
};

const BARE_MODIFIER_KEYS = new Set([
  "control",
  "meta",
  "shift",
  "alt",
  "altgraph",
  "os",
  "super",
  "dead",
  "process",
  "unidentified",
]);

const CODE_TO_KEY: Readonly<Record<string, string>> = {
  Period: ".",
  Comma: ",",
  Slash: "/",
  Backslash: "\\",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  Space: "space",
  Enter: "enter",
  Tab: "tab",
  Backspace: "backspace",
  Delete: "delete",
  Escape: "escape",
  ArrowUp: "arrowup",
  ArrowDown: "arrowdown",
  ArrowLeft: "arrowleft",
  ArrowRight: "arrowright",
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  period: ".",
  dot: ".",
  comma: ",",
  slash: "/",
  backslash: "\\",
  minus: "-",
  equal: "=",
  plus: "+",
  bracketleft: "[",
  bracketright: "]",
  semicolon: ";",
  quote: "'",
  backquote: "`",
  esc: "escape",
  spacebar: "space",
  " ": "space",
  return: "enter",
  del: "delete",
  up: "arrowup",
  down: "arrowdown",
  left: "arrowleft",
  right: "arrowright",
};

const KEY_DISPLAY: Readonly<Record<string, string>> = {
  escape: "Esc",
  enter: "Enter",
  space: "Space",
  tab: "Tab",
  backspace: "⌫",
  delete: "Del",
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
};

function normalizeMainKeyToken(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (BARE_MODIFIER_KEYS.has(lower)) return "";
  return KEY_ALIASES[lower] ?? lower;
}

/**
 * 将任意组合键字符串归一为稳定格式（如 `Cmd+Shift+O` → `mod+shift+o`）。
 * 仅含修饰键或空串时返回 `""`。
 */
export function normalizeHotkeyCombo(combo: string): string {
  if (!combo || typeof combo !== "string") return "";
  const raw = combo.trim();
  if (!raw) return "";

  let hasMod = false;
  let hasCtrl = false;
  let hasAlt = false;
  let hasShift = false;
  let mainKey = "";

  // 允许尾部按键本身为 "+"（例如 "mod++"）。
  const tokens: string[] = [];
  let buf = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "+") {
      if (buf.length > 0) {
        tokens.push(buf);
        buf = "";
      } else if (i === raw.length - 1) {
        tokens.push("+");
      }
    } else {
      buf += ch;
    }
  }
  if (buf.length > 0) tokens.push(buf);

  for (const token of tokens) {
    const lower = token.trim().toLowerCase();
    if (!lower) continue;
    if (lower === "mod" || lower === "cmd" || lower === "command" || lower === "meta" || lower === "⌘" || lower === "cmdorctrl") {
      hasMod = true;
    } else if (lower === "ctrl" || lower === "control" || lower === "⌃") {
      hasCtrl = true;
    } else if (lower === "alt" || lower === "opt" || lower === "option" || lower === "⌥") {
      hasAlt = true;
    } else if (lower === "shift" || lower === "⇧") {
      hasShift = true;
    } else {
      mainKey = normalizeMainKeyToken(token);
    }
  }

  if (!mainKey) return "";
  const parts: string[] = [];
  if (hasMod) parts.push("mod");
  if (hasCtrl && !hasMod) parts.push("ctrl");
  if (hasAlt) parts.push("alt");
  if (hasShift) parts.push("shift");
  parts.push(mainKey);
  return parts.join("+");
}

function detectMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

/**
 * 将规范化组合键转为渲染用的独立键帽数组（如 `["⌘", "⇧", "O"]` 或 `["Ctrl", "K"]`）。
 */
export function formatHotkeyDisplay(combo: string, isMac?: boolean): string[] {
  const normalized = normalizeHotkeyCombo(combo);
  if (!normalized) return [];
  const mac = isMac ?? detectMacPlatform();
  const parts = normalized.split("+");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const isLast = i === parts.length - 1;
    if (!isLast) {
      if (part === "mod") out.push(mac ? "⌘" : "Ctrl");
      else if (part === "ctrl") out.push(mac ? "⌃" : "Ctrl");
      else if (part === "alt") out.push(mac ? "⌥" : "Alt");
      else if (part === "shift") out.push(mac ? "⇧" : "Shift");
    } else {
      if (part.length === 1 && /[a-z]/i.test(part)) {
        out.push(part.toUpperCase());
      } else {
        out.push(KEY_DISPLAY[part] ?? part.toUpperCase());
      }
    }
  }
  return out;
}

export type HotkeyEventLike = Pick<
  KeyboardEvent,
  "key" | "metaKey" | "ctrlKey" | "shiftKey"
> & {
  target?: EventTarget | null;
  altKey?: boolean;
  code?: string;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  repeat?: boolean;
  keyCode?: number;
};

function keyFromEvent(e: HotkeyEventLike): string {
  if (e.code) {
    if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3).toLowerCase();
    if (/^Digit[0-9]$/.test(e.code)) return e.code.slice(5);
    if (CODE_TO_KEY[e.code]) return CODE_TO_KEY[e.code]!;
  }
  if (e.shiftKey && e.key === "<") return ",";
  return normalizeMainKeyToken(e.key);
}

/**
 * 将键盘事件转为标准组合键（如 `mod+shift+o`、`mod+.`、`alt+k`）。
 * 忽略纯修饰键、输入法组合态及无修饰键的普通输入，返回 `null`。
 */
export function eventToHotkeyCombo(e: HotkeyEventLike): string | null {
  if (e.isComposing || e.keyCode === 229) return null;
  const hasMod = Boolean(e.metaKey || e.ctrlKey);
  const hasAlt = Boolean(e.altKey);
  const hasShift = Boolean(e.shiftKey);
  if (!hasMod && !hasAlt) return null;
  const mainKey = keyFromEvent(e);
  if (!mainKey) return null;
  const parts: string[] = [];
  if (hasMod) parts.push("mod");
  if (hasAlt) parts.push("alt");
  if (hasShift) parts.push("shift");
  parts.push(mainKey);
  const normalized = normalizeHotkeyCombo(parts.join("+"));
  return normalized || null;
}

function isEditableTarget(el: EventTarget | null | undefined): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    el.isContentEditable ||
    el.getAttribute("role") === "combobox" ||
    el.hasAttribute("data-oc-select-trigger")
  );
}

function isComposerTextarea(el: EventTarget | null | undefined): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.tagName !== "TEXTAREA") return false;
  return Boolean(
    el.closest('[data-product-entry-scope="composer-primary"]') ||
      el.closest('[data-testid="composer-input-row"]'),
  );
}

function canActionRunInEditable(
  action: CustomizableHotkeyAction,
  target: EventTarget | null | undefined,
): boolean {
  if (ACTION_ALLOW_EDITABLE[action]) return true;
  if (action === "find") {
    return isComposerTextarea(target) || isRunningInDesktopApp();
  }
  return false;
}

/** 弹层(Radix Dialog / AlertDialog / DropdownMenu / Select Listbox)在 DOM 里的落点。Esc 归它们时全局不接管。 */
export const DIALOG_LAYER_SELECTOR = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]';

/** 此刻是否有弹层打开(Esc 的第一持有方)。SSR / 无 document 时视为没有。 */
export function isDialogLayerOpen(
  doc: Pick<Document, "querySelector"> | null | undefined = globalThis.document,
): boolean {
  return Boolean(doc?.querySelector(DIALOG_LAYER_SELECTOR));
}

export type ResolveGlobalHotkeyOptions = {
  sending?: boolean;
  dialogOpen?: boolean;
  overrides?: Record<string, string>;
};

function isOptionsArg(
  arg: ResolveGlobalHotkeyOptions | Record<string, string> | undefined,
): arg is ResolveGlobalHotkeyOptions {
  if (!arg || typeof arg !== "object") return false;
  if ("sending" in arg || "dialogOpen" in arg || "overrides" in arg) return true;
  return Object.keys(arg).length === 0;
}

function matchesNormalizedCombo(
  e: HotkeyEventLike,
  eventCombo: string,
  targetCombo: string,
): boolean {
  if (!targetCombo) return false;
  if (eventCombo === targetCombo) return true;
  // 显式写 `ctrl+...` 时，要求事件确实按了 ctrlKey（不含 metaKey）。
  if (targetCombo.startsWith("ctrl+")) {
    return Boolean(e.ctrlKey && !e.metaKey) && eventCombo === `mod+${targetCombo.slice(5)}`;
  }
  return false;
}

/**
 * 全局快捷键分派：支持优先匹配用户自定义 `overrides`，缺省回退默认绑定。
 * 向后兼容 1 参数调用与旧版 `(e, { sending, dialogOpen })` 调用。
 *
 * Esc 有两个持有方:Radix 弹层的「关闭」与这里的「停止生成」。弹层打开时 Esc 只该关弹层 ——
 * 否则用户在生成中打开任意对话框再按 Esc 关掉,会连带掐掉正在生成的这一轮。
 */
export function resolveGlobalHotkey(
  e: HotkeyEventLike,
  optsOrOverrides?: ResolveGlobalHotkeyOptions | Record<string, string>,
  overridesArg?: Record<string, string>,
): GlobalHotkeyAction {
  const opts: ResolveGlobalHotkeyOptions = isOptionsArg(optsOrOverrides) ? optsOrOverrides : {};
  const overrides: Record<string, string> | undefined =
    overridesArg ?? (isOptionsArg(optsOrOverrides) ? optsOrOverrides.overrides : optsOrOverrides);

  if (e.key === "Escape") {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat) return null;
    return opts.sending && !opts.dialogOpen ? "stop" : null;
  }

  const eventCombo = eventToHotkeyCombo(e);
  if (!eventCombo) return null;

  const editable = isEditableTarget(e.target);

  // 1) 优先匹配用户显式覆写的绑定；空串表示该动作被用户清空禁用。
  if (overrides) {
    for (const meta of HOTKEY_ACTION_META) {
      if (!Object.prototype.hasOwnProperty.call(overrides, meta.action)) continue;
      const customRaw = overrides[meta.action];
      if (!customRaw || !customRaw.trim()) continue;
      const normalized = normalizeHotkeyCombo(customRaw);
      if (matchesNormalizedCombo(e, eventCombo, normalized)) {
        if (editable && !canActionRunInEditable(meta.action, e.target)) return null;
        return meta.action;
      }
    }
  }

  // 2) 未覆写的动作回退到默认绑定。
  for (const meta of HOTKEY_ACTION_META) {
    if (overrides && Object.prototype.hasOwnProperty.call(overrides, meta.action)) {
      continue;
    }
    if (matchesNormalizedCombo(e, eventCombo, meta.defaultCombo)) {
      if (editable && !canActionRunInEditable(meta.action, e.target)) return null;
      return meta.action;
    }
  }

  return null;
}
