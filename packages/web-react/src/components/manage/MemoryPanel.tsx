import { useState } from "react";
import type { AuthSession } from "../../lib/types";
import { PanelHeader, Tabs } from "../ui";
import { IdentityManual, useIdentityManualAuthority } from "./IdentityManual";
import { MemoryAboutMeTab } from "./MemoryAboutMeTab";
import { MemoryListTab } from "./MemoryListTab";
import {
  LeftoverBody,
  MemoryUsageSection,
  UNIFIED_MEMORY_AGENT_ID,
  mergeMemoryAgentResources,
} from "./MemoryShared";

export { LeftoverBody, MemoryUsageSection, mergeMemoryAgentResources };

const TAB_ID_BASE = "memory-section";

/**
 * 兼容旧导出的「核心记忆」分区，底层由 `MemoryListTab` 承接。
 */
export function CoreMemorySection({
  auth,
  agentId,
  className,
}: {
  auth: AuthSession;
  agentId: string;
  className?: string;
}) {
  return <MemoryListTab auth={auth} agentId={agentId} className={className} />;
}

/**
 * 兼容旧导出的「用户画像」分区，底层由结构化 `MemoryAboutMeTab` 承接。
 */
export function UserProfileSection({
  auth,
  agentId,
  className,
}: {
  auth: AuthSession;
  agentId: string;
  className?: string;
}) {
  return <MemoryAboutMeTab auth={auth} agentId={agentId} className={className} />;
}

/**
 * 遗留兼容壳（主记忆界面已升级为 `MemoryWorkspaceView`）。
 * 保留供旧调用方及 `IdentityManual.test.tsx` 零断链复用。
 */
export function MemoryPanel({
  auth,
  agentId,
}: {
  auth: AuthSession;
  agentId: string;
  agents?: { id: string; name: string }[];
}) {
  const [tab, setTab] = useState<"core" | "profile" | "usage">("core");
  const manualAuthority = useIdentityManualAuthority(auth);

  return (
    <div className="flex flex-col">
      <PanelHeader
        title="记忆"
        hint="这些内容会作为所有专家共享的长期记忆，在每次对话中生效。"
      />
      <div className="min-w-0 px-4 pt-1">
        <Tabs
          aria-label="记忆分区"
          idBase={TAB_ID_BASE}
          layout="scroll"
          className="oc-surface-recessed max-w-full"
          value={tab}
          onValueChange={(v) =>
            setTab(v === "profile" ? "profile" : v === "usage" ? "usage" : "core")
          }
          items={[
            { value: "core", label: "长期记忆" },
            { value: "profile", label: "关于我" },
            { value: "usage", label: "用量" },
          ]}
        />
      </div>
      <div
        role="tabpanel"
        id={`${TAB_ID_BASE}-panel-${tab}`}
        aria-labelledby={`${TAB_ID_BASE}-tab-${tab}`}
      >
        {tab === "core" ? (
          <>
            <CoreMemorySection
              key={`core:${UNIFIED_MEMORY_AGENT_ID}`}
              auth={auth}
              agentId={UNIFIED_MEMORY_AGENT_ID}
              className="px-4"
            />
            <IdentityManual
              key={`manual:${auth.snapshot().epoch}:${agentId}`}
              auth={auth}
              agentId={agentId}
              authority={manualAuthority}
            />
          </>
        ) : tab === "profile" ? (
          <UserProfileSection
            key="shared:user"
            auth={auth}
            agentId={UNIFIED_MEMORY_AGENT_ID}
            className="px-4"
          />
        ) : (
          <MemoryUsageSection
            key={`usage:${UNIFIED_MEMORY_AGENT_ID}`}
            auth={auth}
            agentId={UNIFIED_MEMORY_AGENT_ID}
          />
        )}
      </div>
    </div>
  );
}
