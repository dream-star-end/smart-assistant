# 个人宿主：磁盘回收不排空研发队列（OCV5-1657）

日常回收用 `openclaude-v5-disk-gc.service`，低水位用
`openclaude-v5-pressure-gc.service`。二者均从
`/opt/openclaude/openclaude-v5-selfhost/scripts/v5-host-disk-gc.sh` 读取同目录下的
`lib/v5_disk_gc_guard.py`，每次启动重新加载，无需替换服务或重启网关。
需要手动检查时用独立轻命令 `bash scripts/v5-host-disk-gc.sh --dry-run`。
不要将清理和构建、Docker 盘点等重任务拼在同一条宿主命令里。

## 交接规则

- 既有日常和压力任务并未长持准入锁。造成长暂停的是手工维护外层：先占
  `heavy.admission` 再等旧编译退出。**不得用 heavy / medium / joint 的
  admission 锁排空任务**，也不要删锁文件、清理计算槽或停掉正在编译的进程。
  临时维护也须遵守同样顺序；原有授权不代表可以重放旧清单、扩大删除范围。
- 候选发现只保留原 GC 单例，探测发布状态后立即归还发布锁。
  真正提交前复核两池所有槽（包括已缩容的高号槽、未发布元数据的锁和脱离任务）
  与 IO、内存 full avg10（均须低于 1%）。只尝试非阻塞探测，队列票据不算计算。
- 宿主 gate **先拿计算槽，再尝试共享 deploy.lock**。GC 在外部空闲检查后，
  非阻塞取得现有三把发布锁，在锁内再次核实空闲。两次检查间获准的新任务优先；
  更晚到达的请求可入队，根据发布状态等待。GC 全程不持准入选择器，不在锁内等旧任务。
  仍执行原发布租约、候选身份及保护集复验，提交命令限 25 秒，超时后 2 秒强制结束。
- 遇忙或证据不全返回 75，未启动实际删除，留给下一次合规窗口重新发现候选。
  若提交超时（124 / 137），可能已经部分回收，必须重新盘点，不可重放。
  不能通过调用自身所在的重任务来排空该槽；这样的提交只会直接让行。

## 验证

在个人版仓根执行 `python3 -I -B scripts/__tests__/test_v5_disk_gc_admission.py`。
测试只用临时槽、SQLite 和模拟提交，不触发实际回收。合并后比对上述实际脚本与
合并提交的摘要，读取两个 service 的 ExecStart 以及后续日志中的 `SAFE-SKIP`、
`commit_seconds`、`summary mode=apply`；不要为验证专门启动删除。
