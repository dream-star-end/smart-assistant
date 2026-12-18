import {
  assertVisible,
  nodeEvidence,
  openManage,
  openSidebarEntry,
  plainClick,
  selectDialogTab,
  stage,
  tracedClick,
  tracedFill,
  tracedSelect,
} from "./scenarioHelpers.ts";
import { type ScenarioDefinition, pause } from "./types.ts";

export const MANAGE_SCENARIOS: ScenarioDefinition[] = [
  {
    featureId: "team-mode",
    async run(ctx) {
      await plainClick(ctx, 'header button[data-product-feature="agents"]');
      await assertVisible(
        ctx,
        '[role="dialog"]:has-text("选择智能体")',
        "智能体选择器已打开",
      );
      await tracedClick(
        ctx,
        '[role="dialog"] button[data-product-feature="team-mode"]',
        "选择团队模式",
      );
      await assertVisible(
        ctx,
        '[role="dialog"] button[data-product-feature="team-mode"][aria-pressed="true"]',
        "团队选项已选中",
      );
      await stage(ctx, "启用团队模式并核对队长计费说明");
      await plainClick(
        ctx,
        '[role="dialog"] button[data-product-feature="agents"]:has-text("全能助手")',
      );
      await assertVisible(
        ctx,
        'header button[data-product-feature="team-mode"][aria-label="团队模式已开启"]',
        "顶栏已常驻显示团队模式状态",
      );
      await stage(ctx, "在工作区顶栏确认团队模式与队长引擎已生效");
      await tracedClick(
        ctx,
        'header button[data-product-feature="team-mode"][aria-label="团队模式已开启"]',
        "打开团队模式状态说明",
      );
      await assertVisible(
        ctx,
        ':text("团队模式已开启：队长引擎")',
        "团队模式状态与关闭入口已显示",
      );
      await stage(ctx, "在工作区顶栏核对团队模式状态与关闭入口");
    },
  },
  {
    featureId: "memory-auto-dream",
    async run(ctx) {
      await openManage(ctx);
      await assertVisible(
        ctx,
        '[data-product-feature="memory-auto-dream"] :text("沟通偏好")',
        "长期记忆列表已加载",
      );
      await stage(ctx, "查看长期记忆与项目背景");
      await assertVisible(
        ctx,
        '[aria-label="Auto-Dream 梦境报告"]',
        "Auto-Dream 报告已加载",
      );
      await tracedClick(
        ctx,
        '[data-product-feature="memory-auto-dream"] [aria-label="Auto-Dream 梦境报告"] button',
        "打开 Auto-Dream 更新的记忆",
      );
      await stage(ctx, "展开查看本次自动复盘报告");
    },
  },
  {
    featureId: "schedules-reminders",
    async run(ctx) {
      await openManage(ctx);
      await selectDialogTab(ctx, "定时");
      await assertVisible(ctx, ':text("每日行业摘要")', "定时任务列表已加载");
      await stage(ctx, "查看任务状态与下一次执行时间");
      await tracedClick(
        ctx,
        '[data-product-feature="schedules-reminders"] button:has-text("新建")',
        "打开新建定时任务表单",
      );
      await stage(ctx, "打开新建表单配置计划与交付方式");
    },
  },
  {
    featureId: "skills-training",
    async run(ctx) {
      await openManage(ctx);
      await selectDialogTab(ctx, "技能");
      await assertVisible(ctx, ':text("evidence-research")', "技能列表已加载");
      await tracedClick(
        ctx,
        '[data-product-feature="skills-training"] button:has-text("evidence-research")',
        "打开技能详情",
      );
      await stage(ctx, "查看技能正文与版本信息");
      await tracedClick(
        ctx,
        '[data-product-feature="skills-training"] button:has-text("评测")',
        "打开评测与训练区",
      );
      await stage(ctx, "查看评测结果和训练优化入口");
    },
  },
  {
    featureId: "connectors",
    async run(ctx) {
      await openManage(ctx);
      await selectDialogTab(ctx, "插件");
      await assertVisible(ctx, ':text("产品知识库")', "已绑定插件已加载");
      await stage(ctx, "查看已绑定的 Notion 产品知识库");
      await tracedClick(
        ctx,
        '[data-product-feature="connectors"] button:has-text("Notion"), [data-product-feature="connectors"] button:has-text("绑定")',
        "查看连接器绑定入口",
      );
      await stage(ctx, "查看可绑定账号与连接器状态");
    },
  },
  {
    featureId: "marketplace-discovery",
    async run(ctx) {
      await openSidebarEntry(ctx, "marketplace-discovery", "市场");
      await assertVisible(
        ctx,
        '[role="dialog"]:has-text("AI 市场")',
        "AI 市场已打开",
      );
      await tracedFill(
        ctx,
        '[data-product-feature="marketplace-discovery"] input[placeholder*="搜索"]',
        "研究",
        "搜索研究类能力",
      );
      await pause(450);
      await assertVisible(ctx, ':text("证据研究助手")', "搜索结果已加载");
      await stage(ctx, "搜索并比较匹配的市场能力");
      await tracedClick(
        ctx,
        '[data-product-feature="marketplace-discovery"] button:has-text("证据研究助手"), [data-product-feature="marketplace-discovery"] article:has-text("证据研究助手")',
        "打开市场条目详情",
      );
      await assertVisible(
        ctx,
        '[role="dialog"] :text("适用场景")',
        "条目详情已打开",
      );
      await stage(ctx, "核对详情、适用场景与版本");
    },
  },
  {
    featureId: "marketplace-publishing",
    async run(ctx) {
      await openSidebarEntry(ctx, "marketplace-discovery", "市场");
      await selectDialogTab(ctx, "发布");
      await assertVisible(
        ctx,
        '[data-product-feature="marketplace-publishing"]',
        "发布面板已打开",
      );
      await stage(ctx, "进入公开市场的创作发布页");
      const input = ctx.page
        .locator('[data-product-feature="marketplace-publishing"] input')
        .first();
      const selector = '[data-product-feature="marketplace-publishing"] input';
      ctx.actions.push(
        await nodeEvidence(input, selector, ctx.featureId, "填写技能名称"),
      );
      await input.fill("周报整理助手");
      await stage(ctx, "填写技能定义并核对发布记录");
    },
  },
  {
    featureId: "inbox",
    async run(ctx) {
      await tracedClick(
        ctx,
        'header button[data-product-feature="inbox"][aria-label="站内信"]',
        "打开站内信",
      );
      await assertVisible(
        ctx,
        '[role="dialog"]:has-text("站内信")',
        "站内信已打开",
      );
      await stage(ctx, "查看全部服务通知");
      await tracedClick(
        ctx,
        '[role="dialog"] [role="tab"][data-product-feature="inbox"]:has-text("未读")',
        "筛选未读消息",
      );
      await tracedClick(
        ctx,
        '[role="dialog"] [data-product-feature="inbox"] button:has-text("定时任务已完成")',
        "展开一条未读通知",
      );
      await stage(ctx, "筛选未读并展开通知详情");
    },
  },
  {
    featureId: "preferences",
    async run(ctx) {
      await plainClick(ctx, 'aside button[aria-label="设置"]');
      await selectDialogTab(ctx, "偏好");
      await assertVisible(
        ctx,
        '[data-product-feature="preferences"] :text("默认模型")',
        "偏好页已加载",
      );
      await stage(ctx, "查看外观、默认模型与 Auto-Dream");
      await tracedClick(
        ctx,
        '[data-product-feature="preferences"] button:has-text("深色")',
        "切换深色主题",
      );
      await assertVisible(ctx, "html.dark", "深色主题已生效");
      await stage(ctx, "切换主题并确认界面即时生效");
    },
  },
  {
    featureId: "billing-usage",
    async run(ctx) {
      await plainClick(
        ctx,
        'aside button[data-product-feature="billing-usage"][aria-label="账号菜单"]',
      );
      await tracedClick(
        ctx,
        '[role="menuitem"][data-product-feature="billing-usage"]',
        "打开账户与计费",
      );
      await assertVisible(
        ctx,
        '[data-product-feature="billing-usage"] :text("Max")',
        "套餐与余额已加载",
      );
      await stage(ctx, "查看当前套餐与可用积分");
      await selectDialogTab(ctx, "用量");
      await assertVisible(
        ctx,
        '[data-product-feature="billing-usage"] canvas',
        "用量趋势图已加载",
      );
      await stage(ctx, "查看趋势、模型消耗与缓存命中");
    },
  },
  {
    featureId: "organization",
    async run(ctx) {
      await openSidebarEntry(ctx, "organization", "组织");
      await assertVisible(
        ctx,
        '[role="dialog"]:has-text("示例研发组")',
        "组织中心已打开",
      );
      await assertVisible(
        ctx,
        '[data-product-feature="organization"]',
        "组织概览已加载",
      );
      await stage(ctx, "查看组织成员数与共享额度");
      await selectDialogTab(ctx, "报表");
      await assertVisible(
        ctx,
        '[data-product-feature="organization"] canvas',
        "组织用量图表已加载",
      );
      await stage(ctx, "查看组织用量趋势与模型分布");
    },
  },
  {
    featureId: "feedback-support",
    async run(ctx) {
      await plainClick(ctx, 'aside button[aria-label="设置"]');
      await selectDialogTab(ctx, "反馈");
      await assertVisible(
        ctx,
        '[data-product-feature="feedback-support"] form',
        "反馈表单已打开",
      );
      await stage(ctx, "选择反馈类型并阅读隐私说明");
      await tracedSelect(
        ctx,
        '[data-product-feature="feedback-support"] select',
        "ux",
        "选择体验问题",
      );
      await tracedFill(
        ctx,
        '[data-product-feature="feedback-support"] textarea',
        "在教程中心切换章节后，希望能继续保留上次阅读位置。复现：打开教程，选择任一章节，再关闭并重新打开。",
        "填写复现步骤与期望结果",
      );
      await stage(ctx, "填写可复现描述并准备提交");
    },
  },
];
