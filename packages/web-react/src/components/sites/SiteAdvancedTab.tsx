import { SlidersHorizontal } from "lucide-react";
import { useEffect, useState } from "react";
import type { SiteEnvVarItem, SiteItem } from "../../lib/sitesApi";
import type { AuthSession } from "../../lib/types";
import { SegmentedControl, type SegmentedOption } from "../ui";
import { SiteCronTab } from "./SiteCronTab";
import { SiteDatabaseTab } from "./SiteDatabaseTab";
import { SiteLogsTab } from "./SiteLogsTab";
import { SiteEnvVarsSection } from "./SiteSettingsTab";
import { SiteDeveloperIntegrationSection } from "./SiteSsoAndSeoSection";

export type SiteAdvancedSection = "database" | "env" | "cron" | "logs" | "dev";

const ADVANCED_OPTIONS: readonly SegmentedOption<SiteAdvancedSection>[] = [
  { value: "database", label: "数据表" },
  { value: "env", label: "密钥与变量" },
  { value: "cron", label: "定时任务" },
  { value: "logs", label: "运行日志" },
  { value: "dev", label: "开发与接入" },
];

export type SiteAdvancedTabProps = {
  auth: AuthSession;
  site: SiteItem;
  baseDomain: string;
  envVars: SiteEnvVarItem[];
  readOnly?: boolean;
  canEdit: boolean;
  onSiteUpdated: (site: SiteItem) => void;
  onEnvVarsChange: (envVars: SiteEnvVarItem[]) => void;
};

export function SiteAdvancedTab({
  auth,
  site,
  baseDomain,
  envVars,
  readOnly = false,
  canEdit,
  onSiteUpdated,
  onEnvVarsChange,
}: SiteAdvancedTabProps) {
  const [section, setSection] = useState<SiteAdvancedSection>("database");

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset active advanced tool when switching sites
  useEffect(() => {
    setSection("database");
  }, [site.slug]);

  return (
    <div className="space-y-5">
      <div className="space-y-3">
        <p className="flex items-center gap-2 text-caption text-muted">
          <SlidersHorizontal size={14} className="shrink-0 text-faint" aria-hidden="true" />
          <span>面向进阶与开发者场景，日常维护网站通常无需修改这里的配置。</span>
        </p>

        <SegmentedControl
          aria-label="高级工具切换"
          value={section}
          onValueChange={setSection}
          options={ADVANCED_OPTIONS}
        />
      </div>

      {section === "database" && <SiteDatabaseTab key={site.slug} auth={auth} slug={site.slug} />}

      {section === "env" && (
        <SiteEnvVarsSection
          key={site.slug}
          auth={auth}
          site={site}
          envVars={envVars}
          readOnly={readOnly}
          onEnvVarsChange={onEnvVarsChange}
        />
      )}

      {section === "cron" && (
        <SiteCronTab
          key={site.slug}
          auth={auth}
          slug={site.slug}
          readOnly={readOnly || !canEdit}
        />
      )}

      {section === "logs" && <SiteLogsTab key={site.slug} auth={auth} slug={site.slug} />}

      {section === "dev" && (
        <SiteDeveloperIntegrationSection
          key={site.slug}
          auth={auth}
          site={site}
          baseDomain={baseDomain}
          readOnly={readOnly}
          canEdit={canEdit}
          onSiteUpdated={onSiteUpdated}
        />
      )}
    </div>
  );
}
