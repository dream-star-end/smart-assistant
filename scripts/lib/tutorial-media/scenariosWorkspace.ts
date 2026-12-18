import {
  assertVisible,
  centerInViewport,
  nodeEvidence,
  openManage,
  plainClick,
  selectDialogTab,
  selectRichSession,
  stage,
  tracedClick,
  tracedFiles,
  tracedFill,
} from "./scenarioHelpers.ts";
import { type ScenarioDefinition, pause } from "./types.ts";

export const WORKSPACE_SCENARIOS: ScenarioDefinition[] = [
  {
    featureId: "chat-basics",
    async run(ctx) {
      await tracedClick(
        ctx,
        'aside button[data-product-feature="chat-basics"]:has-text("新建会话")',
        "新建独立会话",
      );
      await stage(ctx, "新建会话，准备描述任务");
      await tracedFill(
        ctx,
        'textarea[data-product-feature="chat-basics"]',
        "把今天的会议整理成结论、负责人和截止时间三栏。",
        "输入清晰的交付目标",
      );
      await stage(ctx, "写清目标、字段和交付格式");
      const send = ctx.page.locator('button[aria-label="发送"]').first();
      ctx.actions.push(
        await nodeEvidence(
          send,
          'button[aria-label="发送"]',
          ctx.featureId,
          "发送任务",
        ),
      );
      await send.click();
      await assertVisible(
        ctx,
        'main :text("已根据要求整理")',
        "助手已返回完整交付",
      );
      await stage(ctx, "发送后核对助手的完整交付");
    },
  },
  {
    featureId: "session-goal",
    async run(ctx) {
      await plainClick(ctx, 'button[aria-label="更多选项"]');
      await stage(ctx, "打开输入框更多选项");
      await tracedClick(
        ctx,
        '[data-product-feature="session-goal"]',
        "打开设定目标",
      );
      await assertVisible(
        ctx,
        '[role="dialog"] :text("会话目标")',
        "目标对话框已打开",
      );
      await stage(ctx, "填写本会话要完成的事");
    },
  },
  {
    featureId: "sessions-history",
    async run(ctx) {
      await tracedFill(
        ctx,
        'input[data-product-feature="sessions-history"][aria-label="搜索标题或消息"]',
        "客户研究",
        "搜索已有项目会话",
      );
      await stage(ctx, "在侧栏搜索已有项目");
      await tracedClick(
        ctx,
        'aside [data-product-feature="sessions-history"] button:has-text("客户研究与竞品分析")',
        "切换到客户研究会话",
      );
      await assertVisible(ctx, 'main :text("对比三家产品")', "历史消息已恢复");
      await stage(ctx, "打开会话并恢复历史上下文");
    },
  },
  {
    featureId: "taskboard",
    async run(ctx) {
      await tracedClick(
        ctx,
        'aside button[data-product-feature="taskboard"][data-testid="taskboard-nav"]',
        "打开任务面板",
      );
      await assertVisible(ctx, 'h1:has-text("任务面板")', "任务面板标题已出现");
      await stage(ctx, "打开任务面板");
      await plainClick(
        ctx,
        'button[data-testid="taskboard-layout-toggle"]',
      );
      await assertVisible(
        ctx,
        'button[data-testid="taskboard-layout-toggle"][aria-label="切换到看板展示"]',
        "已切到列表展示",
      );
      await stage(ctx, "查看阶段与工单");
    },
  },
  {
    featureId: "models-reasoning",
    async run(ctx) {
      await tracedClick(
        ctx,
        'button[data-product-feature="models-reasoning"][aria-label="选择对话模型"]',
        "打开模型选择器",
      );
      await stage(ctx, "查看当前可用模型与思考档位");
      await tracedClick(
        ctx,
        '[data-product-feature="models-reasoning"] [role="menuitem"][data-collapsed-group="closed"]',
        "展开更多 GPT 模型",
      );
      await tracedClick(
        ctx,
        '[data-product-feature="models-reasoning"] [role="menuitem"][data-model-id="gpt-5.6-terra"]',
        "选择 GPT-5.6-Terra",
      );
      await assertVisible(
        ctx,
        'button[aria-label="选择对话模型"]:has-text("Terra")',
        "顶栏已显示新模型",
      );
      await stage(ctx, "确认后续消息使用所选模型");
      await tracedClick(
        ctx,
        'button[data-product-feature="models-reasoning"][aria-label="选择对话模型"]',
        "重新打开选择器核对当前模型",
      );
      await stage(ctx, "在模型列表中核对当前选择与可用范围");
    },
  },
  {
    featureId: "files-media",
    async run(ctx) {
      await tracedFiles(
        ctx,
        'input[type="file"][data-product-feature="files-media"]',
        "季度数据.xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "tutorial spreadsheet fixture",
        "选择季度数据附件",
      );
      await assertVisible(ctx, ':text("季度数据.xlsx")', "附件卡片已出现");
      await stage(ctx, "等待附件上传并确认文件卡片");
      await ctx.page
        .locator('textarea[data-product-feature="chat-basics"]')
        .fill("分析附件中的收入趋势，列出异常点和建议。");
      await pause(180);
      await stage(ctx, "在同一条消息里说明分析目标");
    },
  },
  {
    featureId: "voice-input",
    async run(ctx) {
      await tracedClick(
        ctx,
        'button[data-product-feature="voice-input"][aria-label="语音输入"]',
        "开始语音输入",
      );
      await assertVisible(
        ctx,
        'button[aria-label="停止录音"]',
        "录音状态已启动",
      );
      await stage(ctx, "开始录音并观察录音状态");
      await tracedClick(
        ctx,
        'button[data-product-feature="voice-input"][aria-label="停止录音"]',
        "停止录音并转写",
      );
      await ctx.page.waitForFunction(() =>
        (
          document.querySelector("textarea") as HTMLTextAreaElement | null
        )?.value.includes("请整理今天的会议结论"),
      );
      ctx.assertions.push("语音转写文字已进入输入框");
      await stage(ctx, "停止后校对进入输入框的转写文字");
    },
  },
  {
    featureId: "web-research",
    async run(ctx) {
      await openManage(ctx);
      await selectDialogTab(ctx, "文献");
      await assertVisible(
        ctx,
        ':text("AI 办公产品 2026 趋势报告")',
        "已加载真实文献库列表",
      );
      await stage(ctx, "进入文献库查看已解析资料");
      await tracedFiles(
        ctx,
        '[role="dialog"] input[type="file"]',
        "行业报告.md",
        "text/markdown",
        "# 行业报告\n\n这是脱敏教程资料。",
        "上传新的研究资料",
      );
      await assertVisible(ctx, ':text("已入库")', "上传资料已入库");
      await stage(ctx, "上传资料并确认解析入库");
    },
  },
  {
    featureId: "artifacts-download",
    async run(ctx) {
      await selectRichSession(ctx);
      const artifact = ctx.page
        .locator('[data-product-feature="artifacts-download"]')
        .first();
      await artifact.waitFor({ state: "visible", timeout: 8000 });
      await centerInViewport(artifact);
      ctx.assertions.push("成果文件卡片已渲染");
      await stage(ctx, "在历史消息中找到成果文件卡片");
      await tracedClick(
        ctx,
        'a[data-product-feature="artifacts-download"]',
        "下载成果文件",
      );
      await centerInViewport(artifact);
      await artifact.hover();
      await stage(ctx, "触发签名下载并保留成果卡片入口");
    },
  },
  {
    featureId: "container-web-preview",
    async run(ctx) {
      await plainClick(ctx, 'aside button:has-text("容器网页验收")');
      await assertVisible(
        ctx,
        'a[data-container-local-preview="true"]:has-text("打开 Aurora 项目看板")',
        "会话已渲染可验证的容器本地网页链接",
      );
      await stage(ctx, "在真实会话中找到容器网页预览入口");
      await tracedClick(
        ctx,
        'a[data-product-feature="container-web-preview"][data-container-local-preview="true"]',
        "打开容器内网页预览",
      );
      await assertVisible(
        ctx,
        '[data-product-feature="container-web-preview"] canvas[aria-label="可交互网页画面"]',
        "隔离浏览器预览已打开",
      );
      await ctx.page.waitForFunction(() => {
        const canvas = document.querySelector(
          '[data-product-feature="container-web-preview"] canvas',
        ) as HTMLCanvasElement | null;
        return canvas?.width === 1280 && canvas.height === 800;
      });
      ctx.assertions.push("真实预览控件已绘制容器网页画面");
      await stage(ctx, "在桌面视口验收容器内真实网页");
      await tracedClick(
        ctx,
        '[data-product-feature="container-web-preview"] button:has-text("评论")',
        "切换到元素评论模式",
      );
      const canvas = ctx.page.locator(
        '[data-product-feature="container-web-preview"] canvas[aria-label="网页画面，点按选择评论元素"]',
      );
      await canvas.click({ position: { x: 90, y: 250 } });
      await assertVisible(
        ctx,
        '[data-product-feature="container-web-preview"] textarea[aria-label="描述网页修改"]',
        "已选中页面主按钮并打开评论输入",
      );
      await tracedFill(
        ctx,
        '[data-product-feature="container-web-preview"] textarea[aria-label="描述网页修改"]',
        "改成主品牌色，移动端占满一行，并把文案改为“立即开始”。",
        "填写针对所选元素的修改意见",
      );
      await stage(ctx, "选中具体按钮并填写可执行修改意见");
      await tracedClick(
        ctx,
        '[data-product-feature="container-web-preview"] button:has-text("添加评论")',
        "保存元素评论",
      );
      await assertVisible(
        ctx,
        '[data-product-feature="container-web-preview"] button:has-text("1 条评论")',
        "评论数量已更新，页面锚点仍然可见",
      );
      await stage(ctx, "保存后核对页面锚点与评论数量");
      await tracedClick(
        ctx,
        '[data-product-feature="container-web-preview"] button:has-text("1 条评论")',
        "打开网页修改评论清单",
      );
      await assertVisible(
        ctx,
        '[role="dialog"]:has-text("网页修改评论") :text("#hero-cta")',
        "元素选择器与评论已加入修改清单",
      );
      await assertVisible(
        ctx,
        '[role="dialog"]:has-text("网页修改评论") :text("改成主品牌色")',
        "修改意见已保留在评论清单",
      );
    },
  },
  {
    featureId: "image-create-edit",
    async run(ctx) {
      await selectRichSession(ctx);
      await assertVisible(
        ctx,
        'button[data-product-feature="image-create-edit"][aria-label="编辑图片"]',
        "图片编辑入口已渲染",
      );
      await tracedClick(
        ctx,
        'button[data-product-feature="image-create-edit"][aria-label="编辑图片"]',
        "打开图片编辑器",
      );
      await assertVisible(
        ctx,
        '[role="dialog"] button[data-product-feature="image-create-edit"]:has-text("编辑")',
        "图片查看器已打开并显示编辑入口",
      );
      await stage(ctx, "在图片查看器核对下载与编辑操作");
      await tracedClick(
        ctx,
        '[role="dialog"] button[data-product-feature="image-create-edit"]:has-text("编辑")',
        "进入圈选编辑模式",
      );
      await assertVisible(
        ctx,
        '[role="dialog"] [aria-label="关闭图片编辑器"]',
        "圈选图片编辑器已打开",
      );
      await stage(ctx, "进入真实图片查看与圈选编辑界面");
    },
  },
  {
    featureId: "github-repository",
    async run(ctx) {
      await tracedClick(
        ctx,
        '[data-product-feature="github-repository"][aria-label="关联 GitHub 仓库"]',
        "打开仓库关联面板",
      );
      await assertVisible(
        ctx,
        '[role="dialog"]:has-text("GitHub")',
        "仓库关联面板已打开",
      );
      await stage(ctx, "确认 GitHub 已关联并查看仓库列表");
      await tracedClick(
        ctx,
        '[role="dialog"][data-product-feature="github-repository"] button:has-text("aurora-workspace")',
        "选择仓库",
      );
      await assertVisible(
        ctx,
        '[role="dialog"] :text("feature/tutorial")',
        "分支列表已加载",
      );
      await tracedClick(
        ctx,
        '[role="dialog"][data-product-feature="github-repository"] button:has-text("feature/tutorial")',
        "选择目标分支",
      );
      await stage(ctx, "选择仓库与目标分支");
      await tracedClick(
        ctx,
        '[role="dialog"][data-product-feature="github-repository"] button:has-text("确认绑定")',
        "确认绑定仓库与分支",
      );
      await assertVisible(
        ctx,
        '[data-product-feature="github-repository"][aria-label*="aurora-workspace"]',
        "输入框下方已显示绑定仓库",
      );
      await stage(ctx, "确认仓库已绑定到当前会话");
    },
  },
  {
    featureId: "agents",
    async run(ctx) {
      await plainClick(ctx, 'aside button:has-text("客户研究与竞品分析")');
      await assertVisible(
        ctx,
        'main :text("对比三家产品")',
        "先打开已有任务作为新建前的对照",
      );
      await tracedClick(
        ctx,
        'aside button[data-product-feature="agents"][aria-label="选择智能体后新建"]',
        "从侧栏选择智能体后新建",
      );
      await assertVisible(
        ctx,
        '[role="dialog"]:has-text("选择智能体")',
        "智能体选择器已打开",
      );
      await stage(ctx, "查看已安装的专业智能体");
      await tracedClick(
        ctx,
        '[role="dialog"] button[data-product-feature="agents"]:has-text("编程助手")',
        "切换到编程助手",
      );
      await assertVisible(ctx, 'header :text("编程助手")', "顶栏已切换智能体");
      if (
        (await ctx.page
          .locator('textarea[data-product-feature="chat-basics"]')
          .inputValue()) !== "" ||
        (await ctx.page.locator("main").innerText()).includes("对比三家产品")
      ) {
        throw new Error("选择智能体后新建应进入空白会话，不携带旧任务内容");
      }
      ctx.assertions.push("新会话输入框为空，旧任务内容未带入");
      await stage(ctx, "确认新会话使用编程助手");
      await tracedClick(
        ctx,
        'header button[data-product-feature="agents"]',
        "重新打开选择器核对当前智能体",
      );
      await stage(ctx, "在智能体目录中核对当前角色与专业说明");
    },
  },
  {
    featureId: "advisor-mode",
    async run(ctx) {
      // 与 team-mode 用不同的会话作背景：两章终帧都是顶栏状态浮层，同一会话下感知重复。
      await selectRichSession(ctx);
      await plainClick(ctx, 'header button[data-product-feature="agents"]');
      await assertVisible(
        ctx,
        '[role="dialog"]:has-text("选择智能体")',
        "智能体选择器已打开",
      );
      await tracedClick(
        ctx,
        '[role="dialog"] button[data-product-feature="advisor-mode"]',
        "选择顾问模式",
      );
      await assertVisible(
        ctx,
        '[role="dialog"] button[data-product-feature="advisor-mode"][aria-pressed="true"]',
        "顾问选项已选中",
      );
      await stage(ctx, "在智能体选择器中选择顾问并核对说明");
      await plainClick(
        ctx,
        '[role="dialog"] button[data-product-feature="agents"]:has-text("全能助手")',
      );
      await assertVisible(
        ctx,
        'header button[data-product-feature="advisor-mode"][aria-label="顾问模式已开启"]',
        "顶栏已常驻显示顾问模式状态",
      );
      await stage(ctx, "在工作区顶栏确认顾问模式与冻结型号");
      await tracedClick(
        ctx,
        'header button[data-product-feature="advisor-mode"][aria-label="顾问模式已开启"]',
        "打开顾问模式状态说明",
      );
      await assertVisible(
        ctx,
        ':text("建议必须自行验证")',
        "顾问模式状态与关闭入口已显示",
      );
      await stage(ctx, "在工作区顶栏核对顾问建议须执行者验证");
    },
  },
];
