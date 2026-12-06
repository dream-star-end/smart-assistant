import type { SwarmMemberSnapshot, SwarmSnapshot } from "@openclaude/protocol/browser";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AdvisorModelOption } from "../../lib/collaborationConfig";
import { COMPOSER_TRAY_PRIORITY } from "./composerTray";
import {
  buildAppChatTrayItems,
  buildCollabTrayItem,
  buildContextCareTrayItem,
  buildSwarmTrayItem,
  resolveAdvisorModelLabel,
} from "./composerTrayProviders";

function makeMember(
  name: string,
  status: SwarmMemberSnapshot["status"],
  role: SwarmMemberSnapshot["role"] = "worker",
): SwarmMemberSnapshot {
  return {
    name,
    role,
    status,
    stepCount: 1,
    unreadCount: 0,
  };
}

function makeSwarmSnapshot(overrides: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
  return {
    swarmId: "swarm-1",
    title: "架构重构蜂群",
    phase: "running",
    revision: 1,
    updatedAt: 1_700_000_000_000,
    members: [
      makeMember("coordinator", "waiting", "coordinator"),
      makeMember("author-core", "working"),
      makeMember("author-providers", "working"),
      makeMember("old-helper", "killed"),
    ],
    channels: [],
    posts: [],
    totalPosts: 0,
    ...overrides,
  };
}

