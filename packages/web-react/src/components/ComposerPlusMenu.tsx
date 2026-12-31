import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import { Plus } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import type { Agent } from "../lib/agents";
import type { ExpertTeamPreset } from "../lib/expertCatalog";
import { goalNearBudget } from "../lib/goalPresentation";
import { PRODUCT_CAPABILITIES } from "../lib/productCapabilities";
import type { AuthSession, RepoSelection } from "../lib/types";
import { cn } from "../lib/utils";
import { LazyBoundary } from "./ChunkErrorBoundary";
import { CIRCLE_TOOL_BTN_CLASS } from "./composer/ComposerBottomToolbar";
import { DropdownMenu, DropdownMenuTrigger } from "./ui";
import { createRetryableLazy } from "./ui/retryableLazy";

type PlusMenuContentModule = typeof import("./composer/ComposerPlusMenuContent");

// 始终通过稳定的 createRetryableLazy 壳渲染内容，禁止在 chunk 就绪后把组件类型从
// React.lazy 切为直引组件：否则首次打开后若父级因并行的会话/WS 推送重渲染，React 会
// 卸载并重建整个 DropdownMenuContent，触发 Radix FocusScope 失焦自动关闭菜单。
const LazyComposerPlusMenuContent = createRetryableLazy(() =>
  import("./composer/ComposerPlusMenuContent").then((mod) => ({
    default: mod.ComposerPlusMenuContent,
  })),
);

export function preloadComposerPlusMenuContent(): Promise<{
  default: PlusMenuContentModule["ComposerPlusMenuContent"];
}> {
  return LazyComposerPlusMenuContent.preload();
}

export type ComposerAuthInput = AuthSession | Record<string, string> | null | undefined;

export type ComposerRecentSession = {
  id: string;
  title: string;
  updatedAt?: number | string;
};

export type ComposerSkillRef = {
  name: string;
  displayName?: string;
  description?: string;
};

export { formatPluginKindLabel, type ComposerActivePluginSummary } from "./composer/pluginLabel";
import type { ComposerActivePluginSummary } from "./composer/pluginLabel";

export type ComposerLibraryFileRef = {
  id: string;
  name: string;
  url?: string;
  containerPath?: string;
  mime?: string;
  source?: "upload" | "output";
  sizeBytes?: number;
};

export interface ComposerPlusMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
  canGoal: boolean;
  visibleGoal: GoalStateSnapshot | null;
  goalDraftArmed?: boolean;
  onOpenGoal: () => void;
  onOpenRepo?: () => void;
  repoSelection?: RepoSelection | null;
  auth?: ComposerAuthInput;
  recentSessions?: readonly ComposerRecentSession[];
  selectedSkillNames?: ReadonlySet<string>;
  selectedPluginIds?: ReadonlySet<string>;
  selectedTaskIds?: ReadonlySet<string>;
  selectedLibraryIds?: ReadonlySet<string>;
  onSelectSkill?: (skill: ComposerSkillRef) => void;
  /** 在「使用插件」二级面板点击已启用插件，挂载/取消挂载为本轮优先使用插件。 */
  onSelectPlugin?: (plugin: ComposerActivePluginSummary) => void;
  /** 跳转插件中心管理/安装更多插件。 */
  onOpenPluginsManage?: () => void;
  onSelectRecentSession?: (session: ComposerRecentSession) => void;
  onSelectLibraryFile?: (file: ComposerLibraryFileRef) => void;
  websiteMode?: boolean;
  onToggleWebsiteMode?: () => void;
  appMode?: boolean;
  onToggleAppMode?: () => void;
  appDraftKey?: string;
  onAppDraft?: (brief: string) => void;
  /** 当前已启用的插件 / Remote MCP / 连接器摘要（收敛至「使用插件」二级面板）。 */
  activePlugins?: readonly ComposerActivePluginSummary[];
  /** Route eligibility only; account and enabled skills are checked when this submenu opens. */
  studioEligible?: boolean;
  /** 已加载的专家目录（用于「使用专家」二级面板首帧零闪烁展示）。 */
  knownAgents?: readonly Agent[];
  /** 当前会话激活的专家 id。 */
  currentAgentId?: string;
  /** 非默认专家或专家团的展示名称（在一级菜单「使用专家」右侧展示）。 */
  activeExpertName?: string | null;
  /** 当前是否处于专家团模式。 */
  activeExpertIsTeam?: boolean;
  /** 当前激活的专家团 id。 */
  activeExpertTeamId?: string | null;
  /** 在「使用专家」二级面板点选专家，原地切换当前会话专家。 */
  onSelectExpert?: (agent: Agent) => void;
  /** 在「使用专家」二级面板点选专家团，原地切换当前会话专家团。 */
  onSelectExpertTeam?: (team: ExpertTeamPreset, leadAgent?: Agent) => void;
  /** 前往专家广场发现与管理更多专家。 */
  onOpenExperts?: () => void;
  /** 未就绪专家引导前往插件授权页。 */
  onOpenPluginAuth?: (agent: Agent) => void;
}

export const ComposerPlusMenu = memo(function ComposerPlusMenu(props: ComposerPlusMenuProps) {
  const { open, onOpenChange, disabled, visibleGoal } = props;
  const [contentMounted, setContentMounted] = useState(open);

  useEffect(() => {
    if (open) setContentMounted(true);
  }, [open]);

  const goalTone = visibleGoal ? (goalNearBudget(visibleGoal) ? "bg-warning" : "bg-accent") : null;
  const trigger = useMemo(
    () => (
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-product-feature={PRODUCT_CAPABILITIES.files.id}
          aria-label="更多选项"
          title="更多选项"
          disabled={disabled}
          onPointerEnter={() => {
            void preloadComposerPlusMenuContent().catch(() => {});
          }}
          onFocus={() => {
            void preloadComposerPlusMenuContent().catch(() => {});
          }}
          className={cn(
            CIRCLE_TOOL_BTN_CLASS,
            open && "border-border-strong bg-hover text-fg",
          )}
        >
          <Plus
            size={15}
            strokeWidth={1.65}
            className={cn("transition-transform duration-200 ease-spring", open && "rotate-45")}
          />
          {goalTone && (
            <span
              aria-hidden
              data-testid="composer-goal-dot"
              className={cn("absolute right-1 top-1 size-1.5 rounded-full", goalTone)}
            />
          )}
        </button>
      </DropdownMenuTrigger>
    ),
    [open, disabled, goalTone],
  );

  // Keystrokes and background frames need no Radix work before first open.
  // Once mounted, keep the live content and all of its callbacks up to date.
  const content = (open || contentMounted) && (
    <LazyBoundary fallback={null}>
      <LazyComposerPlusMenuContent {...props} />
    </LazyBoundary>
  );
  return useMemo(
    () => (
      <DropdownMenu open={open} modal={false} onOpenChange={onOpenChange}>
        {trigger}
        {content}
      </DropdownMenu>
    ),
    [open, onOpenChange, trigger, content],
  );
});
