import type { SwarmSnapshot } from "@openclaude/protocol/browser";
import { Loader2, Network, ShieldCheck, Users } from "lucide-react";
import type { AdvisorModelOption, CollabMode } from "../../lib/collaborationConfig";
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
  onOpenPlaybooks?: () => void;
  onExitSwarmMode?: () => void;
};

export type CollabTrayInput = {
  demo?: boolean;
  isMainAgent: boolean;
  collabMode: CollabMode;
  advisorModel?: string | null;
  advisorModels?: readonly AdvisorModelOption[];
  advisorModelLabel?: string | null;
  onExitCollabMode?: () => void;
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

/**
 * 蜂群模式托盘 Provider：
 * - 运行中（starting / running）：高亮展示活跃成员数与「打开看板」，禁用关闭按钮防误关；
 * - 空闲开启：展示「蜂群模式」、可选「剧本模板」入口与会话级关闭按钮；
 * - 未支持或未开启：返回 null。
 */
export function buildSwarmTrayItem(input: SwarmTrayInput): ComposerTrayItem | null {
  if (!input.swarmSupported || !input.swarmMode) return null;

  const swarm = input.latestSwarm;
  const isRunning = Boolean(swarm && (swarm.phase === "starting" || swarm.phase === "running"));

  if (isRunning && swarm) {
    const liveMembers = swarm.members.filter((member) => member.status !== "killed").length;
    const title = swarm.title?.trim();
    const detail = liveMembers > 0 ? `${liveMembers} 位成员协作中` : title || "正在编排成员";
    return {
      id: "swarm-mode",
      priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE + 10,
      tone: "accent",
      icon: <Network size={13} strokeWidth={1.75} aria-hidden />,
      label: "蜂群协作中",
      detail,
      action: input.onOpenSwarmBoard
        ? {
            label: "打开看板",
            onClick: input.onOpenSwarmBoard,
            testId: "composer-tray-swarm-board-btn",
          }
        : undefined,
    };
  }

  return {
    id: "swarm-mode",
    priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE,
    tone: "accent",
    icon: <Network size={13} strokeWidth={1.75} aria-hidden />,
    label: "蜂群模式",
    detail: "多成员并行协作",
    action: input.onOpenPlaybooks
      ? {
          label: "剧本模板",
          onClick: input.onOpenPlaybooks,
          testId: "composer-tray-swarm-playbook-btn",
        }
      : undefined,
    onDismiss: input.onExitSwarmMode,
    dismissLabel: "关闭蜂群模式",
  };
}

/**
 * 协作模式（团队 / 顾问）托盘 Provider：
 * - 仅主智能体且非演示模式生效；solo 返回 null。
 */
export function buildCollabTrayItem(input: CollabTrayInput): ComposerTrayItem | null {
  if (input.demo || !input.isMainAgent) return null;

  if (input.collabMode === "team") {
    return {
      id: "collab-mode",
      priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE - 2,
      tone: "accent",
      icon: <Users size={13} strokeWidth={1.75} aria-hidden />,
      label: "团队模式",
      detail: "多专家协同处理",
      onDismiss: input.onExitCollabMode,
      dismissLabel: "退出团队模式",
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
      icon: <ShieldCheck size={13} strokeWidth={1.75} aria-hidden />,
      label: "顾问模式",
      detail: advisorLabel || "主模型不变，附带顾问建议",
      onDismiss: input.onExitCollabMode,
      dismissLabel: "退出顾问模式",
    };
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
    buildSwarmTrayItem(input),
    buildCollabTrayItem(input),
  ]);
}