const ADVISOR_MODELS: AdvisorModelOption[] = [
  { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", engine: "openai" },
  { id: "claude-opus-4", label: "Claude Opus 4", engine: "anthropic" },
];

describe("buildAppChatTrayItems", () => {
  test("returns empty array when no features are active even while sending", () => {
    expect(
      buildAppChatTrayItems({
        demo: false,
        isMainAgent: true,
        sending: true,
        swarmSupported: true,
        swarmMode: false,
        latestSwarm: null,
        collabMode: "solo",
        contextCompactBusy: false,
      }),
    ).toEqual([]);
  });

  test("orders active items by priority descending and emits only one mutually-exclusive collab tray item", () => {
    const swarmItems = buildAppChatTrayItems({
      demo: false,
      isMainAgent: true,
      sending: true,
      swarmSupported: true,
      swarmMode: true,
      latestSwarm: makeSwarmSnapshot({ phase: "running" }),
      onOpenSwarmBoard: vi.fn(),
      collabMode: "swarm",
      onExitCollabMode: vi.fn(),
      contextCompactBusy: true,
      onOpenContextHealth: vi.fn(),
    });

    expect(swarmItems.map((item) => item.id)).toEqual([
      "context-compacting",
      "swarm-mode",
    ]);

    const teamItems = buildAppChatTrayItems({
      demo: false,
      isMainAgent: false,
      sending: true,
      swarmSupported: true,
      swarmMode: false,
      latestSwarm: null,
      collabMode: "team",
      onExitCollabMode: vi.fn(),
      contextCompactBusy: true,
      onOpenContextHealth: vi.fn(),
    });
    expect(teamItems.map((item) => item.id)).toEqual([
      "context-compacting",
      "collab-mode",
    ]);
  });
});

describe("buildSwarmTrayItem", () => {
  test("returns null when swarm is unsupported or disabled", () => {
    expect(buildSwarmTrayItem({ swarmSupported: false, swarmMode: true })).toBeNull();
    expect(buildSwarmTrayItem({ swarmSupported: true, swarmMode: false })).toBeNull();
  });

  test("renders idle swarm mode with playbook action and dismiss callback", () => {
    const onOpenPlaybooks = vi.fn();
    const onExitSwarmMode = vi.fn();

    const item = buildSwarmTrayItem({
      swarmSupported: true,
      swarmMode: true,
      latestSwarm: makeSwarmSnapshot({ phase: "completed" }),
      onOpenPlaybooks,
      onExitSwarmMode,
    });

    expect(item).not.toBeNull();
    expect(item?.id).toBe("swarm-mode");
    expect(item?.priority).toBe(COMPOSER_TRAY_PRIORITY.ACTIVE_MODE);
    expect(item?.tone).toBe("accent");
    expect(item?.label).toBe("蜂群模式");
    expect(item?.detail).toBe("多成员并行协作");
    expect(item?.action?.label).toBe("剧本模板");
    expect(item?.action?.testId).toBe("composer-tray-swarm-playbook-btn");
    expect(item?.dismissLabel).toBe("关闭蜂群模式");
    expect(item?.icon).toBeTruthy();

    item?.action?.onClick();
    expect(onOpenPlaybooks).toHaveBeenCalledTimes(1);

    item?.onDismiss?.();
    expect(onExitSwarmMode).toHaveBeenCalledTimes(1);
  });

  test("omits playbook action when onOpenPlaybooks is not provided", () => {
    const item = buildSwarmTrayItem({
      swarmSupported: true,
      swarmMode: true,
    });
    expect(item?.action).toBeUndefined();
  });

  test("renders running swarm with live member count, board action, and no dismiss button", () => {
    const onOpenSwarmBoard = vi.fn();
    const onExitSwarmMode = vi.fn();

    const item = buildSwarmTrayItem({
      swarmSupported: true,
      swarmMode: true,
      latestSwarm: makeSwarmSnapshot({ phase: "running" }),
      onOpenSwarmBoard,
      onExitSwarmMode,
    });

    expect(item).not.toBeNull();
    expect(item?.id).toBe("swarm-mode");
    expect(item?.priority).toBe(COMPOSER_TRAY_PRIORITY.ACTIVE_MODE + 10);
    expect(item?.tone).toBe("accent");
    expect(item?.label).toBe("蜂群协作中");
    expect(item?.detail).toBe("3 位成员协作中");
    expect(item?.action?.label).toBe("打开看板");
    expect(item?.action?.testId).toBe("composer-tray-swarm-board-btn");
    expect(item?.onDismiss).toBeUndefined();
    expect(item?.dismissLabel).toBeUndefined();

    item?.action?.onClick();
    expect(onOpenSwarmBoard).toHaveBeenCalledTimes(1);
    expect(onExitSwarmMode).not.toHaveBeenCalled();
  });

  test("falls back to swarm title or default text when starting without live members", () => {
    const withTitle = buildSwarmTrayItem({
      swarmSupported: true,
      swarmMode: true,
      latestSwarm: makeSwarmSnapshot({
        phase: "starting",
        title: "前后端联调任务",
        members: [makeMember("old", "killed")],
      }),
    });
    expect(withTitle?.label).toBe("蜂群协作中");
    expect(withTitle?.detail).toBe("前后端联调任务");
    expect(withTitle?.onDismiss).toBeUndefined();

    const withoutTitle = buildSwarmTrayItem({
      swarmSupported: true,
      swarmMode: true,
      latestSwarm: makeSwarmSnapshot({
        phase: "starting",
        title: "   ",
        members: [],
      }),
    });
    expect(withoutTitle?.detail).toBe("正在编排成员");
  });
});

describe("buildCollabTrayItem", () => {
  test("renders team mode with dismiss callback for both main and non-main experts", () => {
    const onExitCollabMode = vi.fn();
    const item = buildCollabTrayItem({
      demo: false,
      isMainAgent: false,
      collabMode: "team",
      onExitCollabMode,
    });

    expect(item).not.toBeNull();
    expect(item?.id).toBe("collab-mode");
    expect(item?.priority).toBe(COMPOSER_TRAY_PRIORITY.ACTIVE_MODE - 2);
    expect(item?.tone).toBe("accent");
    expect(item?.label).toBe("团队模式");
    expect(item?.detail).toBe("当前模型任队长，多专家协同");
    expect(item?.dismissLabel).toBe("退出团队模式");

    item?.onDismiss?.();
    expect(onExitCollabMode).toHaveBeenCalledTimes(1);
  });

  test("renders advisor mode for non-main expert with catalog model label mapping, id fallback, and default hint", () => {
    const onExitCollabMode = vi.fn();

    const mapped = buildCollabTrayItem({
      demo: false,
      isMainAgent: false,
      collabMode: "advisor",
      advisorModel: "gpt-6.2-astra",
      advisorModels: ADVISOR_MODELS,
      onExitCollabMode,
    });
    expect(mapped?.id).toBe("collab-mode");
    expect(mapped?.priority).toBe(COMPOSER_TRAY_PRIORITY.ACTIVE_MODE - 2);
    expect(mapped?.tone).toBe("info");
    expect(mapped?.label).toBe("顾问模式");
    expect(mapped?.detail).toBe("GPT-6.2 Astra");
    expect(mapped?.dismissLabel).toBe("退出顾问模式");
    mapped?.onDismiss?.();
    expect(onExitCollabMode).toHaveBeenCalledTimes(1);

    const rawIdFallback = buildCollabTrayItem({
      demo: false,
      isMainAgent: true,
      collabMode: "advisor",
      advisorModel: "custom-advisor-v1",
      advisorModels: ADVISOR_MODELS,
    });
    expect(rawIdFallback?.detail).toBe("custom-advisor-v1");

    const defaultHint = buildCollabTrayItem({
      demo: false,
      isMainAgent: true,
      collabMode: "advisor",
      advisorModel: null,
      advisorModels: ADVISOR_MODELS,
    });
    expect(defaultHint?.detail).toBe("主模型不变，附带顾问建议");
  });

  test("renders swarm mode via unified buildCollabTrayItem (running board & idle playbook) and returns null for solo or demo", () => {
    const onOpenSwarmBoard = vi.fn();
    const running = buildCollabTrayItem({
      demo: false,
      isMainAgent: false,
      collabMode: "swarm",
      swarmSupported: true,
      latestSwarm: makeSwarmSnapshot({ phase: "running" }),
      onOpenSwarmBoard,
    });
    expect(running?.id).toBe("swarm-mode");
    expect(running?.label).toBe("蜂群协作中");
    expect(running?.action?.label).toBe("打开看板");

    const onOpenPlaybooks = vi.fn();
    const onExitCollabMode = vi.fn();
    const idle = buildCollabTrayItem({
      demo: false,
      isMainAgent: false,
      collabMode: "swarm",
      swarmSupported: true,
      onOpenPlaybooks,
      onExitCollabMode,
    });
    expect(idle?.id).toBe("swarm-mode");
    expect(idle?.label).toBe("蜂群模式");
    expect(idle?.action?.label).toBe("剧本模板");
    idle?.onDismiss?.();
    expect(onExitCollabMode).toHaveBeenCalledTimes(1);

    expect(buildCollabTrayItem({ demo: false, isMainAgent: true, collabMode: "solo" })).toBeNull();
    expect(buildCollabTrayItem({ demo: false, isMainAgent: false, collabMode: "swarm", swarmSupported: false })).toBeNull();
    expect(buildCollabTrayItem({ demo: true, isMainAgent: true, collabMode: "team" })).toBeNull();
    expect(buildCollabTrayItem({ demo: true, isMainAgent: true, collabMode: "advisor", advisorModel: "gpt-6.2-astra" })).toBeNull();
    expect(buildCollabTrayItem({ demo: true, isMainAgent: true, collabMode: "swarm", swarmSupported: true })).toBeNull();
  });

  test("resolveAdvisorModelLabel handles matches, raw fallback, and empty values", () => {
    expect(resolveAdvisorModelLabel("claude-opus-4", ADVISOR_MODELS)).toBe("Claude Opus 4");
    expect(resolveAdvisorModelLabel("unlisted-model", ADVISOR_MODELS)).toBe("unlisted-model");
    expect(resolveAdvisorModelLabel("   ", ADVISOR_MODELS)).toBeUndefined();
    expect(resolveAdvisorModelLabel(null, ADVISOR_MODELS)).toBeUndefined();
  });
});

describe("buildContextCareTrayItem", () => {
  test("stays silent when not actively compacting (zero learning cost invariant)", () => {
    expect(
      buildContextCareTrayItem({
        contextCompactBusy: false,
        onOpenContextHealth: vi.fn(),
      }),
    ).toBeNull();
  });

  test("shows transient notice only while contextCompactBusy is true", () => {
    const onOpenContextHealth = vi.fn();
    const item = buildContextCareTrayItem({
      contextCompactBusy: true,
      onOpenContextHealth,
    });

    expect(item).not.toBeNull();
    expect(item?.id).toBe("context-compacting");
    expect(item?.priority).toBe(COMPOSER_TRAY_PRIORITY.ALERT);
    expect(item?.tone).toBe("neutral");
    expect(item?.label).toBe("正在自动整理较早对话");
    expect(item?.onDismiss).toBeUndefined();

    item?.onClick?.();
    expect(onOpenContextHealth).toHaveBeenCalledTimes(1);
  });
});

describe("OCV5-1086 composerTrayProviders Solar icons", () => {
  afterEach(cleanup);

  test("renders SolarIcon for swarm, team, and advisor trays", () => {
    const swarmItem = buildCollabTrayItem({ demo: false, collabMode: "swarm", swarmSupported: true });
    const teamItem = buildCollabTrayItem({ demo: false, collabMode: "team" });
    const advisorItem = buildCollabTrayItem({ demo: false, collabMode: "advisor", advisorModel: "gpt-6.2-astra" });

    for (const [item, expected] of [
      [swarmItem, "swarm"],
      [teamItem, "team"],
      [advisorItem, "advisor"],
    ] as const) {
      expect(item?.icon).toBeTruthy();
      const { container, unmount } = render(<>{item?.icon}</>);
      const svg = container.querySelector(`svg[data-solar-icon="${expected}"]`);
      expect(svg).not.toBeNull();
      expect(svg?.classList.contains("oc-solar-icon")).toBe(true);
      expect(svg?.classList.contains(`oc-solar-${expected}`)).toBe(true);
      unmount();
    }
  });
});
