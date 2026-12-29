---
name: skill-management
description: "技能管理：创建、更新、删除技能（skill），核对平台基线同名遮蔽规则，或按明确要求训练技能、生成评测用例。不是复杂任务的默认收尾步骤。"
version: "1.0.1"
tags: [system, meta, learning]
related_skills: [memory-management, platform-capabilities]
priority: 4
---

# Skill 管理指南

Skill 用来保存可跨任务复用的方法，不是单次任务记录。

## 什么时候创建 skill

- **主动沉淀**：同一通用方法在至少两个独立任务中验证有效，才考虑保存。步骤多、工具调用多或首次排坑都只是候选线索。
- **用户明确要求建技能**：按指定范围处理；“记住”个人偏好或项目事实不等于要求创建技能。不要写入隐私、密钥、临时路径或一次性脚本。

写前先用 `skill_search(query="关键词")` 查重，`skill_view(name)` 核对候选正文与来源。已有合适的用户技能只在确需补充时同名更新；平台基线不可覆盖。没有合适条目才新建。

## 如何创建 skill

```
skill_save(
  name: "deploy-to-vps",              // 小写+连字符,最长 64 字符
  description: "部署代码到 VPS 的完整流程",  // 简短描述,最长 1024 字符
  body: "## 步骤\n1. ...\n2. ..."      // Markdown 正文: 步骤、注意事项、示例
)
```

### 好的 skill 结构

```markdown
## 前提条件
- 需要什么环境/工具/权限

## 步骤
1. 具体操作步骤
2. 包含实际命令或代码

## 注意事项
- 常见坑点
- 边界条件

## 示例
- 成功案例参考
```

## 查看和使用 skill

- `skill_search(query, limit=5)` — 按名称、描述、tags、related_skills 搜索相关 skills。只返回 metadata,适合先找候选。
- `skill_list()` — 需要盘点时列出技能目录，不是每次会话的启动步骤。
- `skill_view(name)` — 已知名称时直接读取完整内容，不凭摘要执行。

## 更新 skill

对可写的用户技能，再次调用 `skill_save()` 并传入相同的 name 会覆盖旧版本。在以下场景更新:
- 发现 skill 中的步骤过时了
- 找到了更好的做法
- 需要补充新的注意事项

## 删除 skill

- `skill_delete(name)` — 按删除请求核对目标及来源；同名残件的处理见下文。

## 命名规范

- 全小写,单词用连字符分隔: `deploy-to-vps`, `fix-css-layout`
- 动词开头表示操作类: `generate-video`, `search-sessions`
- 名词开头表示知识类: `minimax-api-quirks`, `css-grid-patterns`
- 以 `system-` 前缀标记平台内置 skill(不要删除这些)

## 两套 skill 来源(skill_list/skill_view 会统一合并展示)

容器里有**两套存储**,但 MCP 工具会按 baseline-wins 规则合并给你看:

### 1. 平台基线 skill(只读,权威)

claudeai.chat 容器启动时,平台通过 kernel ro bind mount 把一批基线 skill 挂进
`/run/oc/claude-config/skills/`(整目录只读,EROFS)。这些是:

- `system-info` — 容器环境/能力/守则自述
- `memory-management` — 记忆系统使用指南
- `platform-capabilities` — 多媒体和内联富内容
- `scheduled-tasks` — 定时任务创建方法
- `skill-management` — 本文件
- `skill-search` — 如何搜索和发现合适 skill
- `document-writing` — 常见文档写作/导出流程
- `manage-taskboard` — 任务面板认领/推进铁律(`oc-task` + MCP `task_*`)

这批 skill 在 `skill_list` 输出里标 `source=platform`,在 `skill_view` 输出顶部
也带 `[source: platform]` 标记。**只读**：同名 `skill_save` 会被拒绝，`skill_delete` 不能删除基线本身；如有用户同名残件，见下文。

### 2. 用户自建 skill(可读写)

`skill_save` 写到 `/home/agent/.openclaude/agents/<agentId>/skills/`(named volume,
跨容器重启保留)。`skill_list` 里标 `source=user`,`skill_view` 顶部带
`[source: user]` 标记。

### baseline-wins 语义

- **读路径**(list / view):平台基线优先 —— 如果用户目录里碰巧有同名 skill 残留
  (比如历史版本写过),会被基线遮蔽,不会出现在 list 输出,view 也只返回基线内容。
- **清理路径**(delete):对被 shadow 的用户残件调用 `skill_delete(<baseline_name>)`
  会清掉用户这一份(note 提示"platform baseline remains"),基线本身仍然保留、仍然
  可见。纯粹基线 skill(用户目录里没同名)delete 会直接被拒。
- **写路径**(save):命中基线名字直接被拒。想要"改基线"的想法是违规的,
  写一个不同名的 skill 或者向平台团队反馈需求。

## 对话内训练优化 / 生成评测用例(oc-skill)

除了手动 `skill_save` 覆盖,你还能让平台在后台**基于真实使用记录训练优化**某个用户自建
skill(产出改进草稿,用户在管理中心看 diff 后决定是否合并),或**AI 生成评测用例草稿**。
入口是容器内的 `oc-skill` CLI(打本容器 gateway 自己的接口):

```
oc-skill train <name> --confirm [--focus <侧重>]   # 发起训练优化,返回 runId
oc-skill train-status <runId>                       # 查训练进度/结果
oc-skill evals-generate <name> --confirm            # 生成评测用例草稿,返回 runId
oc-skill evals-gen-status <runId>                   # 查生成进度/结果
```

只能训练/评测**用户自建 skill**(平台基线 skill 不可训练,会被判 404)。

### 使用纪律(四条,务必遵守)

1. **仅按需**:只有用户**明确要求**「优化 / 训练某技能」或「补评测用例」时才用;不要主动、
   顺手发起。
2. **先同意再发起**:`train` / `evals-generate` 会**消耗积分**。发起前必须明确告知用户这一点
   并**取得用户同意**;得到同意后才带 `--confirm` 执行。缺 `--confirm` 时 CLI 只会打印
   「需先征得同意」的提示而**不发起**——这是安全门,不要试图绕过。
3. **发起后说明**:发起成功后告诉用户「已在后台训练/生成,完成后你会收到**站内信**」,
   不必让用户干等(你也不必反复轮询,可用 `*-status` 按需查一次)。
4. **合并权在用户**:完成后引导用户到 **管理中心 → 技能 → 训练优化** 查看 diff;**是否合并
   由用户决定**,你不替用户拍板合并。
