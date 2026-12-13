import type { SwarmSnapshot } from "@openclaude/protocol/browser";
import { Loader2 } from "lucide-react";
import type { AdvisorModelOption, CollabMode } from "../../lib/collaborationConfig";
import { CrewAvatar, CrewStack } from "./ClarvyCrew";
import { liveCrew, resolveStudioRoleMeta } from "./clarvyCrewIdentity";
import { SolarIcon } from "../ui/SolarIcons";
import {
  COMPOSER_TRAY_PRIORITY,
  type ComposerTrayItem,
  resolveComposerTrayItems,
} from "./composerTray";

export type SwarmTrayInput = {
  swarmSupported: boolean;
  swarmMode: boolean;
  latestSwarm?: SwarmSnapshot | null;
  onOpenSwarmBoard?: () => void;
  onExitSwarmMode?: () => void;
};

export type CollabTrayInput = {
  demo?: boolean;
  /** @deprecated OCV5-1053: 协作模式对所有顶层专家开放，保留可选字段兼容旧调用方。 */
  isMainAgent?: boolean;
  collabMode: CollabMode;
  advisorModel?: string | null;
  advisorModels?: readonly AdvisorModelOption[];
  advisorModelLabel?: string | null;
  onExitCollabMode?: () => void;
  swarmSupported?: boolean;
  swarmMode?: boolean;
  latestSwarm?: SwarmSnapshot | null;
  onOpenSwarmBoard?: () => void;
  onExitSwarmMode?: () => void;
};

export type ContextCareTrayInput = {
  contextCompactBusy: boolean;
  onOpenContextHealth?: () => void;
};

export type AppChatTrayInput = SwarmTrayInput &
  CollabTrayInput &
  ContextCareTrayInput & {
    /** 显式保留但绝不触发托盘：普通发送/运行态自身不产生任何托盘条目。 */
    sending?: boolean;
  };

/** 将顾问模型 id 映射为可读 label；未命中目录时回退原始 id。 */
export function resolveAdvisorModelLabel(
  advisorModel: string | null | undefined,
  advisorModels?: readonly AdvisorModelOption[],
): string | undefined {
  const trimmed = advisorModel?.trim();
  if (!trimmed) return undefined;
  const matched = advisorModels?.find((item) => item.id === trimmed);
  return matched?.label.trim() || trimmed;
}

function buildRunningSwarmTrayItem(
  swarm: SwarmSnapshot,
  onOpenSwarmBoard?: () => void,
): ComposerTrayItem {
  const isRoundtable = swarm.boardMode === "roundtable";
  const crew = isRoundtable ? null : liveCrew(swarm.members);
  const liveMembers = crew?.live.length ?? swarm.members.filter((member) => member.status !== "killed").length;
  const first = crew?.faces[0];
  const title = swarm.title?.trim();
  const detail = isRoundtable
    ? liveMembers > 0
      ? `${liveMembers} 位席位讨论中`
      : title || "正在组织圆桌议程"
    : liveMembers > 0
      ? `${liveMembers} 位成员协作中`
      : title || "正在编排成员";
  return {
    id: isRoundtable ? "collab-mode" : "swarm-mode",
    priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE + 10,
    tone: "accent",
    icon: isRoundtable ? <SolarIcon name="team" size={14} />
      : <CrewAvatar kind={first ? resolveStudioRoleMeta(first).desk : "captain"} size="mini" />,
    summary: crew && first ? {
      leading: <CrewStack members={crew.faces} />,
      detail: crew.detail,
    } : undefined,
    label: isRoundtable ? "圆桌讨论中" : "蜂群协作中",
    detail,
    action: onOpenSwarmBoard
      ? {
          label: isRoundtable ? "打开圆桌" : "打开看板",
          onClick: onOpenSwarmBoard,
          testId: "composer-tray-swarm-board-btn",
        }
      : undefined,
  };
}

/**
 * 蜂群模式托盘 Provider（兼容独立调用；主渲染链路已收敛至 buildCollabTrayItem 单一互斥输出）。
 */
