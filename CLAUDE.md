# OpenClaude 仓库单主干路由与双环境隔离规则

> **定位声明**：本文件是代码仓库的**薄路由层与单主干双环境物理隔离铁律**，不在本文件双写具体门禁清单或运行时助手规则（自 2026-12-09 起全系统统一为单主干 `feat/v5-aurora-rewrite`，原 `feat/v5-selfhost`、双分支同步脚本及 8 个 `v5-selfhost-*.yml` workflow 已归档/删除）：
> - **`dogfood` 轨道（个人版 `v3-dev-sg`，单主干 `feat/v5-aurora-rewrite`）权威工程与快发手册**：`docs/V5_SELFHOST_PLAYBOOK.md`
> - **`prod` 轨道（商业版 `kl-mirror`，单主干 `feat/v5-aurora-rewrite`）权威工程与发布手册**：`docs/V5_DEV_PLAYBOOK.md`（演进方向见 `docs/V5_ROADMAP_2026H2.md`）
> - **30 秒极速改码路由卡**：`AGENTS.md`（UI/UX 宪章见 `docs/UI_DESIGN_SYSTEM.md`，包级技术不变量见 `packages/{web-react,commercial,gateway}/AGENTS.md`）
> - **全仓文档总导航与架构总览**：`docs/README.md`、`docs/ARCHITECTURE.md`（历史文档归档见 `docs/archive/README.md`）
> - **容器运行时助手人格与行为红线**：持久卷 `/home/agent/.openclaude/agents/main/CLAUDE.md` 与执行端 `action-policy.yaml`

---

## 1. 单主干与环境/客户端发布轨隔离铁律（BLOCKING）

全系统仅 **1 条代码主干 `feat/v5-aurora-rewrite`**，运行与发布按环境通过 `flavor` / `deployEnv` 硬锁与 `ConfigRegistry` 实现物理与配置双轨隔离：

| 发布轨道 / 端侧 | Canonical 主干 / 发布轨 | 部署/开发根路径与隔离边界 | 权威手册 |
|---|---|---|---|
| **`dogfood` 轨道（个人版 `v3-dev-sg`）** | `feat/v5-aurora-rewrite`（`--env=dogfood`） | 宿主机部署目录沿用 `/opt/openclaude/openclaude-v5-selfhost`（已切在 `feat/v5-aurora-rewrite`）；uid=3 容器开发 Worktree **必须**基于 `origin/feat/v5-aurora-rewrite` 建在共享持久卷 `/home/agent/.openclaude/workspace/wt-<ticket>`，播种暖 `dist-types`/`.tsc-cache`；禁建在宿主私有 `/opt/openclaude/wt-*` 或临时目录 | `docs/V5_SELFHOST_PLAYBOOK.md` |
| **`prod` 轨道（商业版 `kl-mirror`）** | `feat/v5-aurora-rewrite`（`--env=prod` / 缺省） | 独立商业生产部署树 `/opt/openclaude/openclaude-v5-aurora`；个人版助手可按用户指令直接排查与操作 `kl-mirror`（无物理禁区），但无人值守 `dogfood` 自动化不得借 `dogfood` 流程绕过商业版发布门禁 | `docs/V5_DEV_PLAYBOOK.md` |
| **桌面端 / 移动端** | `feat/v5-aurora-rewrite`（单主干 + 独立发布 Tag：`desktop-v*` / `mobile-v*`） | `apps/desktop/**`（Win+macOS Electron 壳）与 `apps/mobile/**`（Capacitor 移动端壳）随单主干演进，但 app-only 改动禁入 V5 server 发布队列或 `scripts/deploy-v5.sh`；发布分别由 `desktop-v*` / `mobile-v*` Tag 触发 `.github/workflows/v5-desktop.yml` 与 `.github/workflows/v5-mobile.yml` | `docs/V5_WINDOWS_DESKTOP.md` |

---

## 2. `dogfood` vs `prod` 双环境治理边界（防串套）

- **`dogfood` 轨道（个人版 `v3-dev-sg`，单主干 `feat/v5-aurora-rewrite`，2026-12-10 OCV5-1194 零 LLM 门禁）**：
  - 仅守 **纯机械物理保命底线（0 阻断 LLM）**：① 不丢数据（`check-pg-migration-safety` + `oc-governor` 确定性破坏性 DDL 黑名单，仅拦自动执行 `migrations/*.sql` 真破坏语句，常规 `CREATE OR REPLACE FUNCTION`/`GRANT`/`REVOKE`/`DROP CONSTRAINT`/安全 `DO $$` 与 `db/rollbacks/` 直接放行）；② 不打死网关（切流确定性 `/healthz`+`oc-build`+15s 0-5xx 探针失败 0.1s 自动秒退旧槽，默认跳过外部 LLM 金丝雀与 LLM 保留集）；③ 不破产/不漏密（SAST + 日成本熔断）。（`oc-governor` 的 `PROD_HOST_BLACKLIST` 仅防止在 `kl-mirror` 本机误跑 `dogfood` 自治脚本，不限制个人版助手从 `v3-dev-sg` 按用户指令连入或操作 `kl-mirror`。）
  - `dogfood` 日常默认 **0 `auditor`**、**0 自动 LLM 门禁**、普通修复不强制建事故（`fix(v5):` 的共享主干约定见 `docs/V5_SELFHOST_PLAYBOOK.md` §5.1）、**不强制**仓库级人工 `CODEOWNERS` 审签；跨家族 `auditor` 仅用于 **`prod`（`kl-mirror`）高危红线**或用户显式点名（上限 1 轮非阻断核查）。
  - 本地默认阻断快门统一跑 `npm run check:governance:fast`（默认 **10 项纯机械 `core` 门**，权威清单见 `scripts/run-governance-fast.ts`）；提 PR 后按 `docs/V5_SELFHOST_PLAYBOOK.md` §5.3 登记锁 SHA 自动代合搭车。
