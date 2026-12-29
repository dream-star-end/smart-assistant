---
name: skill-search
description: "用户询问如何找技能、技能搜索、技能查重或盘点技能（skill），或需要辨别同名来源、排查搜索未命中时使用。日常查找直接用对应工具。"
version: "1.1.1"
tags: [system, meta, learning, discovery, 技能搜索, 查找技能, 技能目录, 查重]
related_skills: [skill-management, memory-management]
priority: 6
---

# Skill 搜索与发现指南

本指南解释如何选入口和判断候选，不是调用搜索工具的前置步骤。

## 什么时候使用

- 用户需要了解技能检索、目录盘点或查重方法。
- 搜索未命中，或需要区分平台基线与用户自建条目。

## 推荐流程

1. **按需选入口**: 已知准确名称就直接 `skill_view(name)`；需要专门流程但名称不明时，用关键词 `skill_search`。普通自足任务不必先查技能，不为搜索再加载本指南。
   ```
   skill_search(query="定时任务 cron", limit=5)
   skill_search(query="wechat image vision")
   skill_search(query="部署 v3 commercial")
   ```
2. **看来源**:
   - `source=platform`: 平台基线 skill，只读，优先于同名用户技能。
   - `source=user`: 用户或 agent 自建 skill,可用 `skill_save` 更新。
3. **加载候选**: 对最相关结果调用 `skill_view(name)` 阅读完整步骤。
4. **没有结果时**:
   - 换关键词再搜一次；仍无合适结果就按现有能力完成任务，注明能力缺口，不为凑流程加载无关技能。
   - `skill_list()` 用于用户要浏览全部技能或本次任务确需盘点目录，不作为每个任务的启动步骤。

## 主动沉淀规则

搜索无结果不等于需要创建技能。主动沉淀只考虑在至少两个独立任务中验证过的通用方法，不按步骤数或工具调用次数判断。用户明确要求建技能时按指定范围处理。

1. 用 `skill_search(query="本次流程关键词")` 查重，读候选正文并核对来源。
2. 已有合适的用户技能且确需补充，才同名 `skill_save` 更新；平台基线不可覆盖。
3. 确无合适条目再新建，写明触发场景、前提、步骤、验证和坑点。详见 `skill-management`。

## 注意事项

- 不要把一次性隐私、token、账号密钥、临时路径写入 skill。
- 不要为只发生一次且无复用价值的任务创建 skill。
- skill 名称使用小写英文和连字符,例如 `deploy-to-vps`、`fix-pdf-export`。
- 搜索结果只包含 metadata;真正执行前仍要 `skill_view(name)`。
