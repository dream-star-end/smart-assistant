import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";
import { Plus } from "lucide-react";
import { Suspense, lazy, useEffect, useState } from "react";
import type { Agent } from "../lib/agents";
import type { ExpertTeamPreset } from "../lib/expertCatalog";
import { goalNearBudget } from "../lib/goalPresentation";
import { PRODUCT_CAPABILITIES } from "../lib/productCapabilities";
import type { AuthSession, RepoSelection } from "../lib/types";
import { cn } from "../lib/utils";
import { LazyBoundary } from "./ChunkErrorBoundary";
import { DropdownMenu, DropdownMenuTrigger } from "./ui";

type PlusMenuContentModule = typeof import("./composer/ComposerPlusMenuContent");
let loadedContentMod: PlusMenuContentModule | null = null;
let pendingContentMod: Promise<PlusMenuContentModule> | null = null;

export function preloadComposerPlusMenuContent(): Promise<PlusMenuContentModule> {
  if (loadedContentMod) return Promise.resolve(loadedContentMod);
  if (!pendingContentMod) {
    pendingContentMod = import("./composer/ComposerPlusMenuContent").then((mod) => {
      loadedContentMod = mod;
      return mod;
    });
  }
  return pendingContentMod;
}

const LazyComposerPlusMenuContent = lazy(() =>
  preloadComposerPlusMenuContent().then((mod) => ({ default: mod.ComposerPlusMenuContent })),
);

const CIRCLE_TRIGGER_CLASS =
  "oc-btn-tactile oc-spring-press relative inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-muted outline-none hover:border-border-strong hover:bg-hover hover:text-fg active:bg-active focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:size-9 [@media(hover:none)]:before:absolute [@media(hover:none)]:before:-inset-1 [@media(hover:none)]:before:content-[''] [&_svg]:shrink-0";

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

export type ComposerActivePluginSummary = {
  id: string;
  name: string;
  kind: "mcp" | "connector" | "plugin";
  status: "active" | "degraded" | "error";
  toolCount?: number;
};

export type ComposerLibraryFileRef = {
  id: string;
  name: string;
  url?: string;
  containerPath?: string;
  mime?: string;
  source?: "upload" | "output";
  sizeBytes?: number;
};

export function formatPluginKindLabel(kind: ComposerActivePluginSummary["kind"]): string {
  if (kind === "mcp") return "MCP";
  if (kind === "connector") return "连接器";
  return "插件";
}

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
  /** 当前已启用的插件 / Remote MCP / 连接器摘要（收敛至「使用插件」二级面板）。 */
  activePlugins?: readonly ComposerActivePluginSummary[];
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

export function ComposerPlusMenu(props: ComposerPlusMenuProps) {
  const { open, onOpenChange, disabled, visibleGoal } = props;
  const [contentMounted, setContentMounted] = useState(open);

  useEffect(() => {
    if (open) setContentMounted(true);
  }, [open]);

  const goalDot = visibleGoal ? (
    <span
      aria-hidden
      data-testid="composer-goal-dot"
      className={cn(
        "absolute right-1 top-1 size-1.5 rounded-full",
        goalNearBudget(visibleGoal) ? "bg-warning" : "bg-accent",
      )}
    />
  ) : null;

  const ContentComp = loadedContentMod?.ComposerPlusMenuContent ?? LazyComposerPlusMenuContent;

  return (
    <DropdownMenu open={open} modal={false} onOpenChange={onOpenChange}>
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
            CIRCLE_TRIGGER_CLASS,
            open && "border-border-strong bg-hover text-fg",
          )}
        >
          <Plus
            size={15}
            strokeWidth={1.65}
            className={cn("transition-transform duration-200 ease-spring", open && "rotate-45")}
          />
          {goalDot}
        </button>
      </DropdownMenuTrigger>
      {(open || contentMounted) && (
        <LazyBoundary fallback={null}>
          <Suspense fallback={null}>
            <ContentComp {...props} />
          </Suspense>
        </LazyBoundary>
      )}
    </DropdownMenu>
  );
}
