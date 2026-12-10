import type { SiteItem } from "../../lib/sitesApi";

export type SiteAgentActionKind =
  | "custom"
  | "polish_ui"
  | "add_form_db"
  | "add_visitor_sso"
  | "add_visitor_ai"
  | "add_site_pay"
  | "add_analytics"
  | "add_cron"
  | "fix_errors"
  | "guide_dns"
  | "analyze_data"
  | "manage_cron"
  | "manage_env"
  | "upgrade_interactive";

export type SitePromptTarget = Pick<
  SiteItem,
  "title" | "slug" | "url" | "customDomain" | "customDomainStatus" | "sourceDir"
>;

export type SiteAgentPromptOptions = {
  userText?: string;
  errorSummary?: string;
  tableName?: string;
  cronJobName?: string;
  customDomain?: string;
  baseDomain?: string;
};

function resolveDisplayHost(site: SitePromptTarget, baseDomain?: string): string {
  if (site.customDomain && site.customDomainStatus === "verified") {
    return site.customDomain;
  }
  if (site.url) {
    try {
      return new URL(site.url).host;
    } catch {
      return site.url;
    }
  }
  return baseDomain ? `${site.slug}.${baseDomain}` : site.slug;
}

function formatSiteHeader(site: SitePromptTarget, baseDomain?: string): string {
  const host = resolveDisplayHost(site, baseDomain);
  const sourceDir = typeof site.sourceDir === "string" ? site.sourceDir.trim() : "";
  return sourceDir
    ? `网站「${site.title}」（${host}，源码目录：${sourceDir}）`
    : `网站「${site.title}」（${host}）`;
}

/**
 * 将用户的自然语言意图转换为高执行力且对用户友好的 AI 指令，
 * 屏蔽底层 CLI、OAuth PKCE、Cron 路径与 SQL 细节，由 Agent 自主完成改码、验证与重新上线。
 */
export function buildSiteAgentPrompt(
  site: SitePromptTarget,
  kind: SiteAgentActionKind,
  options: SiteAgentPromptOptions = {},
): string {
  const target = formatSiteHeader(site, options.baseDomain);
  const tail = "完成后请帮我验证效果并直接发布上线，同时把结果用通俗简洁的话告诉我。";

  switch (kind) {
    case "custom": {
      const text = (options.userText ?? "").trim();
      if (!text) {
        return `请帮我优化和修改${target}：`;
      }
      return `请帮我修改${target}：${text}\n\n${tail}`;
    }
    case "polish_ui":
      return `请帮我全面优化${target}的视觉设计、排版层次与手机端自适应体验，让整体更清晰、精致、好用。${tail}`;
    case "add_form_db":
      return `请帮我为${target}新增实用的在线表单或数据收集功能，并将访客提交的记录自动保存到网站内置数据表中，方便我在工作台直接查看和导出表格。${tail}`;
    case "add_visitor_sso":
      return `请帮我为${target}接入访客账号一键登录功能（使用平台原生账号登录能力），并设计自然美观的登录入口与已登录状态展示。${tail}`;
    case "add_visitor_ai":
      return `请帮我为${target}加入内置 AI 助手能力（使用平台免密钥访客 AI 能力并支持流式回复），让访客打开网站即可直接体验智能交互。${tail}`;
    case "add_site_pay":
      return `请帮我为${target}接入微信收款功能，结合站点当前内容设计清晰自然的收费入口与购买流程，并自动完成服务端下单、核价与付款后交付逻辑。${tail}`;
    case "add_analytics":
      return `请帮我为${target}的关键按钮与转化入口自动接入访客行为统计，让我能在「访问数据」里直接看到点击排行与转化效果。${tail}`;
    case "add_cron":
      return `请帮我为${target}配置一个自动定时更新任务（例如按固定时间自动刷新数据或清理过期内容），请先结合当前网站内容帮我确定最合适的更新内容和频率，然后自动写好服务端逻辑并开启定时调度。${tail}`;
    case "manage_cron": {
      const jobHint = options.cronJobName ? `关于自动任务「${options.cronJobName}」` : "关于网站的自动更新任务";
      return `请帮我调整${target}${jobHint}的执行频率或处理逻辑（我想要的具体调整是：）。完成后自动更新配置并重新发布上线。`;
    }
    case "manage_env":
      return `我需要为${target}接入外部服务或配置相关接口能力，请帮我检查网站需要哪些配置项，并指导我安全填写，无需我自己手写底层代码。`;
    case "fix_errors": {
      const summary = (options.errorSummary ?? "").trim();
      const detail = summary ? `\n\n最近捕获到的异常信息：\n${summary}` : "";
      return `请帮我排查并修复${target}最近出现的运行异常，定位根因、修复代码并确认恢复正常。${detail}\n\n${tail}`;
    }
    case "guide_dns": {
      const domain = options.customDomain || site.customDomain || "";
      const primaryHost = options.baseDomain ? `${site.slug}.${options.baseDomain}` : `${site.slug}.congjianai.com`;
      return domain
        ? `我想把自己的域名 ${domain} 绑定到${target}（指向 ${primaryHost}），请用通俗易懂的步骤教我在常见域名服务商（如阿里云、腾讯云、Cloudflare、Namecheap）里怎么添加验证记录和解析，并帮我检查是否已经生效。`
        : `我想为${target}绑定一个自己的独立域名，请用简单直白的步骤指导我完成域名绑定与解析配置。`;
    }
    case "analyze_data": {
      const tbl = options.tableName ? `「${options.tableName}」` : "已收集的记录";
      return `请帮我读取并分析${target}数据表${tbl}中的最新数据，总结关键趋势、异常项与可执行建议；如果需要整理清洗或补充统计视图，也可以直接帮我实现。`;
    }
    case "upgrade_interactive":
      return `请帮我将${target}从纯静态展示站升级为支持服务端接口与内置数据存储的互动应用（例如支持表单提交保存、动态接口或自动定时任务），请保留现有页面风格并补齐前后端能力。${tail}`;
  }
}
