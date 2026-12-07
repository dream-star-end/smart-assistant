# JSON Canvas 中文完整范例集

以下四套 `.canvas` 范例均严格遵循 JSON Canvas 1.0 规范（16 位唯一 hex ID、无悬空边、已针对中文字符做 1.5x 宽度适配），可直接保存为 `.canvas` 文件在 Obsidian 中打开。

---

## 范例一：中文思维导图（产品发布规划）

```json
{
  "nodes": [
    {
      "id": "a100000000000001",
      "type": "text",
      "x": 0,
      "y": 160,
      "width": 360,
      "height": 140,
      "color": "5",
      "text": "# AI 助手 V2.0 发布规划\n\n核心目标：30 天内获取 5,000 活跃试用团队"
    },
    {
      "id": "a100000000000002",
      "type": "text",
      "x": 460,
      "y": -40,
      "width": 440,
      "height": 140,
      "color": "4",
      "text": "## 核心卖点提炼\n\n- 零配置一键接入知识库\n- 实测分析任务提速 3 倍"
    },
    {
      "id": "a100000000000003",
      "type": "text",
      "x": 460,
      "y": 160,
      "width": 440,
      "height": 140,
      "color": "3",
      "text": "## 首发传播渠道\n\n- 公众号长文 + 3 分钟场景演示视频\n- 即刻 / 知乎 / GitHub Release 同步发布"
    },
    {
      "id": "a100000000000004",
      "type": "text",
      "x": 460,
      "y": 360,
      "width": 440,
      "height": 140,
      "color": "2",
      "text": "## 转化与留存埋点\n\n- 追踪注册 → 首条任务 → 7 日复访漏斗\n- 首周每日复盘异常反馈"
    }
  ],
  "edges": [
    {
      "id": "e100000000000001",
      "fromNode": "a100000000000001",
      "fromSide": "right",
      "toNode": "a100000000000002",
      "toSide": "left",
      "label": "价值主张"
    },
    {
      "id": "e100000000000002",
      "fromNode": "a100000000000001",
      "fromSide": "right",
      "toNode": "a100000000000003",
      "toSide": "left",
      "label": "获客分发"
    },
    {
      "id": "e100000000000003",
      "fromNode": "a100000000000001",
      "fromSide": "right",
      "toNode": "a100000000000004",
      "toSide": "left",
      "label": "数据闭环"
    }
  ]
}
```

---

## 范例二：中文项目看板白板（含 Group 分组泳道）

> 注意：所有 `group` 节点均排在 `nodes` 数组前部，确保渲染在底层、不会遮挡内部任务卡片。

```json
{
  "nodes": [
    {
      "id": "b200000000000001",
      "type": "group",
      "x": 0,
      "y": 0,
      "width": 420,
      "height": 520,
      "label": "待启动（To Do）",
      "color": "1"
    },
    {
      "id": "b200000000000002",
      "type": "group",
      "x": 480,
      "y": 0,
      "width": 420,
      "height": 520,
      "label": "进行中（In Progress）",
      "color": "3"
    },
    {
      "id": "b200000000000003",
      "type": "group",
      "x": 960,
      "y": 0,
      "width": 420,
      "height": 520,
      "label": "已验收（Done）",
      "color": "4"
    },
    {
      "id": "b200000000000004",
      "type": "text",
      "x": 30,
      "y": 60,
      "width": 360,
      "height": 120,
      "text": "### 支付退款对账脚本\n\n- 负责人：后端组\n- 截止：04-10"
    },
    {
      "id": "b200000000000005",
      "type": "text",
      "x": 30,
      "y": 210,
      "width": 360,
      "height": 120,
      "text": "### 移动端弱网重试提示\n\n- 负责人：前端组\n- 依赖：接口错误码定稿"
    },
    {
      "id": "b200000000000006",
      "type": "text",
      "x": 510,
      "y": 60,
      "width": 360,
      "height": 130,
      "color": "2",
      "text": "### 订单导出 CSV 性能优化\n\n- 进度：60%\n- 目标：10 万行导出 < 5 秒"
    },
    {
      "id": "b200000000000007",
      "type": "text",
      "x": 990,
      "y": 60,
      "width": 360,
      "height": 120,
      "text": "### ~~新用户引导弹窗 A/B 实验~~\n\n- 结果：首日转化 +8.2%（p=0.004）\n- 状态：已全量上线"
    }
  ],
  "edges": [
    {
      "id": "e200000000000001",
      "fromNode": "b200000000000006",
      "fromSide": "left",
      "toNode": "b200000000000005",
      "toSide": "right",
      "label": "接口联调前置"
    }
  ]
}
```

---

## 范例三：中文文献与研究关系图谱（文本 + 文件 + 链接混合）

