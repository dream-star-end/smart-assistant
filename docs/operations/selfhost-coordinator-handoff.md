# 个人版：协调器独立自举（OCV5-1382）

适用范围为 `deploy:selfhost`。沿用现有 lease worker 和 timer，**没有第二个发布者**。旧版的故障模式是先用 live 里的准入库判断，再拉取执行器；当修复恰好改变准入语义时，会在读取修复之前一直退让。

## 每次交接

- live worker 仍拥有唯一的 fd 212。它先恢复、对账、接收和升格 PR，交付回执。只有实际发车决策可委托，子进程从密封的脚本目录加载 `dispatch_train`，不调用第二次 `main`。
- 只认受保护主干上的原生锁头自动 squash 合并记录、仍有效的 ride、对应 GitHub PR 的终态绿灯和匹配的 commit。候选必须直接修改协调器入口或准入面，且与当前主干的这部分完全一致。无关业务 PR 不能带来协调器版本变更。
- 只读 Git 对象，不用共享工作树中的文件。合并版本的整个 scripts 树必须逐文件匹配已测 PR head。拒绝未解析路径、符号链接、子模块、源漂移和不完整证据。独立快照在 `/var/lib/openclaude-v5-selfhost/coordinators/<merge-sha>`，根目录只允许宿主 root 进入；每次使用前重新核验模式、文件集和摘要。凭据最长 6 小时。
- 仍由原生 dispatch 执行 governor、DDL、资源预约、锁、容量与历史任务判断、快进、建车和切流。正常顺序取得 joint.admission / deploy.lock 后，再用已安装的校验器核对两把锁、live、tip、ride 和本次交接记录。任何漂移均在预热、快进和建车之前撤销本次发车。绝不设置 allow-inflight。
- 换代、撤销、无匹配候选或持有恢复栅栏时，不启用新协调器。候选异常退出或机器重启留下 `<sha>.unconfirmed`，当前 tick 不重放，下一次由 live 程序对账。未确认记录须先核对 train、PID、不可变版本和回执，不能直接清除。紧急停用交接可由宿主管理员设置 `/var/lib/openclaude-v5-selfhost/coordinator.disabled`，仍保留原生全部门禁；它不是解除发布熔断的开关。

## 首代过渡与核验

尚未含选择器的旧版不可从工作树直接运行新 worker。受控过渡仅能在单例锁下对已升格、已核验的受保护版本执行 `--stage-pr <PR> --head <40位已锁 SHA> --live <40位已验收 live SHA>`。该命令只产出独立快照，不启动服务或切流。首代宿主只允许原 systemd 单元选用已认证快照，绑定原 live、登记、tip、完整性和有效期；不能添加计时器或并行发车。正式版本接管后恢复原单元。后续稳定版本由内置选择器负责，不需人工切单元。

日志：`journalctl -u openclaude-v5-selfhost-lease-worker.service`。交接记录包含 PR、候选、live 和 target。以 train committed、live 的 .complete 和健康探针为上线凭证；handoff 或 building 不代表应用已上线。

离线演练：`python3 -I -B scripts/__tests__/v5SelfhostCoordinator.test.py`，使用隔离 Git、SQLite 和实际内核锁，不访问线上服务。
