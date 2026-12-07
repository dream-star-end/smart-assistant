import { describe, expect, test } from "vitest";
import { resolveSiteEditTarget } from "../../hooks/useAppWorkspaceState";
import type { SiteItem } from "../../lib/sitesApi";
import type { Session } from "../../lib/types";
import { buildSiteAgentPrompt } from "./siteAgentPrompts";

const SITE: SiteItem = {
  id: "site-prompt-1",
  slug: "demo-app",
  url: "https://demo-app.congjianai.com",
  customDomain: null,
  customDomainStatus: "none",
  customDomainTxtName: null,
  customDomainTxtValue: null,
  originSessionId: "agent:main:webchat:dm:sess-origin",
  hasServerApi: true,
  sourceDir: "/workspace/projects/demo-app",
  title: "知行实验室",
  visibility: "public",
  spaMode: true,
  fileCount: 5,
  sizeBytes: 8192,
  contentSha256: "c".repeat(64),
  edgeRevision: 2,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-28T00:00:00.000Z",
  lastPublishedAt: "2026-11-28T00:00:00.000Z",
};

describe("siteAgentPrompts & resolveSiteEditTarget", () => {
  test("buildSiteAgentPrompt formats custom and quick capability prompts with verified domain or url", () => {
    const emptyCustom = buildSiteAgentPrompt(SITE, "custom", { userText: "   " });
    expect(emptyCustom).toContain("知行实验室");
    expect(emptyCustom).toContain("demo-app.congjianai.com");
    expect(emptyCustom).toContain("/workspace/projects/demo-app");

    const filledCustom = buildSiteAgentPrompt(SITE, "custom", {
      userText: "把首页价格表改成三栏对比",
    });
    expect(filledCustom).toContain("把首页价格表改成三栏对比");
    expect(filledCustom).toContain("直接发布上线");

    expect(buildSiteAgentPrompt(SITE, "polish_ui")).toContain("视觉设计");
    expect(buildSiteAgentPrompt(SITE, "add_form_db")).toContain("内置数据表");
    expect(buildSiteAgentPrompt(SITE, "add_visitor_sso")).toContain("一键登录");
    expect(buildSiteAgentPrompt(SITE, "add_visitor_ai")).toContain("内置 AI 助手");
    expect(buildSiteAgentPrompt(SITE, "add_analytics")).toContain("访客行为统计");
    expect(buildSiteAgentPrompt(SITE, "add_cron")).toContain("自动定时更新任务");
    expect(buildSiteAgentPrompt(SITE, "manage_env")).toContain("外部服务");
  });

  test("buildSiteAgentPrompt handles verified custom domain, error summary, cron job, DNS guide, and data analysis", () => {
    const customDomainSite = {
      ...SITE,
      customDomain: "app.example.com",
      customDomainStatus: "verified" as const,
      sourceDir: null,
    };

    const fix = buildSiteAgentPrompt(customDomainSite, "fix_errors", {
      errorSummary: "[POST /api/pay 500] Database lock timeout",
    });
    expect(fix).toContain("app.example.com");
    expect(fix).toContain("Database lock timeout");
    expect(fix).not.toContain("源码目录");

    const manageCron = buildSiteAgentPrompt(SITE, "manage_cron", {
      cronJobName: "每日汇总",
    });
    expect(manageCron).toContain("每日汇总");

    const dnsWithDomain = buildSiteAgentPrompt(SITE, "guide_dns", {
      customDomain: "news.example.com",
      baseDomain: "congjianai.com",
    });
    expect(dnsWithDomain).toContain("news.example.com");
    expect(dnsWithDomain).toContain("demo-app.congjianai.com");

    const dnsWithoutDomain = buildSiteAgentPrompt(SITE, "guide_dns");
    expect(dnsWithoutDomain).toContain("绑定一个自己的独立域名");

    const analyze = buildSiteAgentPrompt(SITE, "analyze_data", {
      tableName: "signups",
    });
    expect(analyze).toContain("「signups」");
  });

  test("resolveSiteEditTarget uses natural-language prompt without exposing raw CLI commands", () => {
    const sessions: Session[] = [
      {
        id: "sess-origin",
        ownerUserId: "1",
        messageCount: 1,
        title: "Demo App",
        createdAt: 1730419200000,
        updatedAt: "2026-11-28T00:00:00.000Z",
      },
    ];

    const ownerResult = resolveSiteEditTarget(SITE, sessions);
    expect(ownerResult.sessionId).toBe("sess-origin");
    expect(ownerResult.prompt).toContain("知行实验室");
    expect(ownerResult.prompt).toContain("https://demo-app.congjianai.com");
    expect(ownerResult.prompt).not.toContain("oc-site");
    expect(ownerResult.prompt).not.toContain("slug:");

    const collabResult = resolveSiteEditTarget(
      { ...SITE, accessRole: "editor" },
      sessions,
    );
    expect(collabResult.sessionId).toBeNull();
    expect(collabResult.prompt).toContain("协作修改");
    expect(collabResult.prompt).not.toContain("oc-site");

    const customResult = resolveSiteEditTarget(SITE, sessions, "自定义指令");
    expect(customResult.sessionId).toBe("sess-origin");
    expect(customResult.prompt).toBe("自定义指令");
  });
});
