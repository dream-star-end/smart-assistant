---
name: web-design-guidelines
description: "对照 Web Interface Guidelines 规范全面审计前端 UI 代码，覆盖无障碍访问、键盘焦点、表单体验、动效、排版、响应式与深色模式，并按 file:line 格式精准输出整改清单。"
version: 1.0.0
---

# Web 界面设计与体验审计规范（Web Design Guidelines）

> **中文定位与适用场景**：本技能内置完整的 Web Interface Guidelines 审计规则集（覆盖 Accessibility 无障碍、Focus 焦点、Forms 表单、Animation 动效、Typography 排版、Images 图片、Performance 性能、Touch 触控、Dark Mode 深色模式、i18n 与 Hydration 安全等 16 大维度），适用于前端页面上线前体验自检、UI/UX 代码评审与无障碍合规排查。
>
> **OpenClaude 本地离线审计**：所有规则已完整打包在本地 [references/guidelines.md](references/guidelines.md) 中，**禁止**在审计运行时通过 `curl` 或网络请求动态拉取外部规则文件；直接读取本地规则文件并逐项检查用户指定的前端文件或目录即可。

## How It Works

1. Read the bundled rules at [references/guidelines.md](references/guidelines.md) before starting the review.
2. Read the target UI files or glob pattern specified by the user (if none were specified, ask the user which files or directories to audit).
3. Audit each file systematically against every category in [references/guidelines.md](references/guidelines.md), paying special attention to the Anti-patterns section.
4. Output concise, high-signal findings grouped by file in `file:line` format so every issue can be located and fixed immediately.

## Audit Workflow

1. **Scope confirmation**: Identify target `.tsx`, `.jsx`, `.vue`, `.svelte`, `.html`, or `.css` files. Use file search / grep tools to avoid missing layout shells (`layout.tsx`, global CSS, modal/form primitives).
2. **Rule-by-rule inspection**: Load [references/guidelines.md](references/guidelines.md) and check:
   - Semantic HTML & Accessibility (`aria-label`, `<button>` vs clickable `<div>`, heading hierarchy, `alt`, `aria-live`)
   - Focus & Keyboard ergonomics (`:focus-visible`, no bare `outline-none`, keyboard alternatives)
   - Forms & Inputs (`autocomplete`, `type`/`inputmode`, paste never blocked, inline errors, unsaved-changes guard)
   - Motion & Typography (`prefers-reduced-motion`, compositor-only transforms, no `transition: all`, `tabular-nums`, ellipsis `…`)
   - Layout, Images & Performance (explicit image dimensions, `min-w-0` truncation, virtualization for long lists, `overscroll-behavior: contain`, `env(safe-area-inset-*)`)
   - Dark mode, i18n & Hydration safety (`color-scheme`, `Intl.*`, controlled vs uncontrolled inputs)
3. **Report output**: Follow the exact terse `file:line` report structure defined at the bottom of [references/guidelines.md](references/guidelines.md). Include `✓ pass` for audited files with zero findings, and briefly summarize top priority fixes if the user asks for remediation guidance.

## Usage Notes

- **Do not fetch guidelines over the network**: always use the bundled [references/guidelines.md](references/guidelines.md).
- **Evidence-based reporting**: only flag issues actually verified in the read source lines; never guess line numbers.
- **Chinese & bilingual UI adaptation**: when auditing Chinese UI copy, keep the spirit of clarity, specific button labels, proper punctuation, and `tabular-nums` for aligned numeric columns without forcing English Title Case onto Chinese headings.

---

## 上游开源来源与致谢

- 上游仓库：[vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills)（`skills/web-design-guidelines`）与 [vercel-labs/web-interface-guidelines](https://github.com/vercel-labs/web-interface-guidelines)（`command.md`）
- 开源协议：MIT License（完整协议文本见同目录 `LICENSE`）
- OpenClaude 平台适配：补充中文定位与审计流程说明，移除运行时外网拉取依赖，将最新完整规则集本地化打包至 `references/guidelines.md`。
