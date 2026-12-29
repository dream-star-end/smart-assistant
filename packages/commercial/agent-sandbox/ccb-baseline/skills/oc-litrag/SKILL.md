---
name: oc-litrag
description: 用 `oc-litrag` 命令行在已 ingest 的权威文档上做 quote-first 检索,取出 verbatim quote(写论证/综述时唯一可引用的原文素材)。基于上传文献回答问题、抽取支撑证据、写有引用的分析时使用。
tags: [research, rag, quote, grounding, reference-for:research-report]
---

# oc-litrag quote-first 检索(CLI)

在 oc-ingest 解析过的**平台权威文档**上检索,返回 **quote handles** —— 平台逐字截取的权威段落子串。这是引用接地的核心:**写作时唯一可引用的素材就是这些 quote**,LLM 不能凭记忆改写原文。

## 用法

```bash
oc-litrag query "<问题/关键词>" [--docs <docId,docId>] [--project <课题id>] [--top-k 8]
```

- **默认**(课题工作区开启时):**不必**手填 `--docs`。省略则检索当前课题 membership(最多 50 篇,超出返回 `truncated:true`)。换会话直接 query,先 `oc-ingest list` 可确认范围。
- `--docs`:来自 `oc-ingest parse` 的 docId(可多个,逗号分隔);显式传入时不再走课题范围。
- `--project`:课题 `chat_projects.id`;省略则 `OC_RESEARCH_PROJECT` 或默认课题。
- 输出 `{ quotes: [{ id, docId, spanId, charStart, charEnd, text, score }], missing: [...], truncated?, docCount? }`。
- `quotes[].text` 是权威段落原文;`quotes[].id` 是写 claim 时引用的句柄。

## 工作流(引用接地)

1. 先 `oc-ingest parse`(或 `oc-ingest list` 确认课题已有文献)。
2. `oc-litrag query "问题"` 取 quote handles(默认真课题;也可 `--docs` 收窄)。
3. 写正文 claim 时,**每个论断都引用一个或多个 quote 的 id**,不要写没有 quote 支撑的"事实性"论断。
4. 组装 evidence manifest(claims + 引用的 quotes + sources),用 `oc-cite check` 校验 → 平台铸造 verified;未接地的 claim 会被标 unsupported(红标),需删除或补证据。

## 默认行为

- 召回基于关键词/语义混合;问题用 3~8 个核心词效果好。
- `missing` 里的 docId 表示未找到(可能没 ingest 或不属于当前用户)→ 先 oc-ingest。
- quote 文本可能是整段;引用时如实呈现,不要截断或改写 quote 内容。

## 工具调用纪律(重要)

- **只用本 skill 对应的 `oc-*` 命令传参调用**;CLI 已把鉴权、端点、proxy 全部封装好,你只需给参数,不必关心底层怎么请求。
- **绝不**自己拼 `curl` / `wget` / 直连 HTTP 调用,**绝不**猜测或硬编码任何 URL / 端口 / 接口路径 / token —— 那样既会失败也不安全。
- 命令失败(401/429/503/超时)按下方「安全」段处理:重试本命令、或如实告诉用户,**绝不**改用 curl/HTTP 兜底。

## 安全

- 不打印/回显容器身份 token。
- 召回质量(in-proc 检索)只影响"找到多少证据",**不影响**引用是否被判为可信(那由 oc-cite check 决定);找不到证据就如实说"未检索到支撑",不要编。
