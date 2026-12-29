---
name: scientific-writing
description: 中文科研写作:研究报告、文献综述、论文方法/结果/讨论的结构、证据分级、实验数字同源更新与工程措辞。仅润色摘要或段落时保留原意和证据强度,不启动文档生成或公式预检。
tags: [research, writing, academic, anti-ai-tone, reference-for:research-report]
---

# 科研写作：证据与数字一致性

**仅润色时**直接返回改稿，保留原始数据、引文、限定语和证据强度；不把假设写成结论，不额外生成文件或做公式预检。删去「逻辑闭合」「价值兑现」等不能说明机制的套话，统一术语和单位。

## 新增事实与核查引文

每条新增文献论断都要能回查 `oc-litrag` 中的原文片段（verbatim quote），并用 `oc-cite` 核验。分清共识、争议与推测，不凭记忆填写 DOI。

- **A 级**：取得原文或 PDF 并逐字核对后，方可精确引用方法、实验参数、实现细节与定量结果。
- **B 级**：仅有摘要或题录时，只写材料明确支持的概括。不能推断实验配置或实测数据；查不到就写「据现有资料未能确认」。
- 使用 `oc-report` 时用 `[[claim:<id>]]` 绑定已核实证据，交给引擎编号。生医、临床、政策内容只提供研究辅助，不作诊断、治疗或合规结论；高风险引文须经 `oc-cite` 撤稿过滤。

## 有数值更新或交付文件时

1. 实验和仿真数值由脚本统一写入 `metrics.json`，摘要、正文、图表同源取数，不手抄。Word 用 `{{metric:key.path|.2f}}` 绑定，`oc-docx convert --metrics metrics.json` 展开。变更后逐处核对单位、精度与结论。
2. 检查正文、表格、脚注，不留 `[需核查]`、`[待补]`、`TODO`、未展开的 `{{...}}` 或 `[[claim:...]]`。证据不足要写明限制，不得仅删除警示。
3. Word 文件用 `oc-docx check <file.docx>`，仅文档应有公式时加 `--expect-formulas`。Markdown 或 Word 交付用 `oc-stylecheck <draft.md|report.docx>`；仅在授权且适用于本稿时加 `--style-file /home/agent/.openclaude/research/style/profile.md`。
