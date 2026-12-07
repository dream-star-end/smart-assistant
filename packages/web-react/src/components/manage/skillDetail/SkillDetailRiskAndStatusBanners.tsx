import {
  Activity,
  AlertTriangle,
  ArrowUpCircle,
  ShieldAlert,
  Sparkles,
  Store,
} from "lucide-react";
import { cn } from "../../../lib/utils";
import { Alert, Button } from "../../ui";
import type {
  MarketplaceSkillLifecycle,
  SkillInstallSafetySummary,
} from "./skillSafetyAndLifecycle";

export interface SkillDetailStatusBadgesProps {
  versionStr?: string;
  isHub: boolean;
  sourceLabel: string;
  installedState: boolean;
  lifecycle: MarketplaceSkillLifecycle;
  sizeLabel: string | null;
  useCount30d?: number;
  installSafety: SkillInstallSafetySummary | null;
}

/** 技能头部来源、版本、更新与风控状态徽标组。 */
export function SkillDetailStatusBadges({
  versionStr,
  isHub,
  sourceLabel,
  installedState,
  lifecycle,
  sizeLabel,
  useCount30d,
  installSafety,
}: SkillDetailStatusBadgesProps) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      {versionStr ? (
        <span className="inline-flex items-center rounded-lg bg-hover px-2.5 py-0.5 text-caption font-medium tabular-nums text-muted">
          v{versionStr}
        </span>
      ) : (
        <span
          data-testid="skill-detail-source-badge"
          className="inline-flex items-center gap-1 rounded-lg bg-hover px-2.5 py-0.5 text-caption font-medium text-muted"
        >
          {isHub ? (
            <Store size={11} strokeWidth={1.8} aria-hidden="true" />
          ) : (
            <Sparkles size={11} strokeWidth={1.8} aria-hidden="true" />
          )}
          <span>{sourceLabel}</span>
        </span>
      )}
      {versionStr && (
        <span
          data-testid="skill-detail-source-badge"
          className="inline-flex items-center rounded-lg bg-hover px-2 py-0.5 text-caption font-medium text-muted"
        >
          {sourceLabel}
        </span>
      )}
      {installedState && lifecycle.hasUpdate && (
        <span
          data-testid="skill-detail-update-badge"
          className="inline-flex items-center gap-1 rounded-lg border border-accent/30 bg-accent-soft px-2 py-0.5 text-caption font-medium text-accent"
        >
          <ArrowUpCircle size={11} strokeWidth={1.9} aria-hidden="true" />
          <span>
            有新版本可更新{lifecycle.latestVersion ? ` · v${lifecycle.latestVersion}` : ""}
          </span>
        </span>
      )}
      {installedState && lifecycle.isRemovedFromStore && (
        <span
          data-testid="skill-detail-listing-badge"
          className={cn(
            "inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-caption font-medium",
            lifecycle.isRevoked
              ? "border-danger/30 bg-danger-soft text-danger"
              : "border-warning/30 bg-warning-soft text-warning",
          )}
        >
          <AlertTriangle size={11} strokeWidth={1.9} aria-hidden="true" />
          <span>{lifecycle.isRevoked ? "已撤销" : "已下架"}</span>
        </span>
      )}
      {sizeLabel && (
        <span className="inline-flex items-center rounded-lg bg-hover/70 px-2 py-0.5 text-caption tabular-nums text-faint">
          {sizeLabel}
        </span>
      )}
      {typeof useCount30d === "number" && useCount30d > 0 && (
        <span className="inline-flex items-center gap-1 rounded-lg bg-hover/70 px-2 py-0.5 text-caption tabular-nums text-faint">
          <Activity size={11} strokeWidth={1.75} aria-hidden="true" />
          近 30 天使用 {useCount30d} 次
        </span>
      )}
      {installSafety?.needsConfirm && (
        <span
          data-testid="skill-precheck-badge"
          className={cn(
            "inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-caption font-medium",
            installSafety.riskLevel === "high"
              ? "border-danger/30 bg-danger-soft text-danger"
              : "border-warning/30 bg-warning-soft text-warning",
          )}
        >
          <ShieldAlert size={11} strokeWidth={1.9} aria-hidden="true" />
          <span>
            {installSafety.riskLevel === "high"
              ? "安全风险提示"
              : installSafety.hasScripts
                ? "含可执行脚本"
                : "安全预检提醒"}
          </span>
        </span>
      )}
    </div>
  );
}

