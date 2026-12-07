# OpenClaude 市场精选外部开源技能归属台账（ATTRIBUTION）

本目录收录了 **22 个精选外部开源技能**（平台精选排序 `featuredRank: 27..48`，`source: 'curated'`），与 26 个内置基线技能共同组成 48 个平台官方市场技能（OCV5-1073）。

## 开源合规原则

1. **许可协议白名单**：仅引入宽松开源协议（`MIT`、`Apache-2.0`）的公开高质量技能。
2. **原版协议随包留存**：每个技能目录 `packages/commercial/marketplace-catalog/skills/<slug>/LICENSE` 均原样保留上游仓库的完整许可协议文本（该文件仅用于合规留档，不会被打包进技能安装 `rawBundle`）。
3. **透明标注与本地化适配**：每个技能在 `SKILL.md` 末尾、商品详情页 `humanMd` 与本台账中均明确标注上游仓库链接、原始路径与 SPDX 协议；所有技能均已完成 OpenClaude 中文平台工具适配（如 `oc-web` / `oc-browser`）与 `skillScanner` 静态安全门禁验证。

## 22 个精选外部开源技能清单

| Rank | Slug | 中文名 | 上游仓库 | 上游路径 | SPDX 协议 | 本地协议文件 |
|---:|---|---|---|---|---|---|
| 27 | `marketing-copywriting` | 营销文案撰写 | [coreyhaines31/marketingskills](https://github.com/coreyhaines31/marketingskills) | `skills/copywriting` | `MIT` | `skills/marketing-copywriting/LICENSE` |
| 28 | `seo-audit` | SEO 深度诊断 | [coreyhaines31/marketingskills](https://github.com/coreyhaines31/marketingskills) | `skills/seo-audit` | `MIT` | `skills/seo-audit/LICENSE` |
| 29 | `drawio-diagram` | Draw.io 架构与流程图 | [Agents365-ai/drawio-skill](https://github.com/Agents365-ai/drawio-skill) | `skills/drawio-skill` | `MIT` | `skills/drawio-diagram/LICENSE` |
| 30 | `brainstorming` | 结构化头脑风暴 | [obra/superpowers](https://github.com/obra/superpowers) | `skills/brainstorming` | `MIT` | `skills/brainstorming/LICENSE` |
| 31 | `writing-plans` | 实施计划拆解 | [obra/superpowers](https://github.com/obra/superpowers) | `skills/writing-plans` | `MIT` | `skills/writing-plans/LICENSE` |
| 32 | `react-best-practices` | React 性能最佳实践 | [vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills) | `skills/react-best-practices` | `MIT` | `skills/react-best-practices/LICENSE` |
| 33 | `web-design-guidelines` | Web 界面与无障碍审计 | [vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills) | `skills/web-design-guidelines` | `MIT` | `skills/web-design-guidelines/LICENSE` |
| 34 | `postgres-best-practices` | PostgreSQL 性能与调优 | [supabase/agent-skills](https://github.com/supabase/agent-skills) | `skills/supabase-postgres-best-practices` | `MIT` | `skills/postgres-best-practices/LICENSE` |
| 35 | `exploratory-data-analysis` | 探索性数据分析 (EDA) | [K-Dense-AI/claude-scientific-skills](https://github.com/K-Dense-AI/claude-scientific-skills) | `skills/exploratory-data-analysis` | `MIT` | `skills/exploratory-data-analysis/LICENSE` |
| 36 | `deliver-prd` | PRD 需求文档编写 | [product-on-purpose/pm-skills](https://github.com/product-on-purpose/pm-skills) | `skills/deliver-prd` | `Apache-2.0` | `skills/deliver-prd/LICENSE` |
| 37 | `mcp-builder` | MCP 服务构建指南 | [anthropics/skills](https://github.com/anthropics/skills) | `skills/mcp-builder` | `Apache-2.0` | `skills/mcp-builder/LICENSE` |
| 38 | `webapp-testing` | Web 应用自动化测试 | [anthropics/skills](https://github.com/anthropics/skills) | `skills/webapp-testing` | `Apache-2.0` | `skills/webapp-testing/LICENSE` |
| 39 | `internal-comms` | 内部沟通与周报公告 | [anthropics/skills](https://github.com/anthropics/skills) | `skills/internal-comms` | `Apache-2.0` | `skills/internal-comms/LICENSE` |
| 40 | `obsidian-markdown` | Obsidian 知识库规范 | [kepano/obsidian-skills](https://github.com/kepano/obsidian-skills) | `plugins/obsidian/skills/obsidian-markdown` | `MIT` | `skills/obsidian-markdown/LICENSE` |
| 41 | `json-canvas` | JSON Canvas 可视化画布 | [kepano/obsidian-skills](https://github.com/kepano/obsidian-skills) | `plugins/obsidian/skills/json-canvas` | `MIT` | `skills/json-canvas/LICENSE` |
| 42 | `owasp-security-code-review` | OWASP 安全代码审计 | [SpecterOps/skills](https://github.com/SpecterOps/skills) | `skills/owasp-security-code-review` | `Apache-2.0` | `skills/owasp-security-code-review/LICENSE` |
| 43 | `using-git-worktrees` | Git Worktree 隔离开发 | [obra/superpowers](https://github.com/obra/superpowers) | `skills/using-git-worktrees` | `MIT` | `skills/using-git-worktrees/LICENSE` |
| 44 | `ab-test-analysis` | A/B 测试与实验分析 | [nimrodfisher/data-analytics-skills](https://github.com/nimrodfisher/data-analytics-skills) | `03-data-analysis-investigation/ab-test-analysis` | `MIT` | `skills/ab-test-analysis/LICENSE` |
| 45 | `cohort-analysis` | 留存队列与漏斗分析 | [nimrodfisher/data-analytics-skills](https://github.com/nimrodfisher/data-analytics-skills) | `03-data-analysis-investigation/cohort-analysis` | `MIT` | `skills/cohort-analysis/LICENSE` |
| 46 | `discover-competitive-analysis` | 竞品深度分析 | [product-on-purpose/pm-skills](https://github.com/product-on-purpose/pm-skills) | `skills/discover-competitive-analysis` | `Apache-2.0` | `skills/discover-competitive-analysis/LICENSE` |
| 47 | `launch-strategy` | 产品发布策略 | [coreyhaines31/marketingskills](https://github.com/coreyhaines31/marketingskills) | `skills/launch` | `MIT` | `skills/launch-strategy/LICENSE` |
| 48 | `mermaid-diagram` | Mermaid 多类型图表 | [WH-2099/mermaid-skill](https://github.com/WH-2099/mermaid-skill) | `.claude/skills/mermaid` | `MIT` | `skills/mermaid-diagram/LICENSE` |

## 按上游仓库汇总（12 个上游仓库）

| 上游仓库 | 协议 | 引入数量 | 对应本平台技能（Slug） |
|---|---|---:|---|
| [coreyhaines31/marketingskills](https://github.com/coreyhaines31/marketingskills) | `MIT` | 3 | `marketing-copywriting`, `seo-audit`, `launch-strategy` |
| [obra/superpowers](https://github.com/obra/superpowers) | `MIT` | 3 | `brainstorming`, `writing-plans`, `using-git-worktrees` |
| [anthropics/skills](https://github.com/anthropics/skills) | `Apache-2.0` | 3 | `mcp-builder`, `webapp-testing`, `internal-comms` |
| [vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills) | `MIT` | 2 | `react-best-practices`, `web-design-guidelines` |
| [product-on-purpose/pm-skills](https://github.com/product-on-purpose/pm-skills) | `Apache-2.0` | 2 | `deliver-prd`, `discover-competitive-analysis` |
| [kepano/obsidian-skills](https://github.com/kepano/obsidian-skills) | `MIT` | 2 | `obsidian-markdown`, `json-canvas` |
| [nimrodfisher/data-analytics-skills](https://github.com/nimrodfisher/data-analytics-skills) | `MIT` | 2 | `ab-test-analysis`, `cohort-analysis` |
| [Agents365-ai/drawio-skill](https://github.com/Agents365-ai/drawio-skill) | `MIT` | 1 | `drawio-diagram` |
| [supabase/agent-skills](https://github.com/supabase/agent-skills) | `MIT` | 1 | `postgres-best-practices` |
| [K-Dense-AI/claude-scientific-skills](https://github.com/K-Dense-AI/claude-scientific-skills) | `MIT` | 1 | `exploratory-data-analysis` |
| [SpecterOps/skills](https://github.com/SpecterOps/skills) | `Apache-2.0` | 1 | `owasp-security-code-review` |
| [WH-2099/mermaid-skill](https://github.com/WH-2099/mermaid-skill) | `MIT` | 1 | `mermaid-diagram` |

## 变更与适配声明

依据各上游项目的 `MIT` 及 `Apache-2.0` 协议，本平台在保留原版版权声明与协议正文的前提下，对上述技能进行了以下适配性修改：

- 增补面向中文用户的能力定位说明、适用场景与示例提示语；
- 将特定外部客户端的路径或工具调用说明泛化适配为 OpenClaude 平台通用命令（如 `oc-web`、`oc-browser` 等）；
- 对示例片段进行公开市场脱敏（移除内联脚本示范或疑似密钥字样），以确保通过 `skillScanner` 静态安全门禁。
