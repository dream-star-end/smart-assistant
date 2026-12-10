import type { ProductFeatureId } from "./productCapabilities";

export const TUTORIAL_CATALOG_SCHEMA = 2;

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

export type TutorialStep = { title: string; body: string; image?: string };

export type TutorialTopic = {
  featureId: ProductFeatureId;
  contentVersion: number;
  intro: string;
  outcome: string;
  scenarios: readonly string[];
  steps: readonly TutorialStep[];
  tips: readonly string[];
  cautions: readonly string[];
  example?: string;
  media: TutorialMediaKey;
  related: readonly ProductFeatureId[];
};

export const TUTORIAL_TOPICS = {
  "chat-basics": {
    featureId: "chat-basics",
    contentVersion: 16,
    intro:
      "从简不是只回答一句话的聊天框，而是能持续执行任务的工作区。顶栏常驻当前专家角色，输入框底栏左侧提供附件与「+」扩展菜单、右侧就近提供模型切换与发送控制。你可以像给同事派活一样说明目标、材料、限制和交付格式；过程中会看到思考、工具、进度与阶段结果，任务结束后还能继续追问或修改。",
    outcome: "把一个模糊想法变成可核验、可继续迭代的完整交付。",
    scenarios: [
      "写报告、方案与邮件",
      "分析数据或排查问题",
      "连续多轮修改同一份成果",
    ],
    steps: [
      {
        title: "新建任务，先说结果",
        body: "侧栏点击“新建会话”进入空白任务（也可使用快捷键或命令面板新建）；需要专业助手时，点它右侧的下拉箭头“选择专家后新建”。第一句先讲清最终想拿到什么，例如“一页汇报稿”或“一份可运行脚本”；行首输入 `/` 可唤出快捷命令补全（如 `/btw`、`/ask`、`/swarm`）。",
      },
      {
        title: "补充材料与约束",
        body: "告诉它受众、期限、格式、不能做什么；图片和常见文件可直接粘贴或拖拽到输入框，也可点回形针按钮「添加附件」上传。需要本会话始终对准同一目标时，再用“+”菜单里的设定目标。",
      },
      {
        title: "观察执行而不是反复催促",
        body: "任务运行时在过程时间线展开步骤即可直达工具详情；确需改方向时再点「停止」。想补一句但不打断本轮，可点「排队发送」等本轮结束后自动发出。可在侧栏活态区或设置里开启桌面通知，存在待拍板任务时浏览器标签标题也会亮起角标。",
      },
      {
        title: "看清选择卡再点",
        body: "助手可能投递选项卡（present_options）。那是可点击的选择题，不是普通说明文字；点一项即把选择交回当前任务。",
      },
      {
        title: "用反馈完成最后一公里",
        body: "对结果指出具体问题，或用回复下方的动作行和「⋯」更多操作里的重新生成、继续、点赞/点踩，让下一轮更贴近预期。",
      },
    ],
    tips: [
      "复杂任务写清“完成标准”，比堆很多提示词更有效。",
      "一次会话尽量围绕同一个目标，相关上下文会自然延续。",
    ],
    cautions: [
      "涉及转账、发布、删除数据等外部动作，执行前仍应核对确认。",
      "附件上传失败会标红并给出重试入口，这时发送会被拦住：先重试或移除该附件，避免正文发出去而附件没跟上。",
    ],
    example:
      "把这份会议记录整理成：结论、待办、负责人、截止时间四部分；不确定的信息标出来，不要猜。",
    media: "chat-basics",
    related: ["files-media", "models-reasoning", "session-goal"],
  },
  "session-goal": {
    featureId: "session-goal",
    contentVersion: 4,
    intro:
      "会话目标把本会话要完成的事写成一条可暂停、可完成的约束，而不是只靠第一句提示词。入口统一收敛在输入框左下角“+”菜单（无目标时点击“会话目标”将在输入框内激活行内目标草稿标签）。目标可以带 Token 或积分预算；接近预算时会提醒，但不会自动停掉正在跑的任务。在输入框底部换模型后续跑仍会带上这条目标。",
    outcome: "让长任务始终对准同一目标，并能在中途暂停、恢复或主动完成。",
    scenarios: [
      "一次会话只推进一个明确交付",
      "给长任务加上用量预算",
      "暂停当前目标、稍后再从同一会话继续",
    ],
    steps: [
      {
        title: "打开设定目标",
        body: "点击输入框“+”，选择“设定目标”。没有目标时文案是“设定目标”，已有目标时显示“目标”和一个状态点。",
      },
      {
        title: "写清要完成的事",
        body: "用一两句说明最终交付、完成标准和不能做的事。这会注入后续引擎的工作说明，比反复在对话里重申更稳。",
      },
      {
        title: "按需加预算",
        body: "Token 或积分预算都是软提醒。到 80% 会变色提示，不会因此阻断发送或中止运行中的任务。",
      },
      {
        title: "管理目标生命周期",
        body: "进行中的目标可暂停、恢复、标记完成或清除。完成表示本会话目标达成；清除后下一条消息不再带这条约束。",
      },
    ],
    tips: [
      "一个会话一个主目标；换题目时先完成或清除，再写新的。",
      "目标写“交付什么、怎样算完”，比写一长串提示词更有效。",
    ],
    cautions: [
      "目标不会代替你确认转账、发布、删数据等外部动作。",
      "预算到点只提醒，不会自动停止；需要停时请手动暂停或点停止。",
    ],
    example:
      "本会话只做：把会议记录整理成结论、待办、负责人、截止时间四栏；不确定的标出来，不要猜。积分预算 200。",
    media: "session-goal",
    related: ["chat-basics", "taskboard", "models-reasoning"],
  },
  "sessions-history": {
    featureId: "sessions-history",
    contentVersion: 5,
    intro:
      "每个会话都保留自己的专家、上下文和任务轨迹。侧栏可搜索、切换、重命名和删除会话；登录同一账号后，服务端保存的消息与团队结果会在其他设备恢复，长会话还可以按需从云端加载更早记录，顶栏右上角「⋯」菜单可进行会话内查找与分享。",
    outcome: "把不同项目分开管理，并在刷新或换设备后继续原来的工作。",
    scenarios: [
      "按客户或项目建立独立会话",
      "回看旧交付与请求 ID",
      "跨电脑继续长任务",
    ],
    steps: [
      {
        title: "新任务先新建会话",
        body: "点击侧栏“新建会话”或使用 Ctrl/⌘+K，避免把无关项目混在一起。",
      },
      {
        title: "用清晰标题整理",
        body: "首条消息后会生成标题；重要会话可手动重命名，方便侧栏搜索。",
      },
      {
        title: "切换与恢复",
        body: "点击任一会话即可恢复历史；超长历史顶部出现入口时，可继续从云端加载更早内容。",
      },
      {
        title: "谨慎删除",
        body: "删除会话会从账号中移除该会话及其可恢复历史，不等同于仅从侧栏隐藏。",
      },
    ],
    tips: [
      "一个会话一个主目标，检索和续接都更准确。",
      "可收藏式保留关键会话：用统一前缀重命名，例如“客户A｜季度复盘”。",
    ],
    cautions: ["删除不可当作临时归档使用；需要保留的成果请先下载。"],
    media: "sessions-history",
    related: ["chat-basics", "artifacts-download", "taskboard"],
  },
  "taskboard": {
    featureId: "taskboard",
    contentVersion: 4,
    intro:
      "侧栏「工作台 → 我的任务」打开任务面板（含任务看板、定时任务与事件触发）。工单按阶段推进，每个阶段可以绑定专业 agent（如调研、编码、审查）。它适合需要拆步、等人确认或跨会话跟踪的工作；日常一问一答仍用普通对话即可。",
    outcome: "把一件大事拆成可跟踪的阶段，并让对应专业助手在各自站点推进。",
    scenarios: [
      "把需求拆成待办、进行中、待确认",
      "让阶段专业 agent 接手调研或编码",
      "在面板里查看委派进度后再回到对话",
    ],
    steps: [
      {
        title: "打开我的任务",
        body: "点击侧栏「工作台 → 我的任务」。这是一等导航，不是设置里的隐藏项。",
      },
      {
        title: "看清阶段而不是只看列表",
        body: "默认看板按流水线阶段排列。积压是还没开工的单；待确认需要你拍板后才会继续。",
      },
      {
        title: "让阶段 agent 做事",
        body: "每个阶段可以指定专业助手。开工后它在该阶段执行；你可在工单评论里补充约束，不必另开互不相干的会话。",
      },
      {
        title: "把对话和面板一起用",
        body: "复杂执行仍可回到对话看工具卡和委派直播。面板负责状态与阶段，对话负责当场材料与追问。",
      },
    ],
    tips: [
      "一件事一张单；不要把无关项目堆进同一张工单。",
      "需要人点头的步骤放到待确认，而不是让助手自行跳过。",
    ],
    cautions: [
      "阶段 agent 按各自模型计费；并行多个阶段时总消耗通常高于单会话。",
      "破坏性动作（取消、退回）在菜单里，不在卡片第一层，避免误触。",
    ],
    example:
      "新建一张功能单：给官网加导出按钮。调研阶段查现有下载入口，编码阶段改仓库并跑测试，待确认阶段等我看完 diff 再合并。",
    media: "taskboard",
    related: ["agents", "team-mode", "session-goal"],
  },
  "models-reasoning": {
    featureId: "models-reasoning",
    contentVersion: 11,
    intro:
      "输入框底栏右侧的模型选择器决定本会话下一条任务由哪个模型执行；设置里的默认模型和思考深度决定新会话的起点。当前可选范围包含 GPT、DeepSeek、GLM、官方 Grok、Antigravity 和 Cursor 家族。选单内以横向分段胶囊切换协作模式（支持蜂群的模型可一键切换单兵 / 蜂群，开启后模型胶囊会点亮蜂群标识）、思考、速度与上下文档位；伴随的快问小窗默认继承当前主模型，不再静默降级弱模型。",
    outcome: "按任务难度选择合适模型，在响应速度、质量与积分消耗之间取得平衡。",
    scenarios: [
      "快速润色与摘要",
      "复杂规划、数学或代码审查",
      "对同一方案做第二模型复核",
    ],
    steps: [
      {
        title: "先用默认模型",
        body: "日常任务无需频繁切换；只有质量或速度不符合预期时再调整。",
      },
      {
        title: "按家族与横向分段胶囊切档",
        body: "先选家族与具体模型（支持蜂群的型号在行内带有蜂群微标），再在参数区一键切换协作模式（单兵 / 蜂群）、思考档、速度档（Fast / Ultrafast）与上下文。桌面端从输入坞底栏向上展开选单，窄屏点击模型胶囊后列表从底部弹出。",
      },
      {
        title: "切换只影响后续消息",
        body: "已生成内容不会重算；若想对比，可切换模型后明确要求“独立复核上面的结论”。",
      },
      {
        title: "把常用组合设为默认",
        body: "进入设置 → 偏好，保存默认模型与思考深度，后续新会话自动继承。",
      },
    ],
    tips: [
      "模型越强不代表所有任务都更划算，批量简单处理优先选择速度与成本。",
      "窄屏时输入坞底栏右侧展示紧凑模型胶囊，点击从底部弹出完整选单。圆桌模式支持跨家族模型与已安装专家共同讨论，结案后可一键转蜂群或单兵执行。外接 API 的 Haiku 4.5 是单档型号，无需选择思考档位；这不代表所有聊天入口均已开放该型号。",
    ],
    cautions: ["高思考深度通常耗时和积分更多；切换前可先查看账户用量。"],
    media: "models-reasoning",
    related: ["billing-usage", "team-mode", "preferences"],
  },
  "files-media": {
    featureId: "files-media",
    contentVersion: 8,
    intro:
      "图片与常见文档可直接粘贴或拖拽到输入框（任务生成进行中同样支持拖拽准备下一轮材料），也可点击输入框底栏左下角回形针按钮「添加附件」上传 PDF、Word、Excel、音视频与文本文件；上传进度以紧凑附件标签展示，图片可预览，失败的附件可单独重试或移除。",
    outcome: "直接让 AI 阅读真实材料，而不是复制粘贴后丢失格式与上下文。",
    scenarios: [
      "分析表格与合同",
      "总结 PDF 或录音",
      "根据图片排查问题或生成说明",
    ],
    steps: [
      {
        title: "先添加附件",
        body: "图片与通用文件可直接粘贴或拖拽进输入框（生成中也能拖入排队），也可点击回形针按钮「添加附件」多选上传，等待每个附件显示完成。",
      },
      {
        title: "说明材料角色",
        body: "明确哪个文件是数据、模板或参考，以及要读取的页、表、字段或时间段。",
      },
      {
        title: "写清交付格式",
        body: "例如要求生成新 Excel、带引用的报告、对比表，或只回答问题不改原文件。",
      },
      {
        title: "核对结果并下载",
        body: "重点检查关键数字、页码与文件名；AI 生成的成果从消息卡片下载保存。",
      },
    ],
    tips: [
      "文件名写得有意义，多个附件时更容易准确引用。",
      "大文件先说明关注范围，能减少无关读取和积分消耗。",
    ],
    cautions: [
      "不要上传无权处理的个人隐私、密钥或第三方机密；敏感内容先脱敏。",
    ],
    example:
      "读取“销售明细.xlsx”的订单表，按地区和月份汇总收入，并把异常退款写到一个新工作表。",
    media: "files-media",
    related: ["artifacts-download", "image-create-edit", "web-research"],
  },
  "voice-input": {
    featureId: "voice-input",
    contentVersion: 5,
    intro:
      "支持麦克风的浏览器会在输入框底栏右下角（模型选择胶囊与发送按钮之间）显示语音按钮。录音停止后，语音先转成可编辑文字写入输入框，不会自动发送；你可以补充数字、专有名词和格式要求，再亲自确认提交。",
    outcome: "在移动端或灵感快速出现时，用口述完成长任务描述。",
    scenarios: ["移动端口述需求", "会后快速记录待办", "输入长背景而不方便打字"],
    steps: [
      {
        title: "允许麦克风权限",
        body: "首次点击语音按钮时，在浏览器权限提示中选择允许。",
      },
      {
        title: "完整说完一段",
        body: "尽量按“背景—目标—限制—交付”顺序口述，点击麦克风停止。",
      },
      {
        title: "校对转写",
        body: "重点修改人名、金额、日期、缩写和中英文混排内容。",
      },
      {
        title: "确认后发送",
        body: "转写只进入输入框；检查无误后再点发送，平台不会替你自动提交。",
      },
    ],
    tips: [
      "安静环境、分句清楚会提高转写准确度。",
      "遇到权限失败可在浏览器地址栏的网站设置里重新开放麦克风。",
    ],
    cautions: ["公共场所口述敏感信息前先确认周边环境。"],
    media: "voice-input",
    related: ["chat-basics", "files-media", "preferences"],
  },
  "web-research": {
    featureId: "web-research",
    contentVersion: 7,
    intro:
      "专家可以搜索公开网页、提取页面与文档、检索论文并整理引用。检索到的论文会以文献检索卡片出现在对话里，回答中的来源卡片与右侧会话工作区均可打开核对，适合需要时效性和证据链的任务。",
    outcome: "得到带来源、能回查的调研结论，而不是只有一段无法验证的概括。",
    scenarios: [
      "行业与竞品调研",
      "论文综述与证据汇总",
      "核对近期政策、价格或产品变化",
    ],
    steps: [
      {
        title: "限定问题和时间范围",
        body: "说明地区、行业、日期截止点和需要排除的来源。",
      },
      {
        title: "要求证据格式",
        body: "让它逐条附来源、发布时间与关键事实，区分事实、推断和建议。",
      },
      {
        title: "抽查原文",
        body: "打开引用卡片核对最关键的数字和结论，不把搜索摘要直接当最终事实。",
      },
      {
        title: "把资料带进对话",
        body: "会反复使用的论文或资料，直接作为附件上传到对话里，让它在此基础上继续检索和引用。",
      },
    ],
    tips: [
      "要求优先官方、论文或一手资料，能显著提高可信度。",
      "告诉 AI 哪些来源不可访问时，要求明确标注而不是补猜。",
    ],
    cautions: ["医疗、法律、金融等高风险结论必须再由专业人士或权威原文确认。"],
    example:
      "调研近 30 天国内主流 AI 办公产品的新功能，只引用官方公告；按产品、变化、发布日期、来源链接做表。",
    media: "web-research",
    related: ["files-media", "artifacts-download", "skills-training"],
  },
  "artifacts-download": {
    featureId: "artifacts-download",
    contentVersion: 6,
    intro:
      "AI 可以把结果写成文件、代码、网页、图表、Office 文档或其他可下载成果。消息里的文件卡与交付清单支持一键在右侧会话工作区（也可点顶栏右侧会话工作区图标打开）定位预览与批注，其余文件可直接下载后用对应软件核对。",
    outcome: "从“得到建议”升级为“拿到能直接使用的文件”。",
    scenarios: [
      "生成报告、PPT、Excel、Word",
      "交付网页或代码项目",
      "下载图片、图表与数据文件",
    ],
    steps: [
      {
        title: "开头约定文件格式",
        body: "明确需要 .docx、.xlsx、.pptx、PDF、压缩包或网页，避免只得到文本说明。",
      },
      {
        title: "先在右侧会话工作区定位预览",
        body: "点击消息文件卡或交付物上的预览入口即可在右侧会话工作区定位打开，支持长文档目录跳转、表格/幻灯片与全屏阅读。",
      },
      {
        title: "下载并本地打开",
        body: "点击下载，使用对应软件验证公式、版式、链接和可编辑性。",
      },
      {
        title: "连续批注而非重做",
        body: "在会话工作区添加多处批注会顺序追加到输入框草稿而不覆盖前文，让 AI 在同一会话里精准修订并交回新版本。",
      },
    ],
    tips: [
      "要求同时附一段变更摘要，方便比较多个版本。",
      "重要成果下载到自己的长期存储，不把会话当唯一文件库。",
    ],
    cautions: [
      "浏览器可能拦截新标签或下载；看到提示时允许当前站点打开或保存文件。",
    ],
    media: "artifacts-download",
    related: ["files-media", "container-web-preview", "sessions-history"],
  },
  "container-web-preview": {
    featureId: "container-web-preview",
    contentVersion: 7,
    intro:
      "当专家在你的运行容器里启动开发服务器并给出 localhost、127.0.0.1 或 0.0.0.0 地址时，直接点击带“容器预览”标识的链接即可在桌面端右侧会话工作区并排打开原生清晰预览（移动端自动全屏呈现），桌面端也可一键展开全屏查看。平台会为本次会话自动分配隔离的临时域名，让网页 DOM 在浏览器里直接渲染和交互；不可用时会自动切换兼容预览。你可随时切换桌面或移动视口，并点选具体元素逐条留下修改评论。",
    outcome:
      "在同一条开发闭环里完成真实页面验收、精确元素标注和可执行的修改反馈。",
    scenarios: [
      "检查 AI 刚启动的前端页面",
      "逐个标注布局、文案与样式问题",
      "对比桌面端和移动端适配效果",
    ],
    steps: [
      {
        title: "让专家启动网页并给出地址",
        body: "要求它在容器内运行开发服务器，并在回复中提供完整的 HTTP(S) loopback 地址和端口。",
      },
      {
        title: "点击“容器预览”链接",
        body: "平台会签发一次性授权并自动建立本次会话专用的临时域名；它只转发当前用户容器的目标端口，外部网址和平台管理端口不会进入该通道。",
      },
      {
        title: "操作页面并切换设备",
        body: "在“原生清晰预览”中直接点击、滚动和输入；桌面宽屏默认嵌入右侧会话工作区方便对照左侧对话，点顶栏展开按钮即可切入全屏（移动端默认全屏，空闲后工具自动收起，点右上角“…”可随时唤出）。需要对照时再用桌面/移动按钮重新载入另一视口，检查响应式布局和触控目标。若页面未就绪，等待自动回退或在控制栏中切换兼容预览。",
      },
      {
        title: "选择元素并提交修改评论",
        body: "切到“选元素评论”，点选具体元素、写下期望修改，可累计多条；最后添加到输入框，确认内容后再发送给专家实现并复测。",
      },
    ],
    tips: [
      "尽量选择最具体的按钮、标题或容器，并在评论里同时写明预期效果和设备范围。",
      "一次预览最多保留 20 条评论；可先编辑或删除重复项，加入输入框后也能继续修改。",
    ],
    cautions: [
      "加入对话时不会附带截图，只会写入页面地址、元素选择器、可见文本、位置和你的评论；依赖外部跨域资源的本地页面可能显示不完整。",
      "临时域名仅在当前预览会话内有效；浏览器不支持分区 Cookie 或临时通道异常时，平台会使用兼容预览，清晰度和操作延迟可能略有差异。",
    ],
    example:
      "启动前端后给我可访问地址。我会在移动视口标注需要修改的导航和主按钮；收到元素评论后直接改源码、跑测试并重新启动页面验证。",
    media: "container-web-preview",
    related: ["github-repository", "artifacts-download", "chat-basics"],
  },
  "image-create-edit": {
    featureId: "image-create-edit",
    contentVersion: 5,
    intro:
      "在支持 Image 2 的 GPT 模型下，可以用自然语言生成图片，也可以打开已有图片进行评论、圈选和局部修改。图片编辑会保留你的原图语境，圈选区域越准确，修改越可控。",
    outcome: "完成从概念图到局部修订、导出成品的一条闭环。",
    scenarios: [
      "营销配图与概念草图",
      "修改局部文字、颜色或物体",
      "对截图圈选并提出意见",
    ],
    steps: [
      {
        title: "选择支持的 GPT 模型",
        body: "若编辑入口不可用，先在输入框底部切换到支持 Image 2 的模型。",
      },
      {
        title: "描述画面与用途",
        body: "写清主体、构图、风格、比例、文字与使用场景；需要透明背景也要明确提出。",
      },
      {
        title: "圈选局部再修改",
        body: "打开图片，进入圈选编辑，覆盖需要变动的区域并说明要保留的内容。",
      },
      {
        title: "放大核对并下载",
        body: "检查文字、手部、边缘和品牌元素，满意后下载原图；不满意可继续小步迭代。",
      },
    ],
    tips: [
      "一次只改一类问题，比“全部优化一下”更容易保持其余区域不变。",
      "写明“不改人物、不改构图”等保留约束。",
    ],
    cautions: [
      "生成图片按平台规则计费；版权、肖像和商标用途由使用者最终确认。",
    ],
    example:
      "生成一张 16:9 的产品发布会主视觉：深蓝背景、中心是一台轻薄笔记本、右侧留标题区，不要出现品牌 logo。",
    media: "image-create-edit",
    related: ["files-media", "models-reasoning", "artifacts-download"],
  },
  "github-repository": {
    featureId: "github-repository",
    contentVersion: 6,
    intro:
      "把 GitHub 账号授权给平台后，可为当前会话绑定一个仓库和分支。专家会在绑定的真实代码上下文中查看文件、运行构建和测试，并按你的授权与指令提交或推送改动。仓库绑定按会话隔离，桌面端与移动端统一从输入框左下角“+”菜单进入，绑定后会在输入框上方显示当前仓库胶囊。",
    outcome: "让编程任务直接落到仓库和分支，而不是只返回一段孤立代码。",
    scenarios: [
      "修复 Bug 并跑测试",
      "实现功能后提交分支",
      "审查仓库结构与性能问题",
    ],
    steps: [
      {
        title: "连接 GitHub",
        body: "点击输入框下方仓库入口，在仓库对话框中完成 GitHub OAuth 授权及仓库、分支选择；关闭对话框会返回当前会话。",
      },
      {
        title: "选仓库与分支",
        body: "搜索仓库，确认公开/私有属性和默认分支，再绑定到当前会话。",
      },
      {
        title: "说明改动边界",
        body: "写清目标文件、验收命令、能否改依赖、是否允许提交和推送。",
      },
      {
        title: "检查差异与测试",
        body: "让 AI 汇报改动文件、测试结果和提交信息；在 GitHub 上复核后再合并。",
      },
    ],
    tips: [
      "生产仓库优先使用独立任务分支。",
      "把测试命令和“不要触碰”的目录写进首条任务。",
    ],
    cautions: [
      "授权范围由 GitHub 页面显示；不再使用时可解绑账号或解除当前会话绑定。",
    ],
    example:
      "在当前仓库修复移动端导航溢出；不要升级依赖，补回归测试，构建通过后提交到新分支，不要直接合并。",
    media: "github-repository",
    related: ["agents", "artifacts-download", "team-mode"],
  },
  agents: {
    featureId: "agents",
    contentVersion: 11,
    intro:
      "专家是一套长期稳定的领域角色、工作方式和专属工具组合。在侧栏「更多工具 → 专家」可按场景探索单兵专家与多专家协同团，查看人设与权限后一键召唤进入对话，也能随时定制自己的私用专家。",
    outcome: "把专业任务交给更懂该领域、配有合适模型与工具的专属专家或专家团。",
    scenarios: [
      "编程研发、科研学术与效率商研等专业任务",
      "固定输出语气、分析框架与交付规范",
      "用多专家协同团分阶段推进复杂工作",
    ],
    steps: [
      {
        title: "浏览场景合集与多专家协同团",
        body: "从侧栏「更多工具 → 专家」进入，通过顶部四大场景卡快速发现常用组合，或切换到「专家团」页签查看多专家协同团队。",
        image: "/tutorials/steps/agents-step-1.webp",
      },
      {
        title: "按领域分类或关键词筛选专家",
        body: "在「专家」页签按「科研学术」「软件研发」「效率办公」等分类胶囊筛选，或在顶部搜索框输入任务关键词快速定位。",
        image: "/tutorials/steps/agents-step-2.webp",
      },
      {
        title: "查看专家详情并一键召唤",
        body: "点进卡片核对能力介绍、绑定模型、工具权限与人设指令摘要，点击底部「召唤专家」即可带入对话；若提示插件待授权，按引导完成授权即可使用。",
        image: "/tutorials/steps/agents-step-3.webp",
      },
      {
        title: "定制私用专家与管理「我的专家」",
        body: "点击右上角「+ 添加专家」可让 AI 帮你定制或手动新建私用专家；点击顶部「我的专家」集中管理已安装与自建角色，也可在对话顶栏随时切换。",
        image: "/tutorials/steps/agents-step-4.webp",
      },
    ],
    tips: [
      "同一项目尽量保持一个主专家，日常综合问题继续用全能助手更顺手。",
      "专家决定角色与工作方式，技能则提供可复用的专项流程，两者可以配合使用。",
    ],
    cautions: ["召唤或安装社区专家前，建议先在详情页查看绑定模型、工具权限与依赖插件。"],
    example: "帮我定制一位「技术架构评审专家」，擅长排查高并发瓶颈并给出可执行改造清单。",
    media: "agents",
    related: ["team-mode", "advisor-mode", "marketplace-discovery"],
  },
  "team-mode": {
    featureId: "team-mode",
    contentVersion: 10,
    intro:
      "圆桌模式以去中心化方式集结多位跨家族模型或已安装专家围绕议题展开讨论：首轮独立盲投、多轮交锋辩论，并由 Carbon 独立裁判沉淀共识、分歧与待拍板事项。讨论过程不直接修改文件，结案后可一键转蜂群或单兵执行。",
    outcome: "让跨家族专家充分盲投碰撞，沉淀结构化活体白板与可执行决议书。",
    scenarios: ["架构方案与技术路线评审", "复杂产品与商业决策辩论", "多视角风险排查与权衡"],
    steps: [
      {
        title: "可按需准备专属专家",
        body: "默认会自动搭配不同家族模型与互补视角；若想让已安装的领域专家入席，可先在「市场」或「专家」准备好成员，也可在讨论中随时点击「+ 邀人」动态加席。",
      },
      {
        title: "在模型选择器开启圆桌模式",
        body: "点击输入框底部的模型选择器，在「协作方式（单人 / 顾问 / 圆桌 / 蜂群）」里点圆桌。开启后顶栏与模型胶囊均会展示圆桌标识，全能助手及其他顶层专家均可使用。",
      },
      {
        title: "抛出议题并作为主席随时介入",
        body: "发出议题后，成员先独立盲投再统一亮牌交锋。你可在圆桌看板里查看活体白板、随时插话或 `@点名` 追问，也可以点「再辩一轮」或「拍板结案」。",
      },
      {
        title: "结案后一键转执行或存入待办",
        body: "圆桌结案会自动产出决议书；点击「转蜂群并行执行」「转单兵执行」即可预填执行指令并附带决议引用芯片，或点击「存为任务待办」落入任务面板。",
      },
    ],
    tips: [
      "简单问答不要开圆桌模式，单人模式更快更省。",
      "讨论中可随时增减席位，针对关键分歧点名追问能更快收敛。",
    ],
    cautions: [
      "圆桌各席位按实际调用模型计费，总消耗通常高于单人模式。停止本轮会暂停在途调用并保留当前讨论与白板。",
    ],
    media: "team-mode",
    related: ["agents", "billing-usage", "marketplace-discovery"],
  },
  "advisor-mode": {
    featureId: "advisor-mode",
    contentVersion: 11,
    intro:
      "顾问模式为当前助手配一个只出主意的顾问。主模型不会因此被切换。Grok、Codex、Cursor、GLM、MiniMax 都可以开启。需要时主模型向顾问提问。顾问只能给建议，不能改文件、跑命令或再派人。建议必须由执行者用证据验证后才交付，不能替代审批或正式审查。",
    outcome: "在不换主模型的前提下获得第二意见，并由主模型负责核验与执行。",
    scenarios: ["方案取舍需要第二意见", "主模型想核对实现约束", "对照普通/顾问/更强主模型的质量与费用"],
    steps: [
      {
        title: "打开模型选择器",
        body: "点击输入框底部的模型选择器，在「协作方式（单人 / 顾问 / 团队 / 蜂群）」四段开关中找到「顾问」。全能助手及其他顶层专家均可开启。",
      },
      {
        title: "选择顾问",
        body: "点「顾问」并在下方选择顾问型号。主模型保持不变，这些主模型都可以开。新会话必须先正常创建，才能保存协作方式。若「顾问」灰色不可选，说明当前没有可用顾问。已有会话会先尝试恢复原顾问；确认不可用时，会提示并由当前主模型继续本次任务。正文、附件和主模型不变，不会自动换顾问或开启团队。",
      },
      {
        title: "核对顶栏固定配置",
        body: "顶栏顾问标识与模型胶囊微标会显示本回合固定使用的顾问配置（窄屏与三栏工作台下自动收为紧凑胶囊，点击仍可查看详情与一键关闭）。发送、排队、失败重试和刷新都沿用这次选择，后续改协作方式或默认设置不会改写已经发出的原回合。",
      },
      {
        title: "阅读建议并自行验证",
        body: "对话里的「咨询顾问」卡片会显示问了什么、意见、状态和实际型号。用量未返回时标明未返回，不会填 0。本轮只有一个停止入口。主模型必须对照证据决定是否采纳；错误建议应被驳回。",
      },
    ],
    tips: [
      "只在需要第二意见时开顾问，简单问答用单人即可。",
      "可以把「同时设为新对话的默认协作方式」勾上，但那只改默认，不会覆盖已经保存的会话设置，也不会改写原回合。",
    ],
    cautions: [
      "Grok、Codex、Cursor、GLM、MiniMax 都可以开顾问。认不出来的会话会直接说明不能用，不会偷偷换主模型。",
      "顾问按实际型号计费，不承诺比单人更省。",
      "顾问意见不是审批通过，也不能代替正式代码审查。",
    ],
    media: "advisor-mode",
    related: ["team-mode", "agents", "billing-usage"],
  },
  "memory-auto-dream": {
    featureId: "memory-auto-dream",
    contentVersion: 14,
    intro:
      "长期记忆帮你把稳定事实、沟通偏好和项目规范沉淀下来，后续对话自动按需参考。打开左下角「设置 → 记忆」，即可在「长期记忆 / 关于我 / 项目记忆」三个页签中随时查看、编辑、收纳，并管理自动学习与记忆回收站。",
    outcome: "让所有专家持续记住真正有用的长期背景，且每条记忆都透明可控、随时可改。",
    scenarios: [
      "记住职业背景、沟通风格与输出偏好",
      "沉淀项目技术栈与团队长期约定",
      "自动提炼对话要点并随时清理过期信息",
    ],
    steps: [
      {
        title: "认识「设置 → 记忆」三层结构",
        body: "打开左下角「设置 → 记忆」，在「长期记忆」「关于我」「项目记忆」三个页签间切换：长期记忆按需召回，关于我由所有专家共享，项目记忆归属具体项目。",
        image: "/tutorials/steps/memory-auto-dream-step-1.webp",
      },
      {
        title: "点「+ 记住」手动新增或对话中直接记录",
        body: "点击右上角「+ 记住」，选择偏好、项目、纠偏或资料分类并填写内容即可保存；平时在对话里直接说“请记住：……”，专家也会自动写入。",
        image: "/tutorials/steps/memory-auto-dream-step-2.webp",
      },
      {
        title: "搜索、筛选、编辑与批量整理",
        body: "使用搜索框与「偏好 / 项目 / 纠偏 / 资料 / 即将过期」分类胶囊快速定位，点击单条卡片即可在右侧抽屉编辑、收纳或删除，也可开启「批量」模式一键整理。",
        image: "/tutorials/steps/memory-auto-dream-step-3.webp",
      },
      {
        title: "管理「自动学习」开关、回收站与命中诊断",
        body: "点击右上角「自动学习」状态胶囊开关后台自动提炼、查看整理回执或在记忆回收站恢复已收纳记忆；点「⋯ → 命中统计与诊断」可查看记忆真实召回情况。",
        image: "/tutorials/steps/memory-auto-dream-step-4.webp",
      },
    ],
    tips: [
      "只记录长期稳定、未来会复用的偏好与规范，一次性临时任务不必写入。",
      "收纳到记忆回收站的条目随时可以一键恢复原样，放心整理不怕误删。",
    ],
    cautions: [
      "不要把密码、API 密钥、证件号等敏感凭据写进长期记忆。",
    ],
    example:
      "请记住：我负责 B2B SaaS 产品，写方案时优先给结论和可量化指标，不要用空泛营销词。",
    media: "memory-auto-dream",
    related: ["preferences", "schedules-reminders", "skills-training"],
  },
  "schedules-reminders": {
    featureId: "schedules-reminders",
    contentVersion: 9,
    intro:
      "定时任务让专家按你设定的时间自动执行指令，并将结果送到网页对话或其他通道。从侧栏进入「我的任务 → 定时任务」，既可以直接选用高频场景模板一键预填，也能自定义每天、工作日、每周、每月或一次性提醒。",
    outcome: "把每天的早报整理、每周汇总和定时巡检交给专家到点自动完成。",
    scenarios: ["每日早报与资讯摘要", "每周项目进展汇总", "未来某时的一次性提醒"],
    steps: [
      {
        title: "进入「我的任务 → 定时任务」",
        body: "从左侧栏打开「我的任务」并切换到「定时任务」页签，顶部支持按运行中、已暂停、已完成筛选与搜索，下方直接提供高频场景模板。",
        image: "/tutorials/steps/schedules-reminders-step-1.webp",
      },
      {
        title: "点模板一键预填或点「+ 新建定时任务」",
        body: "点击「每日早报 09:00」「每周汇总」「一次性提醒」即可自动预填表单；也可以点击右上角「+ 新建定时任务」，或点「对话自然语言创建」直接口述需求。",
        image: "/tutorials/steps/schedules-reminders-step-2.webp",
      },
      {
        title: "设置周期、时间、指令与送达方式",
        body: "选择每天、工作日、每周、每月、每 N 小时或某时一次，核对时区提示，写清要执行的内容并选好「网页对话」或「仅记录」；进阶需求可展开高级 Cron 表达式。",
        image: "/tutorials/steps/schedules-reminders-step-3.webp",
      },
      {
        title: "随时试跑、启停与查看执行记录",
        body: "创建后可在任务卡片查看下次执行时间，随时开关启停、点「立即试跑」马上验证指令效果，或展开「执行记录」查看耗时与摘要，也能随时编辑和删除。",
        image: "/tutorials/steps/schedules-reminders-step-4.webp",
      },
    ],
    tips: [
      "新建周期任务后，建议先点一次「立即试跑」确认输出格式符合预期。",
      "执行频率越高消耗越多，日报或周报不必设置成几分钟运行一次。",
    ],
    cautions: [
      "定时任务每次触发都会按实际用量计费；提交前请核对预览区的执行周期与时区说明。",
    ],
    example:
      "每个工作日 17:30，总结今天这个会话里的完成项、风险和明日第一优先级，发到网页对话。",
    media: "schedules-reminders",
    related: ["memory-auto-dream", "inbox", "connectors"],
  },
  "skills-training": {
    featureId: "skills-training",
    contentVersion: 11,
    intro:
      "技能是一套在合适场景下自动启用的可复用工作流程，包含操作规范、参考资料与脚本。在侧栏「更多工具 → 技能」里，你可以浏览推荐并一键安装，也能让 AI 帮你把常用做法沉淀成个人专属技能。",
    outcome: "把一次成功的复杂做法固化成标准技能，以后一句话就能稳定复现高质量交付。",
    scenarios: [
      "固定办公文档、PPT 或研报产出流程",
      "封装团队研发规范与自动化脚本",
      "在「我的技能」中持续编辑与评测优化",
    ],
    steps: [
      {
        title: "按分类筛选或搜索所需技能",
        body: "从左侧栏「更多工具 → 技能」进入，使用「全部」「社区发布」「效率工具」「研发编程」「科研学术」「办公文档」等分类胶囊筛选全部公开技能，或直接搜索关键词定位目标技能。",
        image: "/tutorials/steps/skills-training-step-1.webp",
      },
      {
        title: "打开技能详情并一键安装",
        body: "点击技能卡片查看「技能介绍」「擅长领域」和「试试这样问我」示例，确认适合自己后点击底部「安装」，后续对话遇到对应场景时会自动生效。",
        image: "/tutorials/steps/skills-training-step-2.webp",
      },
      {
        title: "用「+ 添加技能」创建或发布专属技能",
        body: "点击右上角「+ 添加技能」，推荐选「AI 帮我创建技能」在对话里自动提炼成技能包，也支持「手动新建技能」「AI 帮我发布到社区」或查看「已归档技能」。",
        image: "/tutorials/steps/skills-training-step-3.webp",
      },
      {
        title: "在「我的技能」集中管理与评测优化",
        body: "点击顶部「我的技能」查看已使用与自建技能；打开自建技能的高级设置，可查看与编辑文件、运行评测用例，并审阅 AI 基于真实案例生成的优化草稿。",
        image: "/tutorials/steps/skills-training-step-4.webp",
      },
    ],
    tips: [
      "自己创建技能时，把触发场景和输出格式写具体，能大幅减少误触发。",
      "不知道怎么提问时，直接照着技能详情页的「试试这样问我」开头最快。",
    ],
    cautions: [
      "平台基线技能为只读；安装或发布包含脚本的技能前，请留意外部请求与文件操作范围。",
    ],
    example: "帮我创建一个「周报提炼技能」：输入零散工作记录，自动按成果、风险和下周计划输出精简周报。",
    media: "skills-training",
    related: ["marketplace-publishing", "marketplace-discovery", "agents"],
  },
  connectors: {
    featureId: "connectors",
    contentVersion: 9,
    intro:
      "插件让专家在获得你授权后，直接连接外部文档、代码仓库与搜索工具。在侧栏「更多工具 → 插件」中，你可以一站式浏览推荐、一键启用、粘贴自定义 MCP 配置，并在「我的插件」里随时启停或解绑账号。",
    outcome: "让 AI 直接读取真实工具数据并协同处理任务，省去来回复制粘贴。",
    scenarios: [
      "即装即用查技术文档、联网检索与学术资料",
      "授权接入 GitHub、Notion、飞书等协作平台",
      "检索知识星球的主题、评论、专栏与打卡内容",
      "通过 MCP 地址接入企业或个人专属工具服务",
    ],
    steps: [
      {
        title: "浏览推荐插件与分类筛选",
        body: "从左侧栏「更多工具 → 插件」进入，按「即装即用」「研发与文档」「科研与检索」「效率与日常」分类浏览，或搜索关键词；卡片右上角点「+」即可快速启用。",
        image: "/tutorials/steps/connectors-step-1.webp",
      },
      {
        title: "查看插件详情、提问示例与安全说明",
        body: "点进插件卡片查看「插件介绍」「擅长领域」「试试这样问我」以及服务来源与安全说明，点击底部「一键启用」；需要登录的插件按引导扫码或 OAuth 授权即可。",
        image: "/tutorials/steps/connectors-step-2.webp",
      },
      {
        title: "点击「+ 添加插件」接入自定义服务",
        body: "点击右上角「+ 添加插件」，可选「AI 帮我接入插件」「粘贴 MCP 地址或配置」「AI 帮我发布到社区」，或进入「高级管理与发布记录」。",
        image: "/tutorials/steps/connectors-step-3.webp",
      },
      {
        title: "在「我的插件」统一开关与解绑账号",
        body: "点击顶部「我的插件」集中管理已启用与已授权的外部应用；暂时不用时直接关闭开关，不再使用时进详情页解绑或卸载，关闭后后续调用立即失效。",
        image: "/tutorials/steps/connectors-step-4.webp",
      },
    ],
    tips: [
      "首次接入带写入能力的插件时，先让 AI 做只读查询确认范围，再允许修改或发送。",
      "知识星球等外部账号授权后，直接用自然语言说明想查的内容即可，无需手动找内部 ID。",
    ],
    cautions: [
      "插件权限来自对应外部服务，执行删除、发送等写操作前务必核对目标与影响范围，切勿在对话里直接粘贴密钥。",
    ],
    example: "帮我用已启用的插件检索本周团队仓库的最新 PR 变更，整理一份简明变更摘要。",
    media: "connectors",
    related: [
      "marketplace-discovery",
      "schedules-reminders",
      "marketplace-publishing",
    ],
  },
  "marketplace-discovery": {
    featureId: "marketplace-discovery",
    contentVersion: 7,
    intro:
      "侧栏工作台下的「专家」「技能」「插件」分别汇集三类能力：技能沉淀可复用的方法与流程；专家组合模型、人设、工具权限和依赖；插件提供可安装、可授权、可审计的外部能力。当前插件分类先支持声明式 HTTP API。",
    outcome: "按任务快速加装专业能力，而不把所有功能塞进一个助手。",
    scenarios: ["寻找专业工作流", "安装领域专家", "连接新的外部服务"],
    steps: [
      {
        title: "先选类型",
        body: "缺方法与流程选技能；缺长期角色与编排选专家；缺外部系统能力选插件。三者可以组合，而不是互相替代。",
      },
      {
        title: "搜索并阅读详情",
        body: "查看适用场景、版本、依赖、权限、真实使用信号和发布者说明。",
      },
      {
        title: "安装后完成配置",
        body: "技能可分配给专家；专家安装后即可在「工作台 → 专家」启用；插件安装后还需到「工作台 → 插件」绑定账号。",
      },
      {
        title: "定期更新与清理",
        body: "在已安装页处理可用更新，卸载不再使用的能力，保持选择列表简洁。",
      },
    ],
    tips: [
      "不知道搜什么时，可使用 AI 导购描述目标，让它推荐候选但不要自动替你授权。",
      "优先选择介绍清楚、版本活跃、风险说明完整的作品。",
    ],
    cautions: [
      "社区作品不等于平台背书；安装前尤其要核对脚本、连接域名与写入权限。",
    ],
    media: "marketplace-discovery",
    related: ["agents", "skills-training", "connectors"],
  },
  "marketplace-publishing": {
    featureId: "marketplace-publishing",
    contentVersion: 5,
    intro:
      "你可以把自己的技能、专家或插件发布到公共市场。发布页支持由 AI 在对话中生成结构化确认单；提交后自动审核，高风险或不确定内容转人工，状态变化会在市场内实时显示。当前插件发布支持声明式 HTTP API。",
    outcome: "把可复用能力版本化、接受审核，并分享给市场用户。",
    scenarios: ["发布通用技能", "分享领域专家", "封装受控插件"],
    steps: [
      {
        title: "先准备真实可用版本",
        body: "在自己的账号里跑通技能评测、专家任务或插件身份探针。",
      },
      {
        title: "完善介绍与边界",
        body: "写清适用场景、预期效果、依赖、权限、风险和不适用情况。",
      },
      {
        title: "确认公开内容并提交",
        body: "发布内容会进入公共市场；再次检查说明、依赖和敏感信息，确认后提交审核。",
      },
      {
        title: "处理审核与版本",
        body: "在“我的发布”查看状态和理由，修订后发布新版本；有问题的版本可下架或撤销。",
      },
    ],
    tips: [
      "先用“在对话中创建”完成结构化确认单，小白不必一次填完所有字段。",
      "版本号和变更说明要能让已安装用户判断是否更新。",
    ],
    cautions: [
      "不得发布密钥、个人数据、侵权内容或能绕过权限的脚本；插件只能声明允许的固定域名和动作。",
    ],
    media: "marketplace-publishing",
    related: ["skills-training", "connectors", "marketplace-discovery"],
  },
  inbox: {
    featureId: "inbox",
    contentVersion: 5,
    intro:
      "侧栏左下角账号旁的铃铛汇总服务通知、任务送达、账户提醒和平台公告，在对话、任务、站点等视图均可随时打开。未读状态点提示有待查看消息，悬停或读屏可看到精确未读数；消息卡可包含格式化正文、图片、图表和链接，并能按全部/未读筛选或一键全部已读。",
    outcome: "在一个位置接收异步任务结果与真正需要处理的服务信息。",
    scenarios: ["定时任务离线送达", "余额或组织提醒", "查看版本与服务公告"],
    steps: [
      {
        title: "关注未读状态点",
        body: "点击侧栏左下角账号旁的铃铛打开站内信（窄屏先展开左侧导航抽屉），默认先查看未读消息。",
      },
      {
        title: "展开消息详情",
        body: "阅读时间、级别、正文和相关链接。内容提醒如果带申诉入口，可以在卡片里提交说明；其它富内容只用于展示。",
      },
      {
        title: "按需标记已读",
        body: "打开单条会自动更新；确认全部处理后再使用“全部已读”。",
      },
      {
        title: "回到对应功能处理",
        body: "任务或账户消息通常会说明下一步，按链接或提示进入工作台或设置完成操作。",
      },
    ],
    tips: [
      "重要任务同时约定清晰标题，更容易在站内信里识别。",
      "通知偏好在设置中维护。",
    ],
    cautions: ["平台不会通过站内信索要密码或密钥；可疑链接不要输入凭据。"],
    media: "inbox",
    related: ["schedules-reminders", "billing-usage", "preferences"],
  },
  preferences: {
    featureId: "preferences",
    contentVersion: 7,
    intro:
      "设置 → 偏好集中管理浅色/深色主题、默认模型、默认思考深度、本设备的发送键与字号，以及通知方式（移动端设置现采用分组首页并支持二级钻入）。默认模型决定新会话起点，对话中也可随时在输入框底栏右侧临时切换；主题支持在左下角账号菜单内三段一键调整，账户偏好会保存到服务端并在其他设备继承。",
    outcome: "让每个新会话从符合你习惯的外观、模型和输入方式开始。",
    scenarios: [
      "固定默认模型与思考档",
      "切换深色或跟随系统",
      "调整发送键、字号和通知",
    ],
    steps: [
      {
        title: "打开偏好分区",
        body: "点击侧栏左下角账号菜单里的“设置”直达偏好分区；浅色 / 深色 / 系统主题也可在账号菜单内直接切换。",
      },
      {
        title: "先设置默认值",
        body: "选择常用模型和思考深度；当前会话的人工选择不会被迟到的偏好覆盖。",
      },
      {
        title: "调整外观与通知",
        body: "主题即时切换；只打开真正需要的通知渠道，避免重复提醒。",
      },
      {
        title: "调整本设备输入",
        body: "在“输入”里选择 Enter 或组合键发送、默认或大字号；这两项只对当前设备生效。",
      },
    ],
    tips: [
      "“跟随系统”适合自动日夜切换。",
      "高思考深度作为默认值会增加所有新任务的平均消耗。",
    ],
    cautions: ["浏览器本身可能阻止通知；平台设置不能绕过系统权限。"],
    media: "preferences",
    related: ["models-reasoning", "memory-auto-dream", "billing-usage"],
  },
  "billing-usage": {
    featureId: "billing-usage",
    contentVersion: 8,
    intro:
      "账户与计费页展示套餐、期内积分、长期钱包、充值、订单和收支；用量页按时间、模型、Token、缓存命中和会话拆解消耗。顶栏右侧常驻订阅入口（已订阅显示当前套餐徽标，未订阅显示订阅入口），一键即可打开套餐与订阅详情；输入框底部模型选择器与选单内如实展示动态倍率，开启非标准速度档时会醒目标出 `Fast` / `Ultra 6×` 徽标；也可点击侧栏左下角账号菜单顶部的账户与积分卡直达账户与计费。管理员在设置中另有“API 接入”分区。",
    outcome: "知道积分从哪里来、花到哪里，并在预算内选择模型和工作方式。",
    scenarios: ["充值或升级套餐", "分析某段时间用量", "核对模型与缓存消耗"],
    steps: [
      {
        title: "先看两个余额桶",
        body: "套餐期内积分通常优先消耗并到期清零，长期钱包用于超额承接；页面会分别标示。",
      },
      {
        title: "用趋势定位消耗",
        body: "切换 24 小时、7 天或 30 天，查看积分、请求、模型和会话分布。",
      },
      {
        title: "核对订单与流水",
        body: "充值/订阅完成后刷新账户，检查订单状态和对应积分流水。",
      },
      {
        title: "按权限管理 API Key",
        body: "管理员进入设置 → API 接入，按需创建密钥并复制接入配置。按密钥、按模型和密钥列表可本地翻页；最近明细用“加载更多”取回后续记录；请求审计可筛选密钥或只看失败，并展开查看消息摘要。明文密钥只显示一次，泄露或不用时立即撤销。",
      },
    ],
    tips: [
      "缓存命中高通常代表长上下文复用更有效，但最终仍以积分流水为准。",
      "圆桌模式用量会披露各席位模型消耗，可与普通会话分开评估。",
    ],
    cautions: [
      "API Key 等同账号凭据，不要发进聊天、截图、代码仓库或日志。支付前核对档位、金额和席位。",
    ],
    media: "billing-usage",
    related: ["models-reasoning", "team-mode", "organization"],
  },
  organization: {
    featureId: "organization",
    contentVersion: 5,
    intro:
      "组织中心已升级为独立的 /org 工作台（入口位于侧栏左下角账号菜单「管理与接入 → 组织」及移动端设置分组页）：概览、成员与角色、团队分组、邀请链接、组织技能、用量报表、发票、治理审计与组织设置分栏直达。工作台仍提供企业共享积分池、席位订阅、按人月度限额和发票能力；普通成员可以使用组织权益，拥有者、管理员与被委派的财务角色各有不同权限，所有治理动作都写入组织审计日志。",
    outcome: "让多人在受控预算和权限下共享平台能力，按团队组织协作，并保留可核对的用量报表与治理审计记录。",
    scenarios: [
      "为公司或项目组开通席位",
      "按团队分组并邀请成员",
      "用邀请链接批量拉新并设置限额",
      "查看团队用量、申请发票与治理审计",
    ],
    steps: [
      {
        title: "创建组织并完善资料",
        body: "填写组织名称，选择套餐和席位数，支付成功后自动建立组织；随后可在组织设置里补充 slug、简介、头像色与默认成员预算。",
      },
      {
        title: "用团队组织成员",
        body: "在「团队」分栏创建团队并指派负责人，把成员挂到对应团队；团队上限与组织成员上限一致，成员变动需符合最小权限原则。",
      },
      {
        title: "邀请成员与分享邀请链接",
        body: "既可逐个邮箱邀请并设置角色，也可创建带有效期、次数上限的邀请链接，随时撤销；同一邮箱的重复待处理邀请会被自动收敛为一条。",
      },
      {
        title: "配置预算与共享能力",
        body: "给成员或团队设置月度限额，安装组织可见技能；组织期内池会按规则优先结算。",
      },
      {
        title: "审阅报表、发票与治理审计",
        body: "按成员、团队、模型和时间查看消耗；完善发票抬头后对符合条件的订单申请开票；「审计」分栏可按时间回看成员、团队、角色与邀请的治理动作。",
      },
    ],
    tips: [
      "先用少量席位试运行，再按真实使用加席。",
      "管理员负责成员、团队与技能，财务委派只处理计费，职责更清晰。",
      "邀请链接建议设置有效期与次数上限，任务完成后及时撤销。",
    ],
    cautions: [
      "移除成员、调整角色、转移拥有者和充值会影响团队权益；操作前核对邮箱、金额和结算范围。",
      "组织审计日志保留一年，治理排查请及时导出或截图留档。",
    ],
    media: "organization",
    related: ["billing-usage", "marketplace-discovery", "inbox"],
  },
  "feedback-support": {
    featureId: "feedback-support",
    contentVersion: 6,
    intro:
      "左下角账号菜单中的「意见反馈」与设置反馈页均可提交问题、功能建议、体验问题和其他意见；单条回复旁的反馈按钮则会打开消息级反馈。设置反馈可选择附带当前会话 ID 和最近回复的请求 ID，表单不会上传对话正文、文件、工具记录或诊断日志。提交成功后会显示反馈编号。",
    outcome: "用足够的信息让平台团队复现问题、理解需求并跟踪处理。",
    scenarios: ["报告稳定复现的 Bug", "提出功能建议", "反馈移动端或交互体验"],
    steps: [
      {
        title: "选择合适的反馈入口",
        body: "通用问题和建议从侧栏进入反馈页；针对某条 AI 回复的问题，直接点击该回复旁的反馈按钮。",
      },
      {
        title: "快速分类并说明问题",
        body: "选择最接近的类型或原因；如需补充，可写发生时间、操作步骤、预期结果和实际结果。短反馈也能提交，未完成内容会保存在当前账号的本标签页。",
      },
      {
        title: "确认要附带的定位信息",
        body: "设置反馈可选择附带当前会话 ID 和最近回复的请求 ID；消息级反馈会显示最多 120 字的当前回复摘录，并由你决定是否发送。前序对话和工具记录不会附带。",
      },
      {
        title: "保存反馈编号",
        body: "提交成功会清空表单并返回编号；后续沟通时引用编号能更快定位。",
      },
    ],
    tips: [
      "一次反馈聚焦一个问题，复现成功率更高。",
      "满意回复点一下赞即可完成；点踩会先记录，再让你按需补充原因。",
    ],
    cautions: [
      "紧急账户安全或支付问题不要只依赖普通建议分类，应同时使用官方联系渠道。",
    ],
    example:
      "问题发生于 iPhone Safari：打开某会话后点击图片下载，第一次无响应。复现 3/3；预期下载，实际停留原页。请求 ID：……",
    media: "feedback-support",
    related: ["inbox", "preferences", "sessions-history"],
  },
} as const satisfies Record<ProductFeatureId, TutorialTopic>;

export const TUTORIAL_TOPIC_LIST = Object.values(
  TUTORIAL_TOPICS,
) as TutorialTopic[];

export function tutorialById(id: ProductFeatureId): TutorialTopic {
  return TUTORIAL_TOPICS[id];
}