export interface SkillDetailStatusAlertsProps {
  installedState: boolean;
  lifecycle: MarketplaceSkillLifecycle;
  versionStr?: string;
  installSafety: SkillInstallSafetySummary | null;
  upgrading: boolean;
  uninstalling: boolean;
  onUpgrade: () => void;
  onUninstall: () => void;
}

/** 社区发布生命周期警示（已撤销/已下架）、版本更新提示与安全风控标记横幅。 */
export function SkillDetailStatusAlerts({
  installedState,
  lifecycle,
  versionStr,
  installSafety,
  upgrading,
  uninstalling,
  onUpgrade,
  onUninstall,
}: SkillDetailStatusAlertsProps) {
  return (
    <>
      {installedState && lifecycle.isRemovedFromStore && (
        <Alert
          tone={lifecycle.isRevoked ? "danger" : "warning"}
          density="compact"
          className="mt-4"
          data-testid="skill-detail-listing-alert"
          action={
            <Button
              size="sm"
              variant="secondary"
              disabled={uninstalling}
              data-testid="skill-detail-warning-uninstall-btn"
              onClick={onUninstall}
              className={cn(lifecycle.isRevoked && "text-danger hover:text-danger")}
            >
              {uninstalling ? "卸载中…" : "立即卸载"}
            </Button>
          }
        >
          <div className="space-y-0.5">
            <div className="font-medium">
              {lifecycle.isRevoked
                ? "该市场技能已被撤销，存在安全或合规风险"
                : "该市场技能已从商店下架"}
            </div>
            <p className="text-caption opacity-90">
              {lifecycle.isRevoked
                ? "管理员已撤销该技能的上架状态，建议立即卸载以停止使用并清理容器本地目录。"
                : "作者已将该技能下架，不再提供版本更新或维护；如不再需要建议卸载清理。"}
            </p>
          </div>
        </Alert>
      )}

      {installedState && lifecycle.hasUpdate && (
        <Alert
          tone="info"
          density="compact"
          className="mt-4"
          data-testid="skill-detail-update-alert"
          action={
            <Button
              size="sm"
              variant="primary"
              loading={upgrading}
              disabled={upgrading}
              data-testid="skill-detail-upgrade-btn"
              onClick={onUpgrade}
            >
              {upgrading ? "更新中…" : "一键更新"}
            </Button>
          }
        >
          <div className="space-y-0.5">
            <div className="font-medium">
              有新版本可更新{lifecycle.latestVersion ? `（v${lifecycle.latestVersion}）` : ""}
            </div>
            <p className="text-caption opacity-90">
              {versionStr
                ? `当前已安装 v${versionStr}，升级后将保留你的适用专家配置。`
                : "升级后将自动同步至当前环境并保留适用专家配置。"}
            </p>
          </div>
        </Alert>
      )}

      {installSafety?.needsConfirm && (
        <Alert
          tone={installSafety.riskLevel === "high" ? "danger" : "warning"}
          density="compact"
          className="mt-4"
          data-testid="skill-precheck-alert"
        >
          <div className="space-y-1">
            <div className="font-medium">
              {installSafety.riskLevel === "high"
                ? "安全预检发现高风险提示"
                : installSafety.hasScripts
                  ? "该社区技能包含可执行脚本，请确认来源可信"
                  : "安全预检提醒"}
            </div>
            <ul className="list-disc space-y-0.5 pl-4 text-caption">
              {installSafety.reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </div>
        </Alert>
      )}
    </>
  );
}
