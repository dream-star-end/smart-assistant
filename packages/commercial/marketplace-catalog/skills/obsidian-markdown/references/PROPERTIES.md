# Obsidian 属性（Properties / Frontmatter）速查参考

属性定义在笔记最顶部的 YAML Frontmatter 区块中：

```yaml
---
title: 示例笔记标题
date: 2026-03-15
tags:
  - 项目
  - 核心文档
aliases:
  - 示例别名
  - Demo Note
cssclasses:
  - custom-class
status: in-progress
rating: 4.5
completed: false
due: 2026-04-01T14:30:00
related:
  - "[[关联笔记]]"
---
```

## 支持的属性类型

| 类型 | 写法示例 | 说明 |
|---|---|---|
| Text（文本） | `title: 我的笔记` | 单行字符串；若包含双链务必加引号 |
| Number（数字） | `rating: 4.5` | 整数或浮点数 |
| Checkbox（复选框） | `completed: true` | `true` 或 `false` |
| Date（日期） | `date: 2026-03-15` | ISO `YYYY-MM-DD` 格式 |
| Date & Time（日期时间） | `due: 2026-03-15T14:30:00` | ISO 8601 时间戳 |
| List（列表） | `aliases: [别名A, 别名B]` 或多行 YAML 列表 | 文本或双链列表 |
| Tags（标签） | 专用于 `tags` 属性 | 不带 `#` 前缀，支持斜杠层级 |

> **关键提醒**：在 Text 或 List 属性中放入双链时，**必须使用引号包裹**，例如 `related: "[[另一篇笔记]]"`。未加引号的 `[[另一篇笔记]]` 会被 YAML 解析器识别为嵌套列表而非链接。

## 系统默认属性

- `tags`：笔记标签（参与全局搜索与关系图谱筛选）
- `aliases`：笔记别名（输入 `[[` 时在补全列表中提示；但直接写 `[[别名]]` 不会解析，需写 `[[真实文件名|别名]]`）
- `cssclasses`：在阅读/编辑视图为当前笔记附加自定义 CSS 类名

## 标签语法规则

```markdown
#标签
#父标签/子标签
#tag-with-dashes
#tag_with_underscores
```

- 允许字符：任意语言文字、数字、下划线 `_`、连字符 `-`、斜杠 `/`（表示层级嵌套）。
- 至少包含一个非数字字符（`#2026` 无效，`#2026年` 或 `#y2026` 有效）。
- 空格会终止标签解析；在 YAML Frontmatter 的 `tags` 列表中书写标签时**不要加 `#` 号**。
