# Obsidian 提示框（Callouts）速查参考

## 基础写法

```markdown
> [!note]
> 这是一个基础提示框。

> [!info] 自定义标题
> 支持在类型标识后直接写自定义标题。

> [!tip] 仅标题提示框（无正文）
```

## 折叠提示框（Foldable Callouts）

```markdown
> [!faq]- 默认折叠
> 用户点击标题栏后展开查看详情。

> [!faq]+ 默认展开
> 默认可见，用户可点击标题栏手动收起。
```

## 嵌套提示框（Nested Callouts）

```markdown
> [!question] 外层问题
> > [!note] 内层补充
> > 支持多级引用嵌套结构。
```

## 内置 Callout 类型总表

| 主类型 | 等价别名 | 默认视觉特征 | 推荐中文场景 |
|---|---|---|---|
| `note` | - | 蓝色 / 铅笔 | 通用说明、背景备注 |
| `abstract` | `summary`, `tldr` | 青色 / 剪贴板 | 摘要、TL;DR、核心结论 |
| `info` | - | 蓝色 / 信息图标 | 客观参数、元数据补充 |
| `todo` | - | 蓝色 / 复选框 | 待办清单、后续跟进 |
| `tip` | `hint`, `important` | 青蓝 / 火焰 | 最佳实践、重要技巧 |
| `success` | `check`, `done` | 绿色 / 对勾 | 验收通过、正向结论 |
| `question` | `help`, `faq` | 黄色 / 问号 | 待澄清问题、常见问答 |
| `warning` | `caution`, `attention` | 橙色 / 感叹号 | 避坑提醒、兼容性注意 |
| `failure` | `fail`, `missing` | 红色 / 叉号 | 失败复盘、缺失项 |
| `danger` | `error` | 红色 / 闪电 | 高危操作、阻断告警 |
| `bug` | - | 红色 / 缺陷图标 | 已知 Bug、异常排查 |
| `example` | - | 紫色 / 列表 | 范例演示、对照样本 |
| `quote` | `cite` | 灰色 / 引号 | 名言摘录、文献原文 |

## 自定义 Callout（CSS 片段）

可在库内 `.obsidian/snippets/` 中定义自定义类型：

```css
.callout[data-callout="custom-type"] {
  --callout-color: 255, 0, 0;
  --callout-icon: lucide-alert-circle;
}
```
