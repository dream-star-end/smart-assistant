# 个人版双槽出口：旧请求排空（OCV5-1330）

**范围。** 仅在确认 selfhost、A/B 槽且由 systemd 传入共享监听 FD 时启用。不是控制面切流开关；不替换 1320 的端口重试、不改 1244 的绑定和路由，也不改模型、费用、鉴权或超时上限。普通自绑定、商业版和 Master 的 Desktop WSS 不开启此策略。

**故障。** 新槽可以正常监听 18892，但这不能证明旧槽的 18446 mTLS 在途输出完整。旧版在停止接纳桌面连接后立即销毁所有底层 socket，同时以主 HTTP listener 关闭为退出依据。隔离复现：收到第一个 SSE 片段后停老监听，新监听成功接收同端口请求，但旧响应报 `stream truncated`。原快照计数只涵盖部分模型，不能替代连接/处理函数结束的证据。

**顺序。**

1. 保持官方先起新槽、后摘老槽的顺序。旧 TLS listener 同步停止监听，释放端口；不等待旧流结束才放行新槽。既有 keep-alive 上迟到的新请求不再派发。
2. 旧 TLS 连接等待响应关闭以及对应处理函数完成，之后才清理残留空闲/未完成握手的连接。处理函数先返回、响应先发完、客户端中途退出是不同情况。
3. 共享 HTTP 的异步处理函数也可能在响应发完后仍有收尾。退出顺序是 HTTP 停止、TLS 启动竞争和关闭完成、在途处理函数完成、沿用原有 flush 和退出。只观察 Promise 完成，不重试业务请求、不重新派单、不重放输出。
4. 保留既有 EGRESS_DRAIN_MS 和 systemd TimeoutStopSec。个人版默认分别为 30 和 31 分钟；超过期限仍有强制退出风险，不承诺无期限保活。

**验证。** 在共享树用正式测试互斥执行：

```sh
bash scripts/test-mutex.sh commercial 'node --import tsx --test packages/commercial/src/__tests__/{desktopTlsSplit,egressResponseDrain,egressListenPlan}.test.ts'
```

测试使用隔离 CA、真实 TLS 1.3 双向认证、回环 HTTP、未完成 TLS 握手和可控的处理函数，不访问付费上游。上线核验应查实际活动 egress PID 的 cwd 和 dist、18898/18899 对应的私有健康口（responseDrain=selfhost-v1）、18892 与 18446 的所有者。

新版本第一次接管时退役的是旧代码；只有新代码所在槽后续自然退役，才能证明线上退出路径。egress_slot_handlers_drained 表示已等到处理函数完成，并非结算证明；desktop_tls_egress_drained 仅在实际有请求留待排空时记录数量。不得为取样主动停槽、重复发车或提交付费回合。
