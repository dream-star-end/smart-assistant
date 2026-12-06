---
name: drawio-diagram
description: "生成与编辑可在 draw.io / diagrams.net 中无损二次编辑的 `.drawio` XML 图表文件：覆盖系统架构图、UML 类图与时序图、ER 数据库图、BPMN 流程图、网络拓扑与跨职能泳道图，内置严谨 XML 语法、容器嵌套、正交连线与防错校验规范。"
version: 1.0.0
---

# 可编辑 draw.io 图表工程指南（Draw.io Diagram）

## 平台定位与适用场景

本技能用于直接产出**结构规范、可在 draw.io 桌面端 / diagrams.net 网页端 / VS Code draw.io 插件中无损二次编辑的 `.drawio` XML 源文件**（而非不可编辑的扁平位图），适用于：
- 系统架构图（微服务、云原生分层、数据流、部署拓扑、C4 模型）；
- 软件工程图（UML 类图、时序图、实体关系 ER 图、状态流转图）；
- 业务与组织图（跨职能泳道图、BPMN 流程、决策树、项目路线图）；
- 对已有 `.drawio` 文件做局部增删节点、调整连线、统一配色主题或重构布局。

> **选型建议**：当用户需要高度可控的视觉排布、分层容器、后续手动微调或导入 PPT/Word 交付时，优先用本技能输出 `.drawio`；若只需在 Markdown 文档中快速嵌入轻量化代码驱动图表，可选用 `mermaid-diagram`。

---

## OpenClaude 平台工作流

1. **需求与外部资料采集**：
   - 根据用户描述确定图表类型、阅读对象、布局方向（`TB` 自上而下或 `LR` 从左到右）与输出路径（默认保存为工作区 `<name>.drawio`）；
   - 如需参考公开网页中的架构说明、API 文档或云服务说明，使用 `oc-web extract <url>` 读取内容（需要动态渲染时用 `oc-browser`），切勿自行拼装未封装抓取命令；
   - 如需从工作区代码、SQL DDL、OpenAPI 或基础设施配置画图，直接读取本地文件提取真实组件关系，并在图注中区分“代码实测关系”与“合理推断关系”。
2. **查阅对应规范参考**：
   - 确定图表类型与结构样式 → 读 [references/diagram-types.md](references/diagram-types.md)
   - 手写或修改 `.drawio` XML、连线路由、菱形分支与坐标对齐 → 读 [references/xml-authoring.md](references/xml-authoring.md)
   - 查找标准内置图形、UML/容器/连线关键词 → 读 [references/shapes.md](references/shapes.md)
   - 应用统一配色主题（默认/商务/暗色/色盲友好/手绘风） → 读 [references/style-presets.md](references/style-presets.md)
3. **优先直接生成干净、可编辑的 `.drawio` XML 文件**：
   - 遵循下文 XML 骨架、容器父子相对坐标、正交连线与 10px 网格对齐规则写入 `<filename>.drawio`。
4. **自动结构校验（必做）**：
   生成 `.drawio` 后，务必用 `python3` 运行一次轻量 XML 良构性与关键约束自检（核对 `xml.etree.ElementTree` 可解析、存在根单元 `id="0"` 与 `id="1"`、无重复 `id`、所有 `edge="1"` 单元均含非自闭合的 `<mxGeometry relative="1" as="geometry"/>` 且 `source`/`target` 指向已存在节点）：
   ```bash
   python3 -c '
   import sys, xml.etree.ElementTree as ET
   tree = ET.parse(sys.argv[1])
   cells = tree.findall(".//mxCell")
   ids = [c.get("id") for c in cells]
   assert "0" in ids and "1" in ids, "Missing root cells 0/1"
   assert len(ids) == len(set(ids)), "Duplicate mxCell id"
   id_set = set(ids)
   for c in cells:
       if c.get("edge") == "1":
           assert c.find("mxGeometry") is not None, f"Edge {c.get(\"id\")} missing mxGeometry"
           for attr in ("source", "target"):
               ref = c.get(attr)
               if ref:
                   assert ref in id_set, f"Edge {c.get(\"id\")} dangling {attr}={ref}"
   print(f"OK: {len(cells)} cells validated")
   ' diagram.drawio
   ```
