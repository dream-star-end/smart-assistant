import { type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import type { Theme } from "../lib/ui/theme";

export type { Theme };

export const THEME_STORAGE_KEY = "oc_theme";
const THEMES: readonly Theme[] = ["light", "dark", "system"];

/**
 * localStorage 里的取值校验:只认三个合法值,其余(旧版本遗留 / 手工改 / 空)一律回落 system。
 * 原实现直接 `as Theme`,脏值会让 classList.toggle("dark", false) 强制浅色并忽略系统偏好,
 * ThemeToggle 的 title 还会渲染成「主题:undefined」(shell 审计 S-12)。
 */
export function parseTheme(raw: string | null | undefined): Theme {
  return raw && (THEMES as readonly string[]).includes(raw) ? (raw as Theme) : "system";
}

/**
 * 后端 `user_preferences.theme`（`"light" | "dark" | "auto"`）→ 前端 UI 主题。
 * 非法或缺失返回 `null`，避免把未知值静默重置为 system。
 */
export function serverToUiTheme(raw: unknown): Theme | null {
  if (raw === "light" || raw === "dark") return raw;
  if (raw === "auto" || raw === "system") return "system";
  return null;
}

/**
 * 浏览器 UI(地址栏 / 状态栏)的 theme-color。**唯一权威**:index.html 的首屏内联脚本与本 hook
 * 都必须取这里的两个值(内联脚本无法 import,靠 useTheme.test 把两处钉在一起,值漂移即测试转红;
 * shell 审计 S-11:原先内联脚本只在 dark 时改写、且写的是营销页黑 #090a08,浅色用户首帧状态栏
 * 先黑后白)。
 */
export const THEME_COLOR = { dark: "#161618", light: "#f8f8f7" } as const;

export function themeColorFor(dark: boolean): string {
  return dark ? THEME_COLOR.dark : THEME_COLOR.light;
}

function readStoredTheme(): Theme {
  try {
    return parseTheme(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

function persistTheme(next: Theme): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    /* private mode / 无 storage */
  }
}

export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(readStoredTheme);
  // 记录本标签页最近一次显式主题切换（或跨标签 storage 同步）时刻，
  // 供受控的后端偏好水合（syncThemeFromServer）防回退覆盖用户刚点的主题。
  const lastLocalChangeAtRef = useRef<number>(0);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const dark = theme === "dark" || (theme === "system" && mq.matches);
      document.documentElement.classList.toggle("dark", dark);
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute("content", themeColorFor(dark));
    };
    apply();
    mq.addEventListener("change", apply);
    persistTheme(theme);
    return () => mq.removeEventListener("change", apply);
  }, [theme]);

  // 跨标签页同步:另一个标签页切了主题,这里跟着变,不必刷新(S-12)。
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== THEME_STORAGE_KEY) return;
      lastLocalChangeAtRef.current = Date.now();
      setThemeState(parseTheme(e.newValue));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const setTheme = useCallback((action: SetStateAction<Theme>) => {
    lastLocalChangeAtRef.current = Date.now();
    setThemeState((prev) => {
      const next = typeof action === "function" ? action(prev) : action;
      persistTheme(next);
      return next;
    });
  }, []);

  /**
   * 受控的后端偏好水合同步：若用户在 `fetchedAtMs` 之后（或本会话已手动切换且未传时间戳）
   * 主动改过主题，则拒绝用过期后端偏好回退覆盖，返回 `false`。
   */
  const syncThemeFromServer = useCallback((serverTheme: unknown, fetchedAtMs?: number): boolean => {
    const parsed = serverToUiTheme(serverTheme);
    if (!parsed) return false;
    const localAt = lastLocalChangeAtRef.current;
    if (localAt > 0 && (fetchedAtMs === undefined || localAt >= fetchedAtMs)) {
      return false;
    }
    setThemeState((prev) => {
      if (prev === parsed) return prev;
      persistTheme(parsed);
      return parsed;
    });
    return true;
  }, []);

  const getLastLocalChangeAt = useCallback(() => lastLocalChangeAtRef.current, []);

  const cycle = useCallback(
    () => setTheme((t) => (t === "light" ? "dark" : t === "dark" ? "system" : "light")),
    [setTheme],
  );

  return { theme, setTheme, cycle, syncThemeFromServer, getLastLocalChangeAt };
}
