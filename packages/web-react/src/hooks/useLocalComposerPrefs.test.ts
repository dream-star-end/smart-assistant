import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  COMPOSER_PREFS_CHANGED_EVENT,
  COMPOSER_PREFS_STORAGE_KEY,
  parseRunningSendBehavior,
  syncRunningSendBehavior,
  useLocalComposerPrefs,
} from "./useLocalComposerPrefs";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("useLocalComposerPrefs", () => {
  test("默认 sendKey=enter、fontSize=default、runningSendBehavior=queue", () => {
    const { result } = renderHook(() => useLocalComposerPrefs());
    expect(result.current.sendKey).toBe("enter");
    expect(result.current.fontSize).toBe("default");
    expect(result.current.runningSendBehavior).toBe("queue");
  });

  test("从 localStorage 读取已保存偏好（兼容旧版缺少 runningSendBehavior 的数据）", () => {
    localStorage.setItem(
      COMPOSER_PREFS_STORAGE_KEY,
      JSON.stringify({ sendKey: "mod-enter", fontSize: "large" }),
    );
    const { result } = renderHook(() => useLocalComposerPrefs());
    expect(result.current.sendKey).toBe("mod-enter");
    expect(result.current.fontSize).toBe("large");
    expect(result.current.runningSendBehavior).toBe("queue");
  });

  test("非法 JSON / 非法枚举回落到默认", () => {
    localStorage.setItem(COMPOSER_PREFS_STORAGE_KEY, "{not-json");
    const badJson = renderHook(() => useLocalComposerPrefs());
    expect(badJson.result.current.sendKey).toBe("enter");
    expect(badJson.result.current.fontSize).toBe("default");
    expect(badJson.result.current.runningSendBehavior).toBe("queue");
    badJson.unmount();

    localStorage.setItem(
      COMPOSER_PREFS_STORAGE_KEY,
      JSON.stringify({ sendKey: "space", fontSize: "tiny", runningSendBehavior: "explode" }),
    );
    const badEnum = renderHook(() => useLocalComposerPrefs());
    expect(badEnum.result.current.sendKey).toBe("enter");
    expect(badEnum.result.current.fontSize).toBe("default");
    expect(badEnum.result.current.runningSendBehavior).toBe("queue");
  });

  test("setSendKey / setFontSize / setRunningSendBehavior 落盘、广播到另一处 hook 并派发自定义事件", () => {
    const eventSpy = vi.fn();
    window.addEventListener(COMPOSER_PREFS_CHANGED_EVENT, eventSpy);
    const a = renderHook(() => useLocalComposerPrefs());
    const b = renderHook(() => useLocalComposerPrefs());
    act(() => {
      a.result.current.setSendKey("mod-enter");
      a.result.current.setFontSize("large");
      a.result.current.setRunningSendBehavior("steer");
    });
    expect(b.result.current.sendKey).toBe("mod-enter");
    expect(b.result.current.fontSize).toBe("large");
    expect(b.result.current.runningSendBehavior).toBe("steer");
    expect(eventSpy).toHaveBeenCalledTimes(3);
    expect(JSON.parse(localStorage.getItem(COMPOSER_PREFS_STORAGE_KEY) ?? "{}")).toEqual({
      sendKey: "mod-enter",
      fontSize: "large",
      runningSendBehavior: "steer",
    });
    window.removeEventListener(COMPOSER_PREFS_CHANGED_EVENT, eventSpy);
  });

  test("监听外部 oc:composer-prefs-changed 事件实现与设置中心双向实时同步", () => {
    const hook = renderHook(() => useLocalComposerPrefs());
    expect(hook.result.current.runningSendBehavior).toBe("queue");
    act(() => {
      localStorage.setItem(
        COMPOSER_PREFS_STORAGE_KEY,
        JSON.stringify({ sendKey: "enter", fontSize: "default", runningSendBehavior: "interrupt" }),
      );
      window.dispatchEvent(new CustomEvent(COMPOSER_PREFS_CHANGED_EVENT));
    });
    expect(hook.result.current.runningSendBehavior).toBe("interrupt");
  });

  test("兼容迁移历史脏值 send-without-interrupting 到 steer", () => {
    expect(parseRunningSendBehavior("send-without-interrupting")).toBe("steer");
    localStorage.setItem(
      COMPOSER_PREFS_STORAGE_KEY,
      JSON.stringify({
        sendKey: "enter",
        fontSize: "default",
        runningSendBehavior: "send-without-interrupting",
      }),
    );
    const { result } = renderHook(() => useLocalComposerPrefs());
    expect(result.current.runningSendBehavior).toBe("steer");
  });

  test("syncRunningSendBehavior 幂等写入：相同值不触发事件避免死循环，不同值广播更新", () => {
    const eventSpy = vi.fn();
    window.addEventListener(COMPOSER_PREFS_CHANGED_EVENT, eventSpy);
    const { result } = renderHook(() => useLocalComposerPrefs());
    expect(result.current.runningSendBehavior).toBe("queue");

    // 幂等：当前就是 queue，不写不广播
    act(() => syncRunningSendBehavior("queue"));
    expect(eventSpy).toHaveBeenCalledTimes(0);

    // 变更：queue -> steer，写一次并广播一次
    act(() => syncRunningSendBehavior("steer"));
    expect(result.current.runningSendBehavior).toBe("steer");
    expect(eventSpy).toHaveBeenCalledTimes(1);

    // 再次同步相同值 steer，仍是 no-op
    act(() => syncRunningSendBehavior("steer"));
    expect(eventSpy).toHaveBeenCalledTimes(1);

    window.removeEventListener(COMPOSER_PREFS_CHANGED_EVENT, eventSpy);
  });
});
