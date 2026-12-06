// 「在对话中创建」技能 / 专家 / 插件的引导提示词模板。
//
// 设计原则：
//  - 面向普通用户使用自然语言协作，尽量减少手工填表与技术黑话；
//  - 信息足够后先给出白话确认单再执行不可逆或对外提交动作；
//  - 插件场景优先复用 Agent 能力：公开 Remote MCP 直接实测挂载，外部 HTTP API 走蓝图编译与确认发布。
export type ChatCreateKind = "skill" | "agent" | "connector";

export type PluginAiAssistMode = "connect" | "publish";

export type WorkspaceAiAssistMode = "create" | "publish";

export function buildPluginAiPrompt(mode: PluginAiAssistMode, userIdea?: string): string {
  const trimmedIdea = userIdea?.trim();

  if (mode === "publish") {
    const ideaLine = trimmedIdea
      ? `我想发布的插件：${trimmedIdea}`
      : "我想发布的插件：【用一句话描述要连接的服务或贴上接口文档链接，例如：把公司内部工单 REST API 封装成插件，支持查询工单并追加备注】";

    return `我想把一个服务或接口封装成插件并发布到社区，请你全程帮我搞定，尽量用简单的选择题确认关键需求，不要让我手写 JSON：

1. 先阅读我提供的接口说明或文档链接；如有缺失信息，分 1–2 轮提出最关键的问题（每轮不超过 3 题，给出清晰选项方便直接挑选），确认服务域名、认证方式（免鉴权 / API Key / OAuth）、需要的读取或写入能力以及适用场景。
2. 严禁向我索要或把任何真实密钥、Token、密码、Client Secret 写入配置文件；所有凭据都留到用户安装插件后再安全授权。
3. 信息足够后，运行 \`oc-market plugin examples\` 参考内置的 \`plugin-blueprint-v1\` 模板，为我生成单文件蓝图并运行 \`oc-market plugin prepare\` 完成编译、安全检查与权限分析；如校验未通过先自动修正并重检。
4. 准备就绪后，向我展示一份清晰的「白话发布确认单」（插件名称、适用场景、认证方式、允许访问的外部域名、每项操作的读/写影响与风险提示），等我明确回复「确认」后，再原样执行 \`publishCommand\` 提交社区 AI 自动审核。
5. 提交完成后告诉我结果，并提醒我可以在「插件 → 添加插件 → 高级管理与发布记录」中查看审核进度。

${ideaLine}`;
  }

  const ideaLine = trimmedIdea
    ? `我的需求：${trimmedIdea}`
    : "我的需求：【用一句话描述你想接入的服务或工具，例如：帮我找一个能查开源文档或数据库的工具，或者接入公司内部工单 API】";

  return `我想给助手接入一个新插件，请你全程帮我查找、实测并搞定配置，尽量减少我手动填写：

1. 先判断我想连接的服务是否已有成熟可用的远程 MCP 服务：
   - 如果有现成公开远程 MCP：先用 \`oc-plugin mcp probe <url>\` 实测连通性与可用工具列表；如果无需密钥，直接调用 \`oc-plugin mcp add --name <名称> --url <地址>\` 一键帮我安装启用，并告诉我已就绪的能力清单。
   - 如果该远程 MCP 需要 API Key 或访问令牌：绝对不要在对话中向我索要密钥！请帮我整理好标准 \`mcpServers\` JSON 配置片段（密钥位用清晰占位符标出），并引导我点击「插件 → 添加插件 → 粘贴 MCP 地址或配置」一键粘贴后安全填入密钥。
2. 如果没有现成远程 MCP，或者我想把一个外部 HTTP API 封装成插件并分享到社区：
   - 最多分 1–2 轮用简单选择题确认需求，再运行 \`oc-market plugin examples\` 参考 \`plugin-blueprint-v1\` 模板编写配置并执行 \`oc-market plugin prepare\` 校验权限；
   - 展示白话确认单（名称、认证方式、外部域名、读写操作与风险提示），等我回复「确认」后再执行 \`publishCommand\` 提交社区审核。
3. 整个过程中用简单直观的中文说明进展，不要让我手工填写复杂的底层 JSON。

${ideaLine}`;
}

