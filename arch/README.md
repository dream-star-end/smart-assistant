# arch/：架构护栏与历史棘轮基线

> **状态声明（2026-12-01 OCV5-955 个人版脱重甲）**：
> 在个人版 `feat/v5-selfhost` 上，本目录下的架构护栏（`scripts/check-architecture.ts`）、门禁耦合（`scripts/check-gate-couplings.ts`）、A0/A1 单调裁判（`arch/a0-protected-paths.json` / `scripts/check-a0-monotonic.ts`）、单调基线与 4 项质量棘轮（`file-size` / `ai-smells` / `complexity` / `clones`）均已降级为 **legacy advisory（非阻断）**，不再阻断开发、PR CI（已设 `continue-on-error: true`）或发车列车。
> 个人版默认阻断门以 `scripts/run-governance-fast.ts`（10 项纯机械 `core` 门：`security-sast`、`pg-migration-safety`、`agent-containers-sql`、`scheduler-wiring`、`no-weak-downgrade`、`context-static`、`incremental-hygiene`、`config-registry`、`hard-limits`、`ocp-protocol`）与 `.github/workflows/v5-ci.yml` 阻断面为准，详见 `docs/V5_SELFHOST_PLAYBOOK.md`；需要按需全量体检可使用 `npm run check:governance:fast -- --legacy-all` 或在列车侧设 `V5_SELFHOST_FULL_GOVERNANCE_GATES=1`。商业版 `feat/v5-aurora-rewrite` 独立维护其治理策略。

| 文件 | 是什么 | 维护约定 |
|---|---|---|
| `modules.json` | 唯一的模块权威：每个生产源文件按 glob 映射到一个模块（最具体的匹配胜出；同等具体的两个模块会让检查失败），每个模块登记层（L0 契约 … L6 组装根；前端 F0–F5）、进程作用域 `scope`、同层允许依赖 `allow`（必须无环）、单一权威 `authorities` | 建议将模块分层/作用域/`allow`/`authorities` 变更与业务改动清晰分离，便于异步架构体检追踪 |
| `violations-baseline.json` | 现存违规清单：`规则\|文件\|目标 → 次数` | 建议只减不增；违规消失后同步删除对应条目，`--write-baseline` 用于刷新快照 |
| `a0-protected-paths.json` | 历史 A0/A1 路径与单调基线策略清单 | 个人版已降级为 legacy advisory，保留 schema 完整以兼容按需体检、单测与商业版对齐 |

检查器：`npx tsx scripts/check-architecture.ts [--base <ref>] [--enforce] [--json <out>]`，测试在 `scripts/__tests__/checkArchitecture.test.ts`。

规则（首期 1–4 + 文件环/子域扩展）：

| 规则 id | 含义 | 怎么修 |
|---|---|---|
| `R1-unmapped` | 生产文件不属于任何模块 | 在 `modules.json` 给它找到模块 |
| `R2-upward` | 值导入指向更高的层 | 把被依赖的东西下沉，或调用方上移；类型可以 `import type` |
| `R2-same-layer` | 同层模块之间的依赖不在 `allow` 里 | 走对方公开 API 并在 `allow` 登记，或经上层编排 |
| `R2-scope` | 被多个进程用的模块依赖了作用域更窄的模块 | 把共享部分移到作用域足够的模块 |
| `R2-front-back` | 前端与服务端模块互相导入（契约 L0 除外） | 经 `@openclaude/protocol` |
| `R2-export-star` | 模块的 `index.ts` 用了 `export *` | 显式列出公开 API |
| `R2-cross-package-internal` | 用相对路径读别的包的内部文件 | 从对方包的入口导出 |
| `R2-unresolved-internal` | 内部导入（相对路径或 `@openclaude/*`）解析不到文件 | 修正导入路径或包的 `exports`；检查器跟不上的导入不算“没有违规” |
| `R2-dynamic-import` | 非字面量的 `import()`/`require()` | 改成字面量，或登记例外 |
| `R2-contract-node` | L0 契约导入 `node:*` | 移到 node 入口 |
| `R3-env` / `R3-net` / `R3-crypto` / `R3-billing-sql` / `R3-handler-auth` / `R3-special-case` | `process.env`、出站网络、密码学原语、计费表写入、处理器内鉴权、引擎/提供方字面量特判出现在没有登记该权威的模块里 | 经对应的唯一实现（配置注册表、出站客户端、`platform/auth-crypto`、`billing` store、路由策略、描述符/适配器） |

当前运行态（OCV5-955 后）：个人版 CI job `architecture` 以 `continue-on-error: true` 作为非阻断 advisory 运行，仅输出报告（上传 `architecture-report` 产物）供异步清债参考；检查器单测 `scripts/__tests__/checkArchitecture.test.ts` 与 `scripts/__tests__/checkArchitectureUpgrades.test.ts` 保持运行以防工具自身退化。

## gate-couplings.json：门禁 ↔ 源码路径耦合

`scripts/check-gate-couplings.ts` 生成。门禁文件 = 受跟踪的 `scripts/**`、`.github/workflows/*`、`.github/*.json`、`deploy/**` 清单、各 `tsconfig*.json`、根 `package.json`、`docs/V5_CI.md`；耦合 = 门禁文本点名的受跟踪路径（`packages/…` 这类仓库相对路径，以及按门禁所在目录解析的 `./`、`../` 字符串，例如 tsconfig `paths`）。通配符和模板插值处截断，所以 `packages/<pkg>/src/${y}` 耦合到目录 `packages/<pkg>/src`。

- `--base <ref>`：从 merge base 的树计算耦合。一个被点名的文件（或整个目录）在 HEAD 消失了、而该门禁在 HEAD 仍点名它 → `UNCOVERED`。
- `--write`：重新生成快照；`--check`：检查快照是否过期。
- 当前运行态（OCV5-955 后）：个人版 CI job `gate-couplings` 的耦合校验与快照新鲜度均设 `continue-on-error: true`（非阻断 advisory），仅检查器单测 `scripts/__tests__/checkGateCouplings.test.ts` 保持常规执行。
