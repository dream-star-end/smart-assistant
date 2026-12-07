---
name: json-canvas
description: "遵循 JSON Canvas 1.0 规范创建、编辑与校验 Obsidian .canvas 无限画布文件，涵盖 nodes、edges、groups、颜色、坐标排版与 CJK 宽度建议，适用于思维导图、项目白板、流程图与文献关系图谱。"
version: 1.0.0
---

# JSON Canvas 白板文件编写与校验（JSON Canvas 1.0）

## 技能定位与适用场景

用于生成、修改与校验符合 [JSON Canvas Spec 1.0](https://jsoncanvas.org/spec/1.0/) 标准的 `.canvas` 文件，可直接在 Obsidian Canvas 及其他支持 JSON Canvas 开放标准的白板工具中打开渲染。

适用场景：
- 将大纲、知识结构或头脑风暴结果转换为**思维导图 `.canvas`**
- 搭建分泳道/分状态的**项目看板白板**（使用 `group` 容器组织任务卡片）
- 将多篇论文、笔记与参考网址串联为**科研文献关系图谱**
- 绘制带分支判断与箭头的**业务/架构流程图**

---

## 一、顶层文件结构与常用工作流

`.canvas` 是标准 UTF-8 JSON 文件，包含两个可选的顶层数组：

```json
{
  "nodes": [],
  "edges": []
}
```

### 标准操作步骤
1. **新建画布**：以 `{"nodes": [], "edges": []}` 为基础，为每个节点与每条连线生成全局唯一的 16 位小写十六进制 ID（例如 `"6f0ad84f44ce9c17"`）。
2. **规划坐标与分组**：先放置 `group` 分组容器，再把子节点放入容器坐标范围内（**数组顺序即 z-index 层级**：靠前的节点在底层，靠后的节点在顶层，因此 `group` 必须排在其子节点前面）。
3. **添加节点与连线**：确保每条边的 `fromNode` 和 `toNode` 均指向已存在的节点 ID，合理指定 `fromSide` / `toSide` 锚点方向避免线条交叉。
4. **程序化写盘**：始终直接通过 JSON 序列化写入 `.canvas` 文件，切勿手工字符串拼接，避免换行符或双引号转义损坏 JSON。
5. **落盘校验**：每次生成或编辑后，运行文末校验清单（可用 Python `json.loads` 快速校验语法、ID 唯一性与边引用完整性）。

---

## 二、节点规范（Nodes）

### 通用节点字段

| 字段 | 必填 | 类型 | 说明 |
|---|---|---|---|
| `id` | 是 | string | 全局唯一 16 位小写十六进制字符串（64-bit 随机值） |
| `type` | 是 | string | 取值：`text`、`file`、`link`、`group` |
| `x` | 是 | integer | 左上角 X 坐标（像素，可为负，向右递增） |
| `y` | 是 | integer | 左上角 Y 坐标（像素，可为负，向下递增） |
| `width` | 是 | integer | 节点宽度（像素） |
| `height` | 是 | integer | 节点高度（像素） |
| `color` | 否 | canvasColor | 预设色号 `"1"`–`"6"` 或十六进制色值（如 `"#2B6CB0"`） |

### 1. 文本节点（`type: "text"`）

必填专属字段：`text`（支持完整 Markdown 语法的字符串）。

```json
{
  "id": "6f0ad84f44ce9c17",
  "type": "text",
  "x": 0,
  "y": 0,
  "width": 420,
  "height": 180,
  "text": "# 核心议题\n\n这里支持 **Markdown** 与列表排版。"
}
```

**常见转义避坑**：
- **换行符**：JSON 字符串内使用单个 `\n` 表示换行，切勿写成字面量 `\\n`（渲染器会直接显示 `\n` 两个字符）。
- **双引号**：文本内的英文双引号必须转义为 `\"`（例如 `"text": "产品的\"核心卖点\""`），未转义会导致整份 `.canvas` 解析失败。

### 2. 文件节点（`type: "file"`）

| 字段 | 必填 | 类型 | 说明 |
|---|---|---|---|
| `file` | 是 | string | 相对于库根目录的文件路径（如 `"文献/论文A.pdf"`）；路径含双引号时须转义为 `\"` |
| `subpath` | 否 | string | 指向笔记内的标题或块 ID（必须以 `#` 开头，如 `"#核心结论"` 或 `"#^block-id"`） |

```json
{
  "id": "a1b2c3d4e5f67890",
  "type": "file",
  "x": 520,
  "y": 0,
  "width": 420,
  "height": 280,
  "file": "笔记/架构设计.md",
  "subpath": "#核心模块"
}
```

### 3. 链接节点（`type: "link"`）

必填专属字段：`url`（完整外部 URL）。

```json
{
  "id": "c3d4e5f678901234",
  "type": "link",
  "x": 1020,
  "y": 0,
  "width": 380,
  "height": 160,
  "url": "https://jsoncanvas.org/spec/1.0/"
}
```

### 4. 分组容器（`type: "group"`）

用于框选归类多个子节点，应排在 `nodes` 数组靠前位置（低 z-index）。

| 字段 | 必填 | 类型 | 说明 |
|---|---|---|---|
| `label` | 否 | string | 分组标题 |
| `background` | 否 | string | 背景图片路径 |
| `backgroundStyle` | 否 | string | `cover`、`ratio` 或 `repeat` |

```json
{
  "id": "d4e5f6789012345a",
  "type": "group",
  "x": -40,
  "y": -60,
  "width": 960,
  "height": 540,
  "label": "第一阶段：需求调研",
  "color": "4"
}
```

---

## 三、连线规范（Edges）

| 字段 | 必填 | 类型 | 默认值 | 说明 |
|---|---|---|---|---|
| `id` | 是 | string | - | 全局唯一 16 位十六进制 ID |
| `fromNode` | 是 | string | - | 起点节点 ID |
| `fromSide` | 否 | string | - | `top`、`right`、`bottom`、`left` |
| `fromEnd` | 否 | string | `none` | 起点箭头样式：`none` 或 `arrow` |
| `toNode` | 是 | string | - | 终点节点 ID |
| `toSide` | 否 | string | - | `top`、`right`、`bottom`、`left` |
| `toEnd` | 否 | string | `arrow` | 终点箭头样式：`none` 或 `arrow` |
| `color` | 否 | canvasColor | - | 连线颜色 |
| `label` | 否 | string | - | 连线标签文字 |

```json
{
  "id": "0123456789abcdef",
  "fromNode": "6f0ad84f44ce9c17",
  "fromSide": "right",
  "toNode": "a1b2c3d4e5f67890",
  "toSide": "left",
  "toEnd": "arrow",
  "label": "支撑"
}
```

---

## 四、配色预设与坐标排版建议

### 预设色号（`canvasColor`）

| 色号 | 语义色彩 | 常见视觉用途 |
|---|---|---|
| `"1"` | 红色（Red） | 风险、阻塞、待处理、反方观点 |
| `"2"` | 橙色（Orange） | 进行中、提醒、待复核 |
| `"3"` | 黄色（Yellow） | 决策节点、核心假设、重点高亮 |
| `"4"` | 绿色（Green） | 已完成、正向验证、推荐方案 |
| `"5"` | 青色（Cyan） | 核心主题、数据/指标、概念节点 |
| `"6"` | 紫色（Purple） | 参考资料、外部链接、扩展阅读 |

### 坐标与 CJK 中文节点尺寸建议

- 节点间距保持 **60–100 px**；分组容器内部四周留 **30–50 px** 内边距（顶部多留 50–60 px 给分组标题）。
- 坐标与尺寸优先取 **20 的整数倍**，便于网格对齐。
- **中文（CJK）字符宽度适配**：中文字符比拉丁字母更宽，推荐宽度为英文参考值的 **约 1.5 倍**，避免文字拥挤或异常断行：

| 节点类型 | 英文建议宽度 | 中文推荐宽度（1.5x） | 建议高度 |
|---|---|---|---|
| 简短卡片（1–3 行） | 200–300 | **300–440** | 100–160 |
| 中等卡片（标题 + 要点） | 300–450 | **440–640** | 180–300 |
| 长文卡片（多段/清单） | 400–600 | **580–840** | 300–500 |
| 文件预览（Markdown/PDF） | 300–500 | **420–680** | 220–400 |
| 外部链接预览 | 250–400 | **360–540** | 120–200 |

---

## 五、快速范例：中文思维导图骨架

完整范例（含**中文思维导图、中文项目白板、中文文献关系图谱、业务流程图**）详见 [references/EXAMPLES.md](references/EXAMPLES.md)。

```json
{
  "nodes": [
    {
      "id": "10a1b2c3d4e5f601",
      "type": "text",
      "x": 0,
      "y": 140,
      "width": 380,
      "height": 140,
      "color": "5",
      "text": "# 2026 产品增长策略\n\n核心目标：提升新客 30 日留存"
    },
    {
      "id": "10a1b2c3d4e5f602",
      "type": "text",
      "x": 480,
      "y": 0,
      "width": 420,
      "height": 140,
      "color": "4",
      "text": "## 1. 新手引导重构\n\n- 首日任务拆解为 3 步\n- 缩短首次核心价值触达时间"
    },
    {
      "id": "10a1b2c3d4e5f603",
      "type": "text",
      "x": 480,
      "y": 240,
      "width": 420,
      "height": 140,
      "color": "3",
      "text": "## 2. 留存触达机制\n\n- 第 3 天场景化回访提醒\n- 沉默用户分层召回实验"
    }
  ],
  "edges": [
    {
      "id": "20a1b2c3d4e5f601",
      "fromNode": "10a1b2c3d4e5f601",
      "fromSide": "right",
      "toNode": "10a1b2c3d4e5f602",
      "toSide": "left",
      "label": "首日激活"
    },
    {
      "id": "20a1b2c3d4e5f602",
      "fromNode": "10a1b2c3d4e5f601",
      "fromSide": "right",
      "toNode": "10a1b2c3d4e5f603",
      "toSide": "left",
      "label": "周期留存"
    }
  ]
}
```

---

## 六、落盘前校验清单（Validation Checklist）

每次创建或修改 `.canvas` 文件后，逐项确认：

1. **ID 全局唯一**：所有 `nodes` 与 `edges` 的 `id` 互不重复，建议均为 16 位小写十六进制字符串。
2. **边引用完整**：每条边的 `fromNode` 和 `toNode` 均存在于 `nodes` 数组中（无悬空边）。
3. **类型专属字段齐全**：`text` 节点有 `text`、`file` 节点有 `file`、`link` 节点有 `url`。
4. **枚举值合法**：
   - `type` ∈ `{text, file, link, group}`
   - `fromSide` / `toSide` ∈ `{top, right, bottom, left}`
   - `fromEnd` / `toEnd` ∈ `{none, arrow}`
5. **颜色值合法**：`"1"`–`"6"` 或标准 `#RRGGBB` 十六进制色值。
6. **分组层级正确**：`group` 节点在 `nodes` 数组中的顺序位于其内部子节点之前。
7. **无重叠遮挡**：普通节点之间保持合理间距，中文节点宽度已考虑 1.5x 余量。
8. **转义正确**：换行用 `\n`、文本与路径内双引号已转义为 `\"`。
9. **JSON 可解析**：可使用一行 Python 脚本快速校验：

```bash
python3 -c '
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
nodes = d.get("nodes", [])
edges = d.get("edges", [])
ids = [x["id"] for x in nodes + edges]
assert len(ids) == len(set(ids)), "Duplicate IDs found"
nids = {n["id"] for n in nodes}
for e in edges:
    assert e["fromNode"] in nids and e["toNode"] in nids, f"Dangling edge: {e}"
print(f"OK: {len(nodes)} nodes, {len(edges)} edges")
' your-board.canvas
```

---

## 上游来源与开源致谢

- 上游仓库：[kepano/obsidian-skills](https://github.com/kepano/obsidian-skills)（`plugins/obsidian/skills/json-canvas`）
- 规范来源：[JSON Canvas Spec 1.0](https://jsoncanvas.org/spec/1.0/)
- 开源协议：MIT License（详见同目录 [LICENSE](LICENSE)）
- OpenClaude 平台适配：完整保留 JSON Canvas 1.0 规范、CJK 排版尺寸表与校验清单，补充中文思维导图、项目白板与文献关系图谱范例及一键 Python 完整性校验命令。