```json
{
  "nodes": [
    {
      "id": "c300000000000001",
      "type": "group",
      "x": -40,
      "y": -60,
      "width": 440,
      "height": 640,
      "label": "一手文献与实验数据",
      "color": "6"
    },
    {
      "id": "c300000000000002",
      "type": "text",
      "x": 500,
      "y": 140,
      "width": 460,
      "height": 220,
      "color": "5",
      "text": "# 核心研究问题\n\n## 长上下文检索增强（RAG）的幻觉边界\n\n1. 分块粒度如何影响召回精度？\n2. 重排模型在中文专业语料上的边际收益有多大？"
    },
    {
      "id": "c300000000000003",
      "type": "file",
      "x": 0,
      "y": 0,
      "width": 360,
      "height": 160,
      "file": "文献库/RAG评估综述-2025.pdf"
    },
    {
      "id": "c300000000000004",
      "type": "file",
      "x": 0,
      "y": 200,
      "width": 360,
      "height": 160,
      "file": "笔记/中文向量模型对比实验.md",
      "subpath": "#召回率结论"
    },
    {
      "id": "c300000000000005",
      "type": "link",
      "x": 0,
      "y": 400,
      "width": 360,
      "height": 140,
      "url": "https://arxiv.org/abs/2312.10997"
    },
    {
      "id": "c300000000000006",
      "type": "file",
      "x": 1060,
      "y": 120,
      "width": 420,
      "height": 260,
      "file": "图表/分块大小与准确率曲线.png"
    }
  ],
  "edges": [
    {
      "id": "e300000000000001",
      "fromNode": "c300000000000003",
      "fromSide": "right",
      "toNode": "c300000000000002",
      "toSide": "left",
      "label": "提供评测基准"
    },
    {
      "id": "e300000000000002",
      "fromNode": "c300000000000004",
      "fromSide": "right",
      "toNode": "c300000000000002",
      "toSide": "left",
      "label": "实证支撑"
    },
    {
      "id": "e300000000000003",
      "fromNode": "c300000000000005",
      "fromSide": "right",
      "toNode": "c300000000000002",
      "toSide": "left",
      "color": "6",
      "label": "理论来源"
    },
    {
      "id": "e300000000000004",
      "fromNode": "c300000000000002",
      "fromSide": "right",
      "toNode": "c300000000000006",
      "toSide": "left",
      "color": "4",
      "label": "可视化结果"
    }
  ]
}
```

---

## 范例四：业务决策流程图（数据质量验收流程）

```json
{
  "nodes": [
    {
      "id": "d400000000000001",
      "type": "text",
      "x": 260,
      "y": 0,
      "width": 240,
      "height": 70,
      "color": "4",
      "text": "**开始：接收原始数据**"
    },
    {
      "id": "d400000000000002",
      "type": "text",
      "x": 260,
      "y": 120,
      "width": 240,
      "height": 80,
      "text": "步骤 1：\n字段类型与缺失率扫描"
    },
    {
      "id": "d400000000000003",
      "type": "text",
      "x": 260,
      "y": 250,
      "width": 240,
      "height": 90,
      "color": "3",
      "text": "**质检判断**\n\n主键唯一且缺失率 < 5%？"
    },
    {
      "id": "d400000000000004",
      "type": "text",
      "x": 600,
      "y": 250,
      "width": 240,
      "height": 80,
      "text": "进入统计建模与可视化"
    },
    {
      "id": "d400000000000005",
      "type": "text",
      "x": -80,
      "y": 250,
      "width": 240,
      "height": 80,
      "color": "1",
      "text": "退回数据方补采/修复"
    },
    {
      "id": "d400000000000006",
      "type": "text",
      "x": 600,
      "y": 390,
      "width": 240,
      "height": 70,
      "color": "4",
      "text": "**结束：输出分析报告**"
    }
  ],
  "edges": [
    {
      "id": "e400000000000001",
      "fromNode": "d400000000000001",
      "fromSide": "bottom",
      "toNode": "d400000000000002",
      "toSide": "top"
    },
    {
      "id": "e400000000000002",
      "fromNode": "d400000000000002",
      "fromSide": "bottom",
      "toNode": "d400000000000003",
      "toSide": "top"
    },
    {
      "id": "e400000000000003",
      "fromNode": "d400000000000003",
      "fromSide": "right",
      "toNode": "d400000000000004",
      "toSide": "left",
      "color": "4",
      "label": "通过"
    },
    {
      "id": "e400000000000004",
      "fromNode": "d400000000000003",
      "fromSide": "left",
      "toNode": "d400000000000005",
      "toSide": "right",
      "color": "1",
      "label": "不通过"
    },
    {
      "id": "e400000000000005",
      "fromNode": "d400000000000005",
      "fromSide": "top",
      "fromEnd": "none",
      "toNode": "d400000000000002",
      "toSide": "left",
      "toEnd": "arrow",
      "label": "重新质检"
    },
    {
      "id": "e400000000000006",
      "fromNode": "d400000000000004",
      "fromSide": "bottom",
      "toNode": "d400000000000006",
      "toSide": "top"
    }
  ]
}
```
