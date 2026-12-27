import type { ProductFeatureId } from "./productCapabilities";

/** 每个一等能力都有自己的真实界面录制，禁止多个章节复用同一组媒体。 */
export type TutorialMediaKey = ProductFeatureId;

const TUTORIAL_MEDIA_V3 = new Set<TutorialMediaKey>([
  "agents",
  "artifacts-download",
  "chat-basics",
  "connectors",
  "container-web-preview",
  "files-media",
  "image-create-edit",
  "marketplace-publishing",
  "memory-auto-dream",
  "organization",
  "preferences",
  "schedules-reminders",
  "skills-training",
  "team-mode",
  "models-reasoning",
  "sessions-history",
  "advisor-mode",
  "billing-usage",
  "taskboard",
]);
const TUTORIAL_MEDIA_V4 = new Set<TutorialMediaKey>([
  "agents",
  "chat-basics",
  "sessions-history",
  "team-mode",
]);
const TUTORIAL_MEDIA_V5 = new Set<TutorialMediaKey>([
  "container-web-preview",
  "agents",
  "chat-basics",
]);
const TUTORIAL_MEDIA_V6 = new Set<TutorialMediaKey>([
  "agents",
  "connectors",
  "memory-auto-dream",
  "schedules-reminders",
  "skills-training",
]);

export const TUTORIAL_MEDIA: Record<
  TutorialMediaKey,
  { version: number; poster: string; video: string; videoMp4?: string; caption: string }
> = Object.fromEntries(
  (
    [
      ["chat-basics", "输入目标并发送，随后核对助手返回的完整交付。"],
      ["session-goal", "打开输入框“+”菜单，进入设定目标并填写本会话要完成的事。"],
      ["sessions-history", "搜索会话并切换到“客户研究”，继续已有工作。"],
      ["taskboard", "点击侧栏“任务”，进入任务面板查看阶段与工单。"],
      ["models-reasoning", "打开模型选择器，比较并切换后续消息使用的模型。"],
      ["files-media", "选择“季度数据.xlsx”，等待上传完成并看到附件卡片。"],
      ["voice-input", "开始录音、停止转写，再校对进入输入框的文字。"],
      ["web-research", "进入真实文献库，上传并查看已解析的研究资料。"],
      ["artifacts-download", "在消息中找到真实成果卡片并触发签名下载。"],
      [
        "container-web-preview",
        "打开真实容器网页预览，选中页面元素并留下修改评论。",
      ],
      ["image-create-edit", "打开生成图片，进入圈选修改并查看下载操作。"],
      ["github-repository", "关联 GitHub，选择仓库与分支并确认绑定。"],
      [
        "agents",
        "进入「更多工具 → 专家」，切换专家团与分类筛选、查看详情并定制私用专家。",
      ],
      ["team-mode", "在智能体选择器中开启团队模式并确认队长说明。"],
      ["advisor-mode", "在智能体选择器中选择顾问，并核对顶栏冻结的顾问型号。"],
      [
        "memory-auto-dream",
        "打开「设置 → 记忆」，管理长期记忆、关于我、项目记忆与自动学习开关。",
      ],
      [
        "schedules-reminders",
        "进入「我的任务 → 定时任务」，选用场景模板预填并配置周期与送达方式。",
      ],
      [
        "skills-training",
        "进入「更多工具 → 技能」，按分类浏览技能详情、安装使用并自定义技能。",
      ],
      [
        "connectors",
        "进入「更多工具 → 插件」，筛选搜索推荐插件、查看详情并管理已启用插件。",
      ],
      [
        "marketplace-discovery",
        "在 AI 市场搜索“研究”，打开条目详情核对适用场景。",
      ],
      ["marketplace-publishing", "进入创作发布，填写技能定义并查看发布记录。"],
      ["inbox", "打开站内信，筛选未读并展开一条服务通知。"],
      ["preferences", "进入偏好设置，查看默认模型与 Auto-Dream，并切换主题。"],
      ["billing-usage", "打开账户与用量，查看余额、趋势和模型消耗。"],
      ["organization", "进入组织中心，查看成员、共享额度与用量报表。"],
      ["feedback-support", "选择反馈类型，填写复现步骤并看到提交准备状态。"],
    ] as const
  ).map(([id, caption]) => [
    id,
    {
      version: TUTORIAL_MEDIA_V6.has(id)
        ? 6
        : TUTORIAL_MEDIA_V5.has(id)
          ? 5
          : TUTORIAL_MEDIA_V4.has(id)
            ? 4
            : TUTORIAL_MEDIA_V3.has(id)
              ? 3
              : 2,
      poster: `/tutorials/${id}.webp`,
      video: `/tutorials/${id}.webm`,
      ...(TUTORIAL_MEDIA_V6.has(id) ? { videoMp4: `/tutorials/${id}.mp4` } : {}),
      caption,
    },
  ]),
) as Record<
  TutorialMediaKey,
  { version: number; poster: string; video: string; videoMp4?: string; caption: string }
>;
