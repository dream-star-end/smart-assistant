---
name: internal-comms
description: "中文职场内部沟通与团队汇报写作指南：覆盖 3P 周报（进展/计划/问题）、项目进度同步、故障通告与无责复盘报告、全员通讯/内部公告与常见问答（FAQ），结构紧凑、数据导向，适配飞书、钉钉、企业微信与邮件场景。"
version: 1.0.0
---

# 团队内部沟通与职场汇报（Internal Communications）

## 平台定位与适用场景

本技能帮助团队负责人、项目经理、产研与职能成员高效撰写**清晰、克制、结论先行、30–60 秒抓住重点**的职场内部沟通文档，直接适配飞书、钉钉、企业微信群聊、内部文档与邮件发送，涵盖五大高频场景：
1. **3P 周报 / 双周报**（Progress 进展 · Plans 计划 · Problems 风险与卡点）；
2. **项目进度同步与管理层汇报**（Project Status / Leadership Update，带红黄绿状态灯与待拍板事项）；
3. **线上故障通告与无责复盘报告**（Incident Update & Blameless Postmortem）；
4. **全员通讯 / 公司月报与重大公告**（Company Newsletter / All-Hands Recap）；
5. **内部常见问答汇总**（Internal FAQ，快速对齐跨团队口径、消除信息差）。

---

## 执行工作流（How to Use）

接到内部沟通写作需求后，按以下四步推进：

1. **识别沟通类型与受众**
   - 明确读给谁看：直属主管、跨部门协作方、高管层还是全员？
   - **受众层级越高，颗粒度越粗、结论越前置**：小组周报可以写“完成支付回调幂等改造”，面向公司管理层则应提炼为“支付链路核心稳定性加固完成，P0 丢单风险归零”。
2. **加载对应的规范模板**
   根据沟通类型阅读同目录 `references/` 下的对应指南：
   - **3P 周报 / 团队精简速报** → [references/3p-updates.md](references/3p-updates.md)
   - **项目进度同步 / 故障通告与复盘报告** → [references/project-and-incident.md](references/project-and-incident.md)
   - **全员通讯 / 部门月报** → [references/company-newsletter.md](references/company-newsletter.md)
   - **内部 FAQ 常见问答** → [references/faq-answers.md](references/faq-answers.md)
3. **收拢事实、补齐关键缺口**
   - 优先从用户提供的聊天记录、会议纪要、任务看板、Git/工单记录或本地文档中提炼客观事实与量化指标；
   - 若缺少关键要素（如团队名、统计周期、负责人、截止日期、核心指标数据），用简短清单一次问清，或用 `[待补: ...]` 标明，**严禁编造上线数据或隐瞒阻塞风险**。
4. **按受众介质排版交付**
   - 适配飞书/钉钉/企微阅读习惯：短段落、加粗关键词、清晰状态灯（🟢 正常 / 🟡 有风险 / 🔴 阻塞）、责任人 `@姓名` 占位与明确截止时间（DDL）。

---

## 中文职场高质量内部沟通五条铁律

1. **结论先行（BLUF）**：第一行交代“当前总体状态 / 核心结果 / 需要谁做什么决策”，不要让读者翻三屏才发现项目延期了。
2. **用结果与数据说话，不报流水账**：
   - 弱：“本周一直在开发导出功能，开了 3 个对齐会，修了一些 Bug。”
   - 优：“账单异步导出功能已全量上线，导出耗时从 42s 降至 3.1s；剩余 2 个边缘样式问题排入下周二修复。”
3. **问题与风险必须配方案和诉求**：暴露 Problem 时同步写清“影响面 + 当前缓解动作 + 需要谁在何时协助拍板”，避免只甩锅不给选项。
4. **故障复盘坚持对事不对人（Blameless）**：聚焦系统机制、流程缺口与自动化防线，明确可验收的整改项（Action Items + Owner + DDL），不归咎个人粗心。
5. **去套话、去修饰**：删掉“在领导关怀下”“积极赋能”“高度重视”等空洞官话，保持平实、坦诚、专业的协同口吻。

---

## 五大场景速览与结构索引

### 1. 3P 周报（30–60 秒速读版）
- **核心骨架**：`[图标] [团队名]（统计周期）` → `进展（Progress）` / `计划（Plans）` / `问题与卡点（Problems）`；
- 每段 1–3 句或 3–5 条精炼要点，直奔交付结果、量化变化与阻塞项。完整规范见 [references/3p-updates.md](references/3p-updates.md)。

### 2. 项目进度同步（Project Sync）
- **核心骨架**：总体健康度（🟢/🟡/🔴）+ 本期关键里程碑达成 + 风险与卡点（含缓解方案）+ 需决策/跨部门支持事项（含责任人与 DDL）+ 下周期核心目标。详见 [references/project-and-incident.md](references/project-and-incident.md)。

### 3. 故障即时通告 & 事后复盘（Incident & Postmortem）
- **即时通告（面向业务/客服/管理层）**：当前状态（排查中/已止血/已恢复）、影响范围、临时规避方式、下次同步时间点；
- **事后复盘**：故障摘要（等级/持续时长/影响面）→ 精确时间线 → 根因分析（5-Whys）→ 做得好的地方与暴露的缺口 → 整改 Action Items（明确 Owner 与截止日期）。详见 [references/project-and-incident.md](references/project-and-incident.md)。

### 4. 全员通讯 / 部门月报（Company Newsletter）
- 以“我们”视角组织 15–25 条高价值要点，按板块（重大公告 / 核心目标进展 / 产品与客户里程碑 / 团队与文化动态）归类，附原文文档链接，避免沉入单个小组的琐碎细节。详见 [references/company-newsletter.md](references/company-newsletter.md)。

### 5. 内部 FAQ 汇总（FAQ Answers）
- 提炼跨部门高频困惑，每条采用“**问题**（1 句话）+ **回复**（1–2 句话 + 权威文档链接）”结构；尚未有官方定论的事项显式标注“待管理层确认”。详见 [references/faq-answers.md](references/faq-answers.md)。

---

## 交付前自检

- [ ] 首屏 10 秒内能否看清核心结论或健康状态？
- [ ] 所有进度是否以“可验证产出/指标变化”而非“过程流水账”表达？
- [ ] 每个风险/阻塞/待决策项是否都绑定了明确责任人与截止时间？
- [ ] 篇幅是否匹配受众层级（3P 控制在 1 分钟内读完）且无空泛官话？

---

## 上游开源致谢

本技能结构与 3P / 全员通讯 / FAQ 规范改编自开源项目 [anthropics/skills](https://github.com/anthropics/skills)（`skills/internal-comms`，基于 **Apache-2.0** 协议授权），并针对 OpenClaude 平台与中文职场汇报、项目同步及故障复盘习惯进行了本土化扩展。完整协议见同目录 `LICENSE`。