export function buildSkillAiPrompt(mode: WorkspaceAiAssistMode, userIdea?: string): string {
  const trimmedIdea = userIdea?.trim();

  if (mode === "publish") {
    const ideaLine = trimmedIdea
      ? `我想发布的技能：${trimmedIdea}`
      : "我想发布的技能：【填写你已建好的技能名，或用一句话描述想分享给社区的技能用途，例如：把我的周报汇总技能整理完善并发布到社区】";

    return `我想把一个技能整理规范并发布到社区，请你全程帮我搞定，尽量用简单的选择题确认关键信息，不要让我手工填一大堆表单：

1. 先检查我是否已经创建过同名本地技能（可用 \`skill_list\` / \`skill_view\` 查看）；如果还没有，先分 1–2 轮用简单选择题（每轮 ≤3 题）帮我补齐目标场景、输入输出与核心步骤，并用 \`skill_save\` 生成规范的 \`SKILL.md\`。
2. 自动核对发布前质量清单：确保标题与一句话简介通俗易懂、不含任何个人密钥/内网地址/敏感隐私、补充 2–3 条真实可用的示例问句与适用分类标签。
3. 准备就绪后，向我展示一份清晰的「白话发布确认单」（技能名称、适用场景、主要能力与安全检查结果），等我明确回复「确认」后再指导或协助我提交社区审核。
4. 最后提醒我可以在「技能 → 我的技能 → 我发布的」查看审核进度。

${ideaLine}`;
  }

  const ideaLine = trimmedIdea
    ? `我的想法：${trimmedIdea}`
    : "我的想法：【用一句话描述你想要的技能，例如：把中文论文摘要翻译成地道英文并保留术语】";

  return `我想创建一个新技能，请你全程引导我，让我尽量只做选择题：

1. 先根据我的想法，分 1–2 轮提出最关键的问题（每轮不超过 3 题，给出清晰选项方便直接点选），确认触发场景、输入输出格式和需要避开的坑。
2. 信息足够后，给我一份「创建确认单」：技能名（小写连字符）、触发场景、核心步骤、验收断言（2–3 条），等我回复「确认」。
3. 确认后：用 \`skill_save\` 创建技能（\`SKILL.md\` 按规范写清触发条件/步骤/常见坑/验证）；把验收断言写成评测用例存到该技能目录的 \`evals/evals.json\`；如有可复用脚本或参考资料分别放 \`scripts/\` 和 \`references/\`。
4. 最后告诉我：技能已创建，可以去「技能 → 我的技能」查看、运行评测或发布到社区。

${ideaLine}`;
}

export function buildAgentAiPrompt(mode: WorkspaceAiAssistMode, userIdea?: string): string {
  const trimmedIdea = userIdea?.trim();

  if (mode === "publish") {
    const ideaLine = trimmedIdea
      ? `我想发布的专家：${trimmedIdea}`
      : "我想发布的专家：【填写你已建好的私用专家名称，或用一句话描述想发布到社区的专家定位，例如：帮程序员做代码架构评审与性能诊断的专家】";

    return `我想把一位专属专家打磨完善并发布到社区，请你全程帮我搞定，尽量用简单的选择题确认关键信息，不要让我从零手写整套发布配置：

1. 先围绕我的目标或已有私用专家，分 1–2 轮提出最关键的问题（每轮不超过 3 题，给出清晰选项方便直接挑选），确认专家定位、人设风格、典型使用场景（2–3 条）以及需要搭配的工具或技能。
2. 自动检查内容质量与安全合规：确保人设清晰克制、不含任何个人隐私或密钥、能力边界明确。
3. 整理一份清晰的「白话发布确认单」（专家名称、一句话简介、擅长领域、核心行为规范、典型示例问句与建议依赖能力），等我回复「确认」后，提供可直接复制提交的精简配置，并提醒我在「专家 → 我的专家」中查看社区审核进度。

${ideaLine}`;
  }

  const ideaLine = trimmedIdea
    ? `我想要的专家：${trimmedIdea}`
    : "我想要的专家：【用一句话描述这位专家的定位，例如：帮我审阅合同条款、解答日常合规疑问的法律顾问】";

  return `我想创建一个专属专家，请你全程引导我，尽量用简单的选择题帮我一步步明确需求：

1. 先围绕我的目标，分 1–2 轮提出最关键的问题（例如：专家称呼、说话语气与风格、希望具备的常用能力如联网查资料/整理文档/代码辅助，以及是否需要配合已有的技能）。每轮不超过 3 个问题，给我清晰选项方便直接挑选。
2. 需求确认后，为我整理一份「专家方案确认单」：专家名称、一句话简介、擅长领域、核心工作方式与回复风格，等我回复「确认」后再继续。
3. 确认后，帮我起草清晰易懂的专家角色设定与行为规范，并告诉我可以直接在「专家 → 添加专家 → 手动新建私用专家」里保存自用，或使用「AI 帮我发布到社区」提交审核分享给其他人。

${ideaLine}`;
}

export const CHAT_CREATE_TEMPLATES: Record<ChatCreateKind, string> = {
  skill: buildSkillAiPrompt("create"),
  agent: buildAgentAiPrompt("create"),
  connector: buildPluginAiPrompt("connect"),
};