- **`prod` 轨道（商业版 `kl-mirror`，单主干 `feat/v5-aurora-rewrite`）**：
  - 严守 `scripts/v5-release-queue.sh` + PR/CI `same-tree-evidence` 绿门 + `scripts/deploy-v5.sh`（`--env=prod` / 缺省）L0 预热 / L1 蓝绿切流、4 条生产红线（破坏性 DDL、计费/扣费/套餐、鉴权/多租户/密钥、回退熔断解锁）与独立审查关账流程，开工前**必须先读 `docs/V5_DEV_PLAYBOOK.md`**。
  - 容器源码走 runtime source release 轴（仅 Dockerfile/镜像工具链改动才重建 runtime image）；前端须 `vite build` + 同步 dist + 重启；egress 改动须 `--egress`；env overrides 须手动同步；迁移须人工 apply 并登记 `schema_migrations`。
- **`changelog.json`**：面向用户的 `releases[]` 正式发布公告应由人类决定，AI 不得擅自起草或改写；`dogfood` 侧 `scripts/check-changelog-guard.ts` 为 advisory，`prod` 正式发布前仍须人工确认与强门核验。

---

## 3. 并行 Worktree 隔离规范（BLOCKING）

当存在并行任务、主工作树有未提交/未推送改动、或任务要求隔离开发时，**必须使用独立 git worktree**，禁止在共享主 checkout 直接改码：

```bash
# 单主干 feat/v5-aurora-rewrite（容器 / dogfood 开发）：建在共享持久卷，容器工具与宿主命令共享同一目录树
git worktree add /home/agent/.openclaude/workspace/wt-<ticket> -b <type>/<slug> origin/feat/v5-aurora-rewrite
```

规则：
- 分支名必须带任务范围（`<type>/<slug>`），动工前运行 `git status -sb` 记录基线提交。
- 多 worker 并行时必须划定互不相交的文件/模块所有权，严禁覆盖或回退他人改动；触碰面有交集时强制串行。
- 禁止从未受支持的特性 worktree 直接触发生产部署；合入并推送 canonical 分支后，确认无未合入改动再 `git worktree remove` + `git branch -D` + `git worktree prune` 清理。

---

## 4. 只读诊断边界与商业版 P0 紧急通道（BLOCKING）

### 4.1 诊断意图与生产变更边界

- 「看下 / 啥问题 / 是否正常 / 先告诉我根因 / 单纯定位」均属于**只读授权**；在人类明确要求修复、部署、恢复或回滚前，严禁部署、回退、重启、杀进程、清 marker 或写生产数据。
- 诊断前先确认问题是否早于当前灰度已存在；rollback-first 仅针对本次验证期间新出现或恶化的异常信号；始终从 `deploy_state.active_slot` 推导活跃槽位/端口，禁硬编码 A/B。
- 生产变更唯一 owner 为实际持有官方远端 production-mutation flock、且 lease fencing meta（`deploy_id`）与 invocation nonce 同 in-flight marker 匹配的进程（`deploy_id` 与 marker nonce 为不同标识，禁混比）；无法证实唯一 owner 时保持只读并上报。

### 4.2 Dx-declared V5 商业版 P0 紧急通道

仅当 dx 明确声明 V5 商业版生产正在造成持续真实用户、资金或安全损害，**并明确指令**在审查/全测前先上最小止血补丁时方可激活（单说“紧急”不算）：

1. 证明生产根因，仅在基于当前 canonical HEAD 的任务 worktree 实施最小止血 diff（禁重构、顺带清理或猜测性防御）。
2. 先 commit 并 push 精确任务分支；确认 canonical 干净、无未部署无关提交、可 fast-forward 到该精确提交且无其他生产变更 owner 后，方可本地 fast-forward 触发紧急发布。
3. 仅通过 canonical 的 `scripts/deploy-v5.sh` canary/finalize 发布；严禁削弱分支保护、force-push、手改软链/env/unit/runtime 元组；worktree 隔离、mutation lease、数据/账务不变量、异常信号秒回与 smoke 永不豁免。
4. 止血稳定后立即补齐回归测试、完成独立 Codex 审查与受保护 CI/PR 关账；在此之前仅可汇报“止血已上线”，不得宣称根治或任务完成。
