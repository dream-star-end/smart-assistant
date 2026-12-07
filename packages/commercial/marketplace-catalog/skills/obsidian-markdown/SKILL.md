---
name: obsidian-markdown
description: "创建与编辑符合 Obsidian Flavored Markdown 规范的知识库笔记，完整支持双链（Wikilinks）、内容嵌入（Embeds）、提示框（Callouts）、YAML 属性（Properties）、层级标签、高亮、注释、数学公式与 Mermaid 图表。"
version: 1.0.0
---

# Obsidian Markdown 知识库笔记编写（Obsidian Flavored Markdown）

## 技能定位与适用场景

用于编写、重构与规范化 Obsidian 知识库（Vault）中的 `.md` 笔记。Obsidian 在标准 CommonMark 与 GFM（标题、粗斜体、列表、引用、代码块、表格、任务清单）之上，扩展了双链、块引用、内联嵌入、折叠 Callout、YAML 属性等知识管理语法。

适用场景：
- 搭建或整理个人/团队 Obsidian 知识库、MOC（Map of Content）主题索引页与常青笔记
- 批量规范笔记的 YAML Frontmatter 属性、标签体系与双链结构
- 将零散摘录、读书笔记、会议纪要或科研资料转化为结构化、可互链的 Obsidian Markdown

---

## 一、创建 Obsidian 笔记的标准工作流

1. **编写 YAML Properties（Frontmatter）**：在文件最顶部添加 `title`、`tags`、`aliases`、状态与日期等元数据（详见 [references/PROPERTIES.md](references/PROPERTIES.md)）。
2. **组织正文结构**：使用标准 Markdown 构建清晰层级，并按需加入下方 Obsidian 扩展语法。
3. **建立库内双链**：库内笔记互联一律优先使用 `[[双链]]`（重命名文件时 Obsidian 可自动更新所有引用）；外部网页链接使用标准 `[文本](https://...)`。
4. **内联嵌入素材**：使用 `![[...]]` 嵌入其他笔记片段、图片、PDF 指定页或检索块（详见 [references/EMBEDS.md](references/EMBEDS.md)）。
5. **突出重点信息**：使用 `> [!type]` Callout 呈现摘要、提示、警告、FAQ 折叠块（详见 [references/CALLOUTS.md](references/CALLOUTS.md)）。
6. **核验渲染细节**：检查表格内双链管道符转义、YAML 内双链引号包裹、标签合法性与块 ID 位置，确保在 Obsidian 阅读视图下无破版。

---

## 二、核心语法规范

### 1. 内部双链（Wikilinks）

```markdown
[[笔记名称]]                           链接到指定笔记
[[笔记名称|自定义显示文字]]             自定义链接显示文本
[[笔记名称#二级标题]]                  链接到指定标题
[[笔记名称#^block-id]]                 链接到指定块（Block）
[[#本页标题]]                          链接到当前笔记内的标题
```

**常见避坑要点**：
- **表格中的双链别名必须转义管道符**：在 Markdown 表格单元格里写成 `[[笔记名称\|别名]]`，否则 `|` 会被误判为表格分列符。
- **表格前留空行**：当表格紧跟在一段正文之后时，必须在表格上方留一个空行，否则会退化为纯文本。
- **双链按文件名解析，不按 `aliases` 解析**：直接写 `[[别名]]` 会成为未解析的断链；正确写法是 `[[真实文件名|别名]]`。

**定义块 ID（Block ID）**：
- 普通段落末尾直接加空格与 `^block-id`：

```markdown
这段核心结论可以被其他笔记精确引用。 ^core-conclusion
```

- 列表或引用块之后，需空一行再单独起一行写 `^block-id`：

```markdown
> 知识管理的本质不是囤积信息，而是建立可复用的连接。

^pkm-quote
```

### 2. 内容嵌入（Embeds）

在任意双链前加 `!` 即可在当前位置内联渲染目标内容（完整类型见 [references/EMBEDS.md](references/EMBEDS.md)）：

