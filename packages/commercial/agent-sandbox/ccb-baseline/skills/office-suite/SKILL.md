---
name: office-suite
description: 中文办公文件交付:周报/月报/工作总结、汇报PPT、会议纪要与跟踪表、公文/通知/请示、简历、邮件附件与日程。需可下载文件、套版或多格式交付时选用,协调各格式质检与打包。只写或润色可粘贴的正文时直接回复文本。
tags: [office, report, ppt, meeting, gongwen, resume, email, reference-for:document-writing]
priority: 9
---

# 中文办公：套版与多文件交付

**先看用户要什么成品。** 只要邮件、群公告、纪要要点或简历改稿就直接给可粘贴的正文，不附文件、不发送。需要文件时只做指定格式；周期、人名、单位、日期和决定沿用已确认信息，缺失标「待明确」，只有影响交付的矛盾才追问。

## 多份成果共用一套事实

- **周报、月报、汇报**：先核对统计周期、口径和单位。同一张底表供 Word、PDF、PPT 与图表取数；改动后复查正文、图表、合计与摘要一致。长文档用 `oc-web parse <文件>` 或 `pdfplumber` 提取，结论注明页码或章节，推断与原文分开。
- **纪要与跟踪表**：按决策、任务、责任人、截止时间和遗留问题逐项对应。未定事项不写成已决；无可用转写时索取文字，不编造发言。核对 Excel 每行都能回到原纪要。
- **公文与套版**：分清请示、报告、通知等文种，核主送机关、主题、事项、落款与日期。使用提供的 `reference.docx` 时保留版头和样式，不擅自替单位表态。
- **日程**：仅需导入时用 `icalendar` 的 `Calendar` 和 `Event` 写 `.ics`，设置 `summary`、带时区的 `dtstart` 与 `dtend`，再读回核对日期、时区、起止时间。生成文件不等于发出邀请、代登录或创建提醒。

## 按格式验收

| 成品 | 工具与专项检查 |
|---|---|
| Word | `oc-docx`；按 `document-writing` 检查版式与隐私 |
| Excel | `oc-xlsx`；按 `office-spreadsheet` 核对公式重算和验证规则 |
| PDF | `oc-pdf` 或 reportlab；按 `office-pdf` 检查字体、跨页与裁切 |
| PPT | `oc-slides --deck deck.json -o out.pptx`；按 `research-slides` 渲染检查每页，文字、图表应可编辑，不用整页图片冒充 |

PDF、PPTX、XLSX 先执行对应的 `oc-artifact-qa inspect` 并复查渲染结果。各办公成品逐件执行 L0 `oc-artifact-qa deliver --input <文件>`，`VERDICT` 不是 PASS 就不交付该路径。两份及以上用 `oc-artifact-qa pack --out /home/agent/.openclaude/generated/<stem>.zip -- f1 f2`，核清包内文件。最终仅给 `/home/agent/.openclaude/generated/` 下成品或压缩包的绝对路径，单独成行，不放代码块，不虚构链接。

不代登录或抓取付费墙内容，不安装或使用 AGPL/GPL 传染性许可库。