export function buildSwarmTrayItem(input: SwarmTrayInput): ComposerTrayItem | null {
  if (!input.swarmSupported || !input.swarmMode) return null;

  const swarm = input.latestSwarm;
  const isRunning = Boolean(swarm && (swarm.phase === "starting" || swarm.phase === "running"));

  if (isRunning && swarm) {
    return buildRunningSwarmTrayItem(swarm, input.onOpenSwarmBoard);
  }

  return {
    id: "swarm-mode",
    priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE,
    tone: "accent",
    icon: <CrewAvatar kind="captain" size="mini" />,
    label: "蜂群模式",
    detail: "多成员并行协作",
    onDismiss: input.onExitSwarmMode,
    dismissLabel: "关闭蜂群模式",
  };
}

/**
 * 统一协作模式（蜂群 / 团队 / 顾问）单一互斥托盘 Provider（OCV5-1053）：
 * - 对所有顶层专家生效（不再限制 main）；非演示模式生效；
 * - 同一时刻最多产出一条协作托盘（swarm / team / advisor 严格互斥）；
 * - 保留运行中蜂群「打开看板」与一键退出协作模式按钮。
 */
export function buildCollabTrayItem(input: CollabTrayInput): ComposerTrayItem | null {
  if (input.demo) return null;

  const swarm = input.latestSwarm;
  const isSwarmRunning = Boolean(swarm && (swarm.phase === "starting" || swarm.phase === "running"));
  const effectiveSwarmActive =
    input.collabMode === "swarm" ||
    (input.collabMode === "solo" && Boolean(input.swarmMode && input.swarmSupported));

  if (effectiveSwarmActive) {
    if (isSwarmRunning && swarm) {
      return buildRunningSwarmTrayItem(swarm, input.onOpenSwarmBoard);
    }
    if (input.swarmSupported === false) return null;
    return {
      id: "swarm-mode",
      priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE,
      tone: "accent",
      icon: <CrewAvatar kind="captain" size="mini" />,
      label: "蜂群模式",
      detail: "多成员并行协作",
      onDismiss: input.onExitCollabMode ?? input.onExitSwarmMode,
      dismissLabel: "关闭蜂群模式",
    };
  }

  if (input.collabMode === "team") {
    if (isSwarmRunning && swarm && swarm.boardMode === "roundtable") {
      return buildRunningSwarmTrayItem(swarm, input.onOpenSwarmBoard);
    }
    return {
      id: "collab-mode",
      priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE - 2,
      tone: "accent",
      icon: <SolarIcon name="team" size={14} />,
      label: "圆桌模式",
      detail: "去中心化跨家族圆桌讨论",
      onDismiss: input.onExitCollabMode,
      dismissLabel: "退出圆桌模式",
    };
  }

  if (input.collabMode === "advisor") {
    const advisorLabel =
      input.advisorModelLabel?.trim() ||
      resolveAdvisorModelLabel(input.advisorModel, input.advisorModels);
    return {
      id: "collab-mode",
      priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE - 2,
      tone: "info",
      icon: <SolarIcon name="advisor" size={14} />,
      label: "顾问模式",
      detail: advisorLabel || "主模型不变，附带顾问建议",
      onDismiss: input.onExitCollabMode,
      dismissLabel: "退出顾问模式",
    };
  }

  if (isSwarmRunning && swarm) {
    return buildRunningSwarmTrayItem(swarm, input.onOpenSwarmBoard);
  }

  return null;
}

/**
 * 上下文自动整理提示 Provider（严守 OCV5-841 零学习成本原则）：
 * - 平时绝不渲染高水位警告或常驻上下文胶囊；
 * - 仅在系统正在整理较早对话（contextCompactBusy === true）时返回临时提示。
 */
export function buildContextCareTrayItem(input: ContextCareTrayInput): ComposerTrayItem | null {
  if (!input.contextCompactBusy) return null;

  return {
    id: "context-compacting",
    priority: COMPOSER_TRAY_PRIORITY.ALERT,
    tone: "neutral",
    icon: <Loader2 size={13} strokeWidth={1.75} className="animate-spin" aria-hidden />,
    label: "正在自动整理较早对话",
    onClick: input.onOpenContextHealth,
  };
}

/** 汇总会话级功能托盘条目并按优先级排序；全未开启时返回空数组。 */
export function buildAppChatTrayItems(input: AppChatTrayInput): ComposerTrayItem[] {
  void input.sending;
  return resolveComposerTrayItems([
    buildContextCareTrayItem(input),
    buildCollabTrayItem(input),
  ]);
}