5. **可选导出与视觉验收**：
   - 若当前环境安装了 `drawio` CLI，可按需导出 PNG / SVG / PDF（导出草稿图检查排版重叠时不要加 `-e`，最终可编辑 PNG 加 `-e -s 2`；导出 SVG 并在网页/PPT 中展示文字时在文本单元样式中加 `convertToSvg=1;`）；
   - 若环境无 `drawio` CLI，交付已通过 XML 校验的 `.drawio` 文件，并提示用户可直接拖入 [app.diagrams.net](https://app.diagrams.net) 或 draw.io 桌面端/IDE 插件一键打开编辑与导出。

---

## `.drawio` XML 核心硬规则（零故障底线）

### 1. 合法文件骨架
```xml
<?xml version="1.0" encoding="UTF-8"?>
<mxfile host="drawio" version="26.0.0">
  <diagram id="page-1" name="Page-1">
    <mxGraphModel dx="1200" dy="800" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="1600" pageHeight="900">
      <root>
        <mxCell id="0" />
        <mxCell id="1" parent="0" />
        <!-- 业务图形与连线从 id="2" 或语义化唯一 id 开始 -->
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>
```
- **保留 ID**：`id="0"` 与 `id="1"` 必填且永不复用；其余节点使用唯一且语义化的 ID（如 `svc_order`、`db_main`、`edge_1`）；
- **XML 合法转义**：属性值中特殊字符必须转义为 `&amp;`、`&lt;`、`&gt;`、`&quot;`；多行标签用 `&#xa;` 换行（勿写字面 `\n`）；XML 注释内**严禁出现连续双连字符 `--`**；
- **安全与隐私红线**：**绝不在节点属性、标签或注释中写入真实密钥、Token、内网密码或敏感凭据**。

### 2. 容器与父子相对坐标
分层架构或泳道分组必须使用真实父子嵌套（而非把小框硬叠在大框上面）：
- 带标题栏分组：`style="swimlane;startSize=30;rounded=1;whiteSpace=wrap;html=1;..."`
- 不截获子元素连线的普通容器：追加 `container=1;pointerEvents=0;`
- **子元素必须设 `parent="<容器id>"`**，其 `x`/`y` 坐标是**相对于容器左上角**的坐标（注意给标题栏留出 `y >= 40` 的顶部间距）。

### 3. 连线（Edge）防穿模与防错规则
- **禁止自闭合连线**：每个 `edge="1"` 的 `<mxCell>` 必须包含 `<mxGeometry relative="1" as="geometry" />` 子元素，否则 draw.io 不渲染；
- **默认正交圆角样式**：`edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;endArrow=block;endSize=8;`
- **多连线端口分散（Pinning）**：同一节点单边接入 2 条及以上连线时，必须显式分配 `exitX`/`exitY`/`entryX`/`entryY`（例如底边 3 条线分别设 `exitX=0.25 / 0.5 / 0.75`、`exitY=1`），防止箭头叠成一团；
- **菱形判断节点分支避坑**：从菱形出口引线务必向外走；若两个分支目标位于菱形左右下方，建议直接用 `edgeStyle=none` 从左下边中点（`exitX=0.25;exitY=0.75`）与右下边中点（`exitX=0.75;exitY=0.75`）拉直线连向目标顶边中点，干净对称不穿菱形；
- **长标签防遮挡**：线条上的短标签（如 `是` / `否`、`HTTP`）可贴线放置，长标签加 `labelBackgroundColor=#ffffff;` 并尽量精简，避免遮断拐角；
- **显式拐点（Waypoints）**：跨越中间节点的长连线，在 `<mxGeometry>` 内用 `<Array as="points"><mxPoint x="..." y="..."/></Array>` 绕行外侧走廊。

### 4. 网格、间距与语义配色
- **10px 网格对齐**：所有 `x`、`y`、`width`、`height` 取 10 的整数倍，方便人类后续拖拽微调；中文文本节点宽度按字符数留足余量（建议单行 6–8 个汉字配 `width="140"`–`180"`，高度 `height="50"`–`60"`，避免文字撑破边框）；
- **按复杂度留白**：≤5 节点水平间距 ~200px / 垂直 ~150px；6–10 节点水平 ~280px / 垂直 ~200px；>10 节点水平 ~350px / 垂直 ~250px，并在行/列间预留 ~80px 纯净走线走廊；
- **语义配色表（未指定主题时默认采用）**：
  - 蓝 `#dae8fc` / `#6c8ebf`：核心服务、应用端
  - 绿 `#d5e8d4` / `#82b366`：数据库、存储、成功状态
  - 黄 `#fff2cc` / `#d6b656`：消息队列、缓冲、条件判断
  - 橙 `#ffe6cc` / `#d79b00`：网关、API 入口、负载均衡
  - 紫 `#e1d5e7` / `#9673a6`：鉴权、安全、AI 模型/智能体
  - 灰 `#f5f5f5` / `#666666`：外部系统、第三方依赖
  - 红 `#f8cecc` / `#b85450`：告警、异常、阻断节点
- **自动图例（Legend）**：当整张图使用 ≥3 种语义色时，在画布空白角落（如左下角）添加一个只包含实际出现角色的简洁图例容器。

---

## 局部修改既有 `.drawio` 文件原则

当用户要求修改已有 `.drawio` 文件时：
- 仅修改目标节点或连线，**严格保留原有节点 ID、手工调整好的坐标、自定义样式与多页结构**；
- 除非用户明确要求彻底重排方向（如从 TB 改成 LR），否则不要推倒重画整张图。

---

## 参考文档索引

- [references/xml-authoring.md](references/xml-authoring.md)：完整 XML 编写细则、容器、连线端口、菱形分支与图例范例
- [references/diagram-types.md](references/diagram-types.md)：ERD、UML 类图、时序图、C4、系统架构、深度学习模型、BPMN 与泳道图结构预设
- [references/shapes.md](references/shapes.md)：常用内置图形、UML 图元、容器与连线样式速查表
- [references/style-presets.md](references/style-presets.md)：内置与自定义配色视觉主题应用规范

---

## 上游开源致谢

本技能 XML 工程规范、图型预设与配色方法论改编自开源项目 [Agents365-ai/drawio-skill](https://github.com/Agents365-ai/drawio-skill)（`skills/drawio-skill`，基于 **MIT** 协议授权），并针对 OpenClaude 平台精简为无外部依赖、优先交付可编辑 `.drawio` XML 的纯净工作流。完整协议见同目录 `LICENSE`。
