---
name: research-writing-style
description: 个性化科研写作风格库:用户明确要求长期维护或沿用已授权的写作风格时使用,按约定范围管理术语、句式、结构和禁用词。一次仿写、润色或统一术语只改本稿,不保存原稿或偏好。
tags: [research, writing, personalization, style, reference-for:research-report]
---

# research-writing-style 个性化写作风格库

在 scientific-writing(规范 + 去 AI 味)之上对齐用户或课题组的写法。只说“按这段风格写”或“本篇统一译法”时,用当前材料直接改稿,不读写长期风格库。

## 风格库位置(per-user 持久,跨会话保留)

仅在用户明确要求长期保留并指定适用范围后写入;范围不清先确认范围,已明确则不重复询问。只在约定范围内读写,不默认跨项目复用。保存偏好不等于保存原稿。

```
/home/agent/.openclaude/research/style/
  ├─ samples/        # 用户提供的真人写作样本(.md/.txt,2~5 篇即可)
  └─ profile.md      # 提炼的风格画像(术语表 + 句式偏好 + 结构偏好 + 禁忌)
```

## 流程

1. **采样**:可从用户提供的 2~5 段真实代表性文字中提炼偏好。只有用户明确同意长期保留样本时,才将获准的片段存入 `samples/`。没有样本时可直接使用用户明确指定的术语或禁用词,其余按 scientific-writing 通用规范。
2. **提炼 profile**(获准建立或更新时):将适用范围及约定的偏好写入 `profile.md`,不复制原稿:
   - 术语表(用户惯用译名/缩写,如把 "embedding" 统一写"嵌入"还是"向量表示")
   - 句式偏好(长短句、主动/被动、是否用第一人称"我们")
   - 结构偏好(段落组织、是否爱用小标题/编号)
   - 禁忌(用户明确不喜欢的措辞)
3. **few-shot 写作 + 确定性风格门禁闭环**:在授权范围内使用 `profile.md`,有获准样本时再选最贴近的 1~2 段作示例,产出对齐风格的文本;交付 Markdown 或 Word 文件时把 `profile.md` 接入 `oc-stylecheck` 确定性风格门禁,让个人禁忌词与内置去 AI 味规则自动生效:
   ```bash
   oc-stylecheck <draft.md|report.docx> --style-file /home/agent/.openclaude/research/style/profile.md
   ```
   `profile.md` 中在「禁忌」段落或以 `禁用词:` / `避免:` 写明的个人禁忌词会被 `oc-stylecheck --style-file` 自动加载并精确标出行号。
4. **更新**:“这里不像我”等本稿反馈只改本稿。用户明确要求今后沿用的调整才在约定范围内更新 `profile.md`,供下次写作与 `oc-stylecheck --style-file` 使用。

## 规则

- 风格只影响**措辞/结构**,**不影响事实与引用接地**(claim 仍须 quote 支撑 + oc-cite 校验)。
- 没有真实样本就别假装有个人风格;诚实回退通用规范。
- 样本是用户隐私文本,不外泄、不上传外部服务。
- 个人风格 vs 去 AI 味冲突时,以"自然、不浮夸"为先(去 AI 味是底线)。
