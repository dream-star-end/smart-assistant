# Draw.io 配色与视觉主题参考（Style Presets）

当用户指定风格（如默认清晰、商务报告、暗色演示、色盲友好、手绘白板）时，按下方语义角色统一 `fillColor`、`strokeColor`、`fontColor` 与连线样式，避免整图色彩杂乱。

## 1. 默认语义配色（Default — 通用技术架构）

| 角色 | fillColor | strokeColor | fontColor | 适用元素 |
|---|---|---|---|---|
| Primary / Service | `#dae8fc` | `#6c8ebf` | `#1a1a1a` | 核心服务、应用模块 |
| Success / Database | `#d5e8d4` | `#82b366` | `#1a1a1a` | 数据库、存储、成功状态 |
| Warning / Queue | `#fff2cc` | `#d6b656` | `#1a1a1a` | 消息队列、缓冲、条件判断 |
| Accent / Gateway | `#ffe6cc` | `#d79b00` | `#1a1a1a` | API 网关、负载均衡、入口 |
| Secondary / Security | `#e1d5e7` | `#9673a6` | `#1a1a1a` | 鉴权、安全、AI 模型/智能体 |
| Neutral / External | `#f5f5f5` | `#666666` | `#333333` | 外部系统、第三方依赖 |
| Danger / Alert | `#f8cecc` | `#b85450` | `#1a1a1a` | 告警、错误分支、阻断节点 |

## 2. 商务汇报主题（Corporate）

- **主色（核心系统）**：`fillColor=#e8eef5;strokeColor=#2c5282;fontColor=#1a202c;`
- **辅色（数据/平台）**：`fillColor=#edf2f7;strokeColor=#4a5568;fontColor=#1a202c;`
- **强调色（关键入口/核心亮点）**：`fillColor=#fefcbf;strokeColor=#b7791f;fontColor=#1a202c;`
- **字号与连线**：正文字号 `fontSize=12;`，容器标题 `fontSize=13;fontStyle=1;`，连线统一 `strokeColor=#4a5568;strokeWidth=1.5;`

## 3. 暗色主题（Dark — 适合深色 PPT 与大屏）

- 在 `<mxGraphModel>` 上设置 `background="#1a202c"`；
- **所有节点必须显式设浅色文字** `fontColor=#f7fafc;`，否则默认黑色文字在深底不可读；
- **所有连线必须显式设浅色线条与文字** `strokeColor=#a0aec0;fontColor=#e2e8f0;`；
- 推荐深底高对比填充：
  - 服务：`fillColor=#2b4c7e;strokeColor=#63b3ed;`
  - 存储：`fillColor=#22543d;strokeColor=#68d391;`
  - 队列/判断：`fillColor=#744210;strokeColor=#f6e05e;`
  - 网关/强调：`fillColor=#7b341e;strokeColor=#f6ad55;`
  - 告警：`fillColor=#742a2a;strokeColor=#fc8181;`

## 4. 色盲友好主题（Colorblind-Safe — Okabe-Ito）

使用加粗边框（`strokeWidth=2;`）并配合形状区分角色（圆柱表存储、菱形表判断、虚线表外部系统）：
- 天蓝：`fillColor=#cfe8ff;strokeColor=#0072b2;`
- 橙色：`fillColor=#ffe2c2;strokeColor=#e69f00;`
- 蓝绿：`fillColor=#cceee5;strokeColor=#009e73;`
- 淡紫：`fillColor=#f2d9e6;strokeColor=#cc79a7;`
- 朱红：`fillColor=#ffd6cc;strokeColor=#d55e00;`

## 5. 手绘白板风格（Hand-Drawn / Sketch）

在所有节点与连线的 `style` 中追加 `sketch=1;curveFitting=1;jiggle=2;`，适合早期方案脑暴与概念演示。

## 主题叠加结构预设的规则

当主题色与 `references/diagram-types.md` 中的结构预设（如 ERD `shape=table`、UML `swimlane`）同时生效时：**保留结构关键词，用主题色覆盖默认填充/描边色**；但 `fillColor=none` 属于结构透明声明，不可被覆盖。
