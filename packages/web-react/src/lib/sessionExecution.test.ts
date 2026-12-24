import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopDeviceSummary } from "./api";
import {
  deviceDisambiguation,
  desktopDeviceName,
  lastActiveLabel,
  reconcileSessionExecution,
  selectSessionDevice,
  sessionDevice,
  sessionPreference,
} from "./sessionExecution";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

const device = (over: Partial<DesktopDeviceSummary>): DesktopDeviceSummary => ({
  id: "d1", public_name: "MacBook", platform: "macos", online: true, routing_mode: "desktop",
  cert_expires_at: null, last_enrolled_at: null, last_seen_at: null, project_roots: [], ...over,
});

describe("reconcileSessionExecution", () => {
  it("服务端记录的电脑覆盖本地缓存，只广播一次；云端对话不写缓存", () => {
    selectSessionDevice("u", "a", "stale");
    const changed = vi.fn();
    window.addEventListener("clarvy:session-execution", changed);
    try {
      const uploads = reconcileSessionExecution("u", [
        { id: "a", executionDeviceId: "dev-1", messageCount: 3 },
        { id: "b", executionDeviceId: "dev-2", messageCount: 1 },
        { id: "c", messageCount: 5 },
      ]);
      expect(uploads).toEqual([]);
      expect(sessionDevice("u", "a")).toBe("dev-1");
      expect(sessionDevice("u", "b")).toBe("dev-2");
      expect(sessionPreference("u", "c")).toBeNull();
      expect(changed).toHaveBeenCalledTimes(1);
      reconcileSessionExecution("u", [{ id: "a", executionDeviceId: "dev-1", messageCount: 3 }]);
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("clarvy:session-execution", changed);
    }
  });

  it("只在本地跑过本机、服务端还不知道的已有对话才补传；草稿与显式云端不补传", () => {
    selectSessionDevice("u", "legacy", "dev-1");
    selectSessionDevice("u", "draft", "dev-1");
    selectSessionDevice("u", "cloud", null);
    const uploads = reconcileSessionExecution("u", [
      { id: "legacy", messageCount: 4 },
      { id: "draft", messageCount: 0 },
      { id: "cloud", messageCount: 2 },
    ]);
    expect(uploads).toEqual([{ id: "legacy", deviceId: "dev-1" }]);
    expect(sessionDevice("u", "legacy")).toBe("dev-1");
  });

  it("sessionPreference 命中内存缓存避免重复读取 localStorage，且在 clear / storage 事件 / stubGlobal 后失效", () => {
    selectSessionDevice("u", "cached", "dev-1");
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    expect(sessionPreference("u", "cached")).toBe("dev-1");
    expect(sessionPreference("u", "cached")).toBe("dev-1");
    expect(getItemSpy).not.toHaveBeenCalled();

    // Uncached key reads once then caches null
    expect(sessionPreference("u", "missing")).toBeNull();
    expect(sessionPreference("u", "missing")).toBeNull();
    expect(getItemSpy).toHaveBeenCalledTimes(1);

    // localStorage.clear() invalidates cache automatically
    localStorage.clear();
    expect(sessionPreference("u", "cached")).toBeNull();

    // Cross-tab storage event invalidates cache
    selectSessionDevice("u", "cross", "dev-2");
    window.dispatchEvent(new Event("storage"));
    expect(sessionPreference("u", "cross")).toBe("dev-2");
    expect(getItemSpy).toHaveBeenCalledTimes(3);
  });
});

describe("电脑显示名与消歧", () => {
  it("没有名称时用系统名，sim 显示为 Linux", () => {
    expect(desktopDeviceName(device({ public_name: "  " }))).toBe("macOS 电脑");
    expect(desktopDeviceName(device({ public_name: "", platform: "sim" }))).toBe("Linux 电脑");
  });

  it("最近活跃按分钟 / 小时 / 天粗粒度显示", () => {
    const now = Date.parse("2026-12-14T12:00:00Z");
    expect(lastActiveLabel("2026-12-14T11:59:30Z", now)).toBe("刚刚活跃");
    expect(lastActiveLabel("2026-12-14T11:45:00Z", now)).toBe("15 分钟前活跃");
    expect(lastActiveLabel("2026-12-14T07:00:00Z", now)).toBe("5 小时前活跃");
    expect(lastActiveLabel("2026-12-11T12:00:00Z", now)).toBe("3 天前活跃");
    expect(lastActiveLabel(null, now)).toBeNull();
  });

  it("只有重名时才给出「系统 · 最近活跃」", () => {
    const now = Date.parse("2026-12-14T12:00:00Z");
    const a = device({ id: "a", last_seen_at: "2026-12-14T11:58:00Z" });
    const b = device({ id: "b", platform: "windows", last_seen_at: null, last_enrolled_at: "2026-12-12T12:00:00Z" });
    const c = device({ id: "c", public_name: "Studio" });
    expect(deviceDisambiguation(a, [a, b, c], now)).toBe("macOS · 2 分钟前活跃");
    expect(deviceDisambiguation(b, [a, b, c], now)).toBe("Windows · 2 天前活跃");
    expect(deviceDisambiguation(c, [a, b, c], now)).toBeNull();
  });
});
