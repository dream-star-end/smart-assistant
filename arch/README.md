# arch/：架构护栏与历史棘轮基线

**单主干、分开验证。** 研发基准为 `feat/v5-aurora-rewrite`。日常门以 `scripts/run-governance-fast.ts` 的 `RAW_CORE_GATES` 与 `.github/workflows/v5-ci.yml` 为准，增量结构检查是其中的 `incremental-hygiene`。每日慢检 `.github/workflows/v5-governance-slow.yml` 跑的是 `--legacy-all` 列表和死代码扫描，不能由此推断已运行本页两项全仓检查。个人版宿主仅在启用全量历史门时运行完整架构裁判（见 `scripts/v5-selfhost-master-release-lib.sh` 中的 `full_gates` 和 `master_job_architecture`）。不要将个人版发布、客户端打包和商业验证混为一谈。

## 先看分母，再看违规数

从仓库根运行 `node --import tsx scripts/check-architecture-scope.ts`；加 `--json <文件>` 保存逐文件清单，或 `--json -` 仅输出 JSON。可用 `--root <候选树>` 核验指定输入，解析目标代码但不会执行它。输出为范围诊断，不写入或替代原有基线及发布回执。

- `baselineEligible` 严格复用全量检查器的 TS 文件发现，**不是**已经完成扫描；`incrementalEligible` 复用增量检查器的 JS/TS 规则，与前者可重叠，不能相加。增量只检查实际改动。
- `parsedAdditional` 对基线外且在增量范围内的代码做语法树解析，记录静态内部引用、行号、可解析目标及动态引用次数。内部目标为空表示未解析，不是没有依赖。此处不声称已执行全量架构规则。
- `specialistPending` 表示原生端、Go 节点代理和 Python 命令/驱动仍需专用构建、协议或设备验证。模块归属和 CI 触发都不是端侧行为证明。原生构建环境不足时保留未验，不把服务端测试当作替代。
- 逐模块、逐代码面核对 `candidates`、`excludedVendor`、`unknown` 与 `unmapped`。未匹配、缺工具、解析失败各自保留。同分歧义不归入任意一个模块。`zeroBaselineInput` 标出 TS 基线零输入模块，`zeroInput` 明列所有口径都没有候选文件的模块。分母限包和 App 的源目录与上述专用子树，不等于仓库所有文件。业务结果始终另验。
- 定向验证：`node --import tsx --test scripts/__tests__/checkArchitectureScope.test.ts`。其中包括真实 Git 差异下的 JS/CJS 环、动态依赖、原生与脚本归属、解析失败及空模块反例。

## 原有 TS 全量基线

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

检查器的规则、文件环与子域反例见 `scripts/__tests__/checkArchitecture.test.ts`、`scripts/__tests__/checkArchitectureUpgrades.test.ts`。以检查器实际执行记录和目标树的结果为准，不依赖固定 CI 作业名。

## gate-couplings.json：门禁 ↔ 源码路径耦合

`scripts/check-gate-couplings.ts` 生成。门禁文件 = 受跟踪的 `scripts/**`、`.github/workflows/*`、`.github/*.json`、`deploy/**` 清单、各 `tsconfig*.json`、根 `package.json`、`docs/V5_CI.md`；耦合 = 门禁文本点名的受跟踪路径（`packages/…` 这类仓库相对路径，以及按门禁所在目录解析的 `./`、`../` 字符串，例如 tsconfig `paths`）。通配符和模板插值处截断，所以 `packages/<pkg>/src/${y}` 耦合到目录 `packages/<pkg>/src`。

- `--base <ref>`：从 merge base 的树计算耦合。一个被点名的文件（或整个目录）在 HEAD 消失了、而该门禁在 HEAD 仍点名它 → `UNCOVERED`。
- `--write`：重新生成快照；`--check`：检查快照是否过期。
- 通过 `npx tsx scripts/check-gate-couplings.ts --check` 独立核对快照，相关单测在 `scripts/__tests__/checkGateCouplings.test.ts`。它检查文本路径失效，不代表已找到跨进程消息、业务状态或用户可见结果的所有消费者。

## 架构增长键与执行入口

每日慢检另有独立的只读索引任务；本地用 `npm run impact:inventory --silent > "$OUT/architecture-inventory.json"`（OUT 在树外）。复用真实检查器和两张既有基线，逐键输出规则、模块责任、命中的业务契约、建议修法与过期项；`unreviewed` 是待复核，不能据此把候选认作实际故障、已结案或误报。模块不是个人签审人。文件环单列计数，未分派项不得跳过。以干净树、脚本摘要和工作流触发/调用位置核对规则版本；不刷新基线、不替代原治理回执。

## 复杂度与重复代码：区分实扫和登记

用 `node --import tsx scripts/check-complexity-ratchet.ts --json` 和
`node --import tsx scripts/check-clones-ratchet.ts --json` 在同一干净提交上复测。
先确认 `mode=full` 和 `scannedFiles`。实扫超限函数是 `activeFunctions`，
跨文件重复簇及其重叠窗口是 `activeClusters` 和 `activeInstances`。
`baselined*` 是全库历史预算，不是当前数量；`violations` 是规则差异，可能包含单项增长。
增量结果只代表选中的函数或涉及选中文件的簇，不能和全量直接比较。
归一化后字符串表、固定版本快照也可能命中，勿按窗口数推算能删的代码行。
