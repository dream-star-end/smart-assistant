# 单回合排查与业务一致性（个人版）

两个入口均为按需只读，不改变 `/healthz`、租约、历史记录或账务。只在有权限的个人版宿主执行，下列示例的 ID 为占位符；不要贴出明文日志或连接信息。

## 哪个阶段慢，失败后有没有收尾？

在宿主仓库中用 `npx tsx scripts/oc-trace.ts <dispatchId> --json`。也可用 traceId 或 requestId。先看 `incomplete`、`truncated` 与歧义，再看 `turnDiagnostics[]`。一次输入可能找到多个请求或重试，不把不同调度的时间相减。

- `timing.admittedToAcceptedMs`：登记到接收回执；`acceptedToFirstVisibleMs`：接收回执到首个服务端可展示事件。事件可能是思考、工具或正文，不是浏览器首绘，也不是纯上游耗时。缺失、时间倒序见 `gaps`，不可按零计。无头任务可能没有首帧证据。
- `runtimeCommit` 和 `controlPlaneCommit` 取同一调度首个可展示事件对应的运行时和控制面版本；缺失时不要借用当前上线版本。若老记录无调度 ID，只能在一致性快照中计数，不按会话猜测关联。
- `tapes[]` 按调度和回合归并，先看可见时间、最终完成时间、物化状态，再看作业状态；执行中断不代表记录损坏。一个回合可有多个结算交接，不能把每个交接计作独立回合。
- `materialization_failed` 与 `settlement_held` 同现时，优先核验不可变记录与原始交接的一致性。held 本身可能只是等待校验。未确认前不得释放、改账或重放外部操作。完成作业与未完成回合头并存时，核对历史恢复链、版本与是否有合法补偿。
- `recoveryJobs` 是有明确调度和尝试号关联的恢复证据；没有关联不等于从未恢复。失败或截断的读取不能作为不存在的证明。

## 有多少条需要核查？

使用已配置个人版数据库连接的运维环境执行 `npx tsx scripts/ops/business-health.ts`。设置超时后任一项不可读会报告 unknown，不能当作零。以下指标互有重合，**不可相加**：

- `tapeMaterialization`：失败的物化作业数；`settlementHeld`：等待中的交接作业数。
- `tapeTerminalMismatch`：作业终态与回合头状态或完成时间不一致的记录数，含终态作业缺少回合头。只提示核对，不自动修复。
- `materializationBlockingSettlement`：物化失败且至少有一个交接等待物化的回合数，同一回合最多计一次。

每日告警的 `count` 仍是异常作业数，`affected_tapes` 按用户、会话和回合记录去重。新校验冲突按固定错误码分组，如 `TAPE_ENGINE_BILLINGS_MISMATCH`，不输出原始错误。旧作业不改写，仍归类为物化失败。

## 排除前端误报

空白探针的 `latency_ms` 在本次更新后表示从连续空白首次采样到确认上报的墙钟时间，不是用户全程可见的精确时长。旧构建用该字段承载距底部像素，不能混算。短对话绘制完整可自然留白；几何快照只保留在浏览器本地，不能仅凭告警数推导白屏率。

## 容器内首响分段（Pi / Antigravity）

只使用同一个 dispatchId + attemptNo；本地重试再区分 engineAttempt，预输出回退再区分 generation。oc-trace 从已有的容器日志证据读分段；容器未更新、尚无归档、日志已轮转或缺尝试号时，该段未知，并非 0。不要按会话、相近时间或当前模型猜配，更不要要求重发一次有副作用的请求。

- turn_pipeline_timing 从 submit 开始计时。submit_lock_acquired 是拿到会话提交锁，memory_barrier_acquired 是拿到记忆屏障，runner_config_ready 包括路由应用和并行准备；context_ready 是交给逻辑回合前的准备边界。
- engine_turn_timing 使用**另一只**进程内单调时钟，从创建适配器回合开始计时。Pi 有预热竞争才出现 preheat_wait → preheat_done。context_start → context_ready 是适配器上下文准备，process_cold / process_reused 区分新建与复用。AGY 的 route_validated 仅表示路由格式验证完成，slot_wait → slot_ready 为本地槽位检查与等待。pre_output_fallback 后的新 generation 从头计时，不合并耗时。
- prompt_requested 是提交给本地 RPC/CLI 的尝试，不是上游网络请求时间。Pi 的 first_rpc_event 可包含控制帧；first_message_update 为首次消息更新。AGY 的 first_stdout 可能是初始化。first_displayable 是适配器首个非空思考、正文或工具调用块，不等同于服务端首次可见或浏览器首绘。相减仅限同一只钟、同一次尝试内的有序标记，不能跨进程相减或叠加分位数。
- 只有白名单阶段、数字和关联字段参与分段。核账使用账本；模型执行以已授权路由为准。回滚采用旧版本，无 DDL 或历史数据重放。