```markdown
![[笔记名称]]                          嵌入整篇笔记
![[笔记名称#核心结论]]                  仅嵌入指定章节
![[笔记名称#^core-conclusion]]          仅嵌入指定段落/列表块
![[架构图.png]]                         嵌入图片
![[架构图.png|600]]                     嵌入图片并限定宽度（px）
![[架构图.png|640x360]]                 嵌入图片并指定宽×高
![[行业白皮书.pdf#page=3]]              嵌入 PDF 指定页码
```

### 3. 提示框（Callouts）

```markdown
> [!note]
> 基础提示框。

> [!warning] 注意事项
> 自定义标题的警告提示框。

> [!faq]- 默认折叠的展开项
> 标题后的 `-` 表示默认折叠，`+` 表示默认展开。
```

内置常用类型：`note`、`abstract`（别名 `summary`/`tldr`）、`info`、`todo`、`tip`（别名 `hint`/`important`）、`success`（别名 `check`/`done`）、`question`（别名 `help`/`faq`）、`warning`（别名 `caution`/`attention`）、`failure`、`danger`、`bug`、`example`、`quote`。支持多层嵌套（`> > [!note]`）与自定义 CSS，详见 [references/CALLOUTS.md](references/CALLOUTS.md)。

### 4. 属性元数据（YAML Properties / Frontmatter）

```yaml
---
title: 知识库搭建指南
date: 2026-03-15
tags:
  - 知识管理/Obsidian
  - 工作流
aliases:
  - PKM 指南
  - Obsidian 规范
related:
  - "[[MOC-个人知识管理]]"
status: in-progress
cssclasses:
  - wide-page
---
```

- **默认系统属性**：`tags`（检索标签）、`aliases`（自动补全别名）、`cssclasses`（单页自定义样式类名）。
- **YAML 中的双链必须加双引号**：例如 `related: "[[目标笔记]]"`。若不加引号，YAML 会把 `[[...]]` 解析为嵌套数组而非双链！详见 [references/PROPERTIES.md](references/PROPERTIES.md)。

### 5. 标签（Tags）

```markdown
#知识管理                  单层中文或英文标签
#项目/2026/上线复盘         多级嵌套标签
#topic-with-hyphen         支持连字符与下划线
```

规则：支持任意语言字母、数字、`_`、`-` 和 `/`（用于层级嵌套）；**必须包含至少一个非数字字符**（`#2026` 无效，`#y2026` 或 `#2026年` 有效）；空格会截断标签（`#我的 标签` 只识别 `#我的`）。

### 6. 注释、高亮、公式、Mermaid 与脚注

```markdown
这段文字在阅读视图可见，%%这部分注释仅在源码/编辑模式可见%%。

%%
整块隐藏注释，适合放待核实草稿或 AI 整理备注。
%%

==重点高亮文本==
==🟡黄色重点高亮==（Obsidian 1.14.1+ 支持在 `==` 后紧跟 🔴🟠🟡🟢🔵🟣 彩色高亮）

行内公式：$e^{i\pi} + 1 = 0$

块级公式：
$$
\text{留存率}_t = \frac{N_t}{N_0} \times 100\%
$$

正文引用脚注[^1]，或使用行内脚注^[这是行内脚注]。

[^1]: 脚注详细说明。
```

**Mermaid 节点绑定库内双链**：在 `mermaid` 代码块中为节点添加 `class 节点ID internal-link;`，点击该节点可直接跳转到同名笔记。

---

## 三、中文知识库整理范例

### 范例 1：MOC 主题索引页（Map of Content）

````markdown
---
title: MOC-数据驱动产品增长
date: 2026-03-20
tags:
  - MOC
  - 产品增长/数据分析
aliases:
  - 增长分析总览
status: evergreen
---

# MOC · 数据驱动产品增长

> [!abstract] 主题导航
> 本页汇总增长实验、留存诊断与指标拆解的核心方法论与实战复盘，按「基础概念 → 实战模板 → 历史复盘」组织。

## 一、核心方法论卡片

