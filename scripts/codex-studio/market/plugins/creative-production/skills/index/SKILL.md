---
name: index
description: "商品图、海报、广告创意与多版视觉方案。用 Creative Production 本地画板组织素材，不自动发布。"
---

# 创意画板

这是 Creative Production 的本地适配，不是 ChatGPT Desktop；支持官方画板状态和从简预览，不能声称挂载了原生窗口。先用 `python3 -I ~/.openclaude/codex-studio/studio.py guide creative-production produce` 读取固定版本工作流（没有简报则把 produce 换成 intake）。校验失败就说明原因。
1. 用 `python3 -I ~/.openclaude/codex-studio/bridge.py board`，通过 stdin 传 JSON。新需求只 open 一次：{"action":"open","title":"项目名","summary":"创意简报"}。仅复用当前项目本轮或本对话已有回执中的 boardId，不枚举其他画板。继续修改用 {"action":"read","boardId":"…"}。
2. 没有明确创意方向就用从简交互选项展示起点，不先生成。确认需要生图才 begin_generation（boardId、items 数组，每项有 id、title）；用平台图片工具生成，不另接生成服务。每张真实生成的非敏感成品可 complete_generation（boardId、itemId、imagePath，仅限本人 generated 下允许的文件）。严禁发送凭据、外部链接或未授权文件。
3. 所有动作核对 ok 和实际回执。用从简展示各方案标题、差异和成品路径，保留画板编号用于续改。不要把工具 JSON 当可视画板，不许宣称未保存的项目已入板。未授权不对外发布。
