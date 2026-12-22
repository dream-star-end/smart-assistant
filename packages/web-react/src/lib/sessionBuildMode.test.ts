import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCollabSlashCommand } from "./collabSlashCommand";
import { parseSwarmSlashCommand } from "@openclaude/protocol/swarmTypes";
import {
  SESSION_BUILD_MODE_STORAGE_KEY,
  inferBuildModeFromMessages,
  joinBuildModePrefix,
  migrateSessionBuildMode,
  readSessionBuildMode,
  resolveSessionBuildMode,
  sessionHasDevicePreviewReceipt,
  splitBuildModePrefix,
  subscribeSessionBuildMode,
  writeSessionBuildMode,
} from "./sessionBuildMode";

afterEach(() => {
  localStorage.clear();
});

describe("sessionBuildMode", () => {
  it("persists app/website/off per owner and isolates accounts", () => {
    expect(readSessionBuildMode("alice:s1")).toBeUndefined();
    writeSessionBuildMode("alice:s1", "app");
    writeSessionBuildMode("bob:s1", "website");
    expect(readSessionBuildMode("alice:s1")).toBe("app");
    expect(readSessionBuildMode("bob:s1")).toBe("website");
    writeSessionBuildMode("alice:s1", "off");
    expect(readSessionBuildMode("alice:s1")).toBe("off");
    expect(readSessionBuildMode("bob:s1")).toBe("website");
    writeSessionBuildMode("alice:s1", null);
    expect(readSessionBuildMode("alice:s1")).toBeUndefined();
  });

  it("enforces 128-entry LRU eviction while refreshing updated owners", () => {
    for (let i = 0; i < 128; i += 1) {
      writeSessionBuildMode(`u:s${i}`, "app");
    }
    // Touch s0 so s1 becomes the oldest entry.
    writeSessionBuildMode("u:s0", "website");
    writeSessionBuildMode("u:s128", "app");
    expect(readSessionBuildMode("u:s0")).toBe("website");
    expect(readSessionBuildMode("u:s1")).toBeUndefined();
    expect(readSessionBuildMode("u:s128")).toBe("app");
    const raw = JSON.parse(localStorage.getItem(SESSION_BUILD_MODE_STORAGE_KEY) ?? "[]");
    expect(raw).toHaveLength(128);
  });

  it("migrates mode from draft owner to target without clobbering existing target state", () => {
    writeSessionBuildMode("u:draft-1", "app");
    migrateSessionBuildMode("u:draft-1", "u:draft-2");
    expect(readSessionBuildMode("u:draft-1")).toBeUndefined();
    expect(readSessionBuildMode("u:draft-2")).toBe("app");

    writeSessionBuildMode("u:draft-3", "website");
    writeSessionBuildMode("u:existing", "off");
    migrateSessionBuildMode("u:draft-3", "u:existing");
    expect(readSessionBuildMode("u:draft-3")).toBeUndefined();
    expect(readSessionBuildMode("u:existing")).toBe("off");
  });

  it("infers build mode only from the latest user message", () => {
    expect(
      inferBuildModeFromMessages([
        { role: "user", text: "[应用开发模式]\n\n做个记账App" },
        { role: "assistant", text: "好的，开始规划" },
      ]),
    ).toBe("app");
    expect(
      inferBuildModeFromMessages([
        { role: "user", text: "[应用开发模式]\n\n做个记账App" },
        { role: "assistant", text: "已完成" },
        { role: "user", text: "普通问题" },
      ]),
    ).toBeUndefined();
    expect(
      inferBuildModeFromMessages([
        { role: "user", content: "[网站构建模式]\n\n做一个作品集" },
      ]),
    ).toBe("website");
  });

  it("respects explicit off over historical messages in resolveSessionBuildMode", () => {
    const history = [{ role: "user", text: "[应用开发模式]\n\n做个记账App" }];
    expect(resolveSessionBuildMode("u:s1", history)).toBe("app");
    writeSessionBuildMode("u:s1", "off");
    expect(resolveSessionBuildMode("u:s1", history)).toBeNull();
  });

  it("detects device preview receipts in assistant and completed tool rows", () => {
    expect(sessionHasDevicePreviewReceipt([{ role: "assistant", text: "普通回复" }])).toBe(false);
    expect(
      sessionHasDevicePreviewReceipt([
        { role: "assistant", text: `【设备预览：鸿蒙#${"a".repeat(64)}】\n构建完成` },
      ]),
    ).toBe(true);
    expect(
      sessionHasDevicePreviewReceipt([
        {
          role: "tool",
          _completed: true,
          error: false,
          output: `CLARVY_PREVIEW_V1 android ${"b".repeat(64)}`,
        },
      ]),
    ).toBe(true);
    expect(
      sessionHasDevicePreviewReceipt([
        {
          role: "tool",
          _completed: true,
          error: true,
          output: `CLARVY_PREVIEW_V1 android ${"b".repeat(64)}`,
        },
      ]),
    ).toBe(false);
  });

  it("splits and rejoins build mode prefix for /swarm and /advisor slash commands", () => {
    const swarmInput = "[应用开发模式]\n\n/swarm 做个鸿蒙待办应用";
    const swarmSplit = splitBuildModePrefix(swarmInput);
    expect(swarmSplit).toEqual({
      mode: "app",
      marker: "[应用开发模式]",
      body: "/swarm 做个鸿蒙待办应用",
    });
    const swarmCmd = parseSwarmSlashCommand(swarmSplit!.body);
    expect(swarmCmd).toEqual({ matched: true, task: "做个鸿蒙待办应用" });
    expect(joinBuildModePrefix(swarmSplit!.marker, swarmCmd!.task)).toBe(
      "[应用开发模式]\n\n做个鸿蒙待办应用",
    );

    const collabInput = "[应用开发模式]\n\n/advisor 帮我设计架构";
    const collabSplit = splitBuildModePrefix(collabInput);
    const collabCmd = parseCollabSlashCommand(collabSplit!.body);
    expect(collabCmd).toEqual({ mode: "advisor", restText: "帮我设计架构" });
    expect(joinBuildModePrefix(collabSplit!.marker, collabCmd!.restText)).toBe(
      "[应用开发模式]\n\n帮我设计架构",
    );
  });

  it("notifies subscribers on write and migrate", () => {
    const listener = vi.fn();
    const unsub = subscribeSessionBuildMode(listener);
    writeSessionBuildMode("u:sub1", "app");
    migrateSessionBuildMode("u:sub1", "u:sub2");
    unsub();
    writeSessionBuildMode("u:sub2", "off");
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