| 模块 | 核心笔记 | 关键产出 | 状态 |
|---|---|---|---|
| 实验评估 | [[AB测试统计框架\|A/B 测试统计指南]] | SRM 检验与显著性判定 | 已沉淀 |
| 留存分析 | [[同期群留存模型\|同期群（Cohort）分析]] | 留存矩阵与曲线诊断 | 已沉淀 |
| 漏斗拆解 | [[转化漏斗与北极星指标\|漏斗拆解方法]] | 瓶颈定位与实验假设 | 完善中 |

## 二、关键概念速览

![[同期群留存模型#^smile-curve]]

## 三、近期项目复盘

- [[2026-Q1-新用户引导改版实验复盘]] —— D7 留存相对提升 ==🟢+11.4%==
- [[2026-02-会员续费定价调研]] —— 详见 [[2026-02-会员续费定价调研#定价弹性结论]]

> [!todo]- 待补充议题（点击展开）
> - [ ] 补充长期效应（Novelty Effect）与辛普森悖论案例
> - [ ] 关联 [[产品指标词典-2026版]] 中的营收口径定义
````

### 范例 2：文献 / 读书原子卡片笔记

````markdown
---
title: 文献笔记-卡片盒笔记法核心机制
date: 2026-03-18
author: Sönke Ahrens
source: "[[书目-卡片盒笔记法]]"
tags:
  - 读书笔记
  - 知识管理/卡片盒
aliases:
  - Zettelkasten 核心机制
rating: 4.8
---

# 卡片盒笔记法核心机制

> [!quote] 核心论断
> 写作不是思考的终点，而是思考本身；只有用自己的话重述并与旧卡片建立连接，信息才真正转化为知识。 ^core-thesis

## 关键拆解

1. **闪念笔记（Fleeting Notes）**：随时记录灵感，24–48 小时内清空归档，避免成为垃圾堆。
2. **文献笔记（Literature Notes）**：用自己的语言提炼作者论点，严禁整段复制粘贴，并标注页码（如 ![[卡片盒原书摘录.pdf#page=42]]）。
3. **永久笔记（Permanent Notes）**：每张卡片只讲一个原子观点，主动链接至 [[MOC-个人知识管理]] 与相关旧卡片。

## 关联思考

```mermaid
graph LR
    A[闪念笔记] --> B[文献提炼]
    B --> C[永久原子卡片]
    C --> D[MOC-个人知识管理]
    class D internal-link;
```

%% 待办：下周整理知识库时，检查过去一个月的闪念目录并合并重复卡片 %%
````

### 范例 3：项目周报与会议追踪笔记

````markdown
---
title: 项目周报-2026-W12-搜索体验升级
date: 2026-03-22
tags:
  - 项目管理/周报
  - 搜索优化
project: "[[项目-2026搜索体验升级]]"
status: active
---

# 2026-W12 搜索体验升级周报

> [!important] 本周里程碑
> 语义召回灰度放量至 ==50%==，零结果率由 8.6% 降至 4.1%，计划下周三评审全量上线。

## 行动项追踪

- [x] 完成高并发压测并归档报告（[[2026-03-20-搜索压测记录#P99延迟]]）
- [ ] 修复同义词词典冷启动抖动 —— 负责人：@后端团队
- [ ] 更新上线前检查表（参见 [[发布前检查清单]]）

## 架构快照

![[搜索链路V2架构图.png|650]]
````

---

## 参考文档

- 提示框完整列表与自定义 CSS：[references/CALLOUTS.md](references/CALLOUTS.md)
- 嵌入语法大全（图片/PDF/音视频/查询块）：[references/EMBEDS.md](references/EMBEDS.md)
- YAML 属性类型与标签规则：[references/PROPERTIES.md](references/PROPERTIES.md)
- 官方帮助文档：[Obsidian Flavored Markdown](https://help.obsidian.md/obsidian-flavored-markdown)

---

## 上游来源与开源致谢

- 上游仓库：[kepano/obsidian-skills](https://github.com/kepano/obsidian-skills)（`plugins/obsidian/skills/obsidian-markdown`）
- 开源协议：MIT License（详见同目录 [LICENSE](LICENSE)）
- OpenClaude 平台适配：完整保留原版 Obsidian Flavored Markdown 语法规范与三份参考速查表，补充中文定位说明与 MOC 索引、文献卡片、项目周报等中文知识库实操范例。
