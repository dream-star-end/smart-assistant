# Clarvy（从简）Desktop（Windows + macOS）

Clarvy（从简）Desktop（`@openclaude/desktop`）是 OpenClaude V5 的跨平台桌面客户端（Windows + macOS）。它不是把线上站点直接塞进单个
`BrowserWindow`：安装包自带本地桌面 shell，远端 V5 产品区运行在另一块隔离的
`WebContentsView` 中。认证、会话、聊天协议、计费和核心聊天 UI 仍复用 V5 Web/服务端单一
权威。启用本机模式后，随包的本机网关在授权目录中运行工具；模型仍由云端提供，不在电脑上存放模型密钥。

桌面端已收敛至 V5 单主干 `feat/v5-aurora-rewrite`，应用代码位于 `apps/desktop/**`，通过
`desktop-v*` Tag 触发 `.github/workflows/v5-desktop.yml` 独立构建发布。app-only 变化不运行
`scripts/deploy-v5.sh`。

完整架构、安全、CI 与发布验收见
[`docs/V5_WINDOWS_DESKTOP.md`](../../docs/V5_WINDOWS_DESKTOP.md)。

## 架构边界

```text
BaseWindow
├─ app://aurora-shell (本地 Fluent shell，窄 preload IPC)
└─ https://claudeai.chat/ (sandboxed product WebContentsView，无 preload/Node/IPC)
```

- shell 使用受控 `app://` handler、非持久 session 和严格 CSP；不能传任意 URL/path。
- product view 使用持久 product partition，保持固定生产 origin；登录、Service Worker 和本地
  Web 存储与 Chromium 一致。
- OAuth/connector 窗与 product 共用 session，但没有 shell preload；外链、权限、blob 预览和
  危险下载继续 fail-closed。
- 下载面板只持有 opaque ID；只有已完成且仍在 main 登记表中的文件才能“在文件夹中显示”。

## 本机工作区与网页隔离

- 普通浏览器、手机和内部联系通道始终走云端。桌面产品页单独声明连接来源，是否能连接本机仍由服务端校验登录、配对、开关和设备隧道。配对不会把同账号网页引流到本机。
- 从「设置 → 本机工作区」首次连接，在浏览器确认后回到桌面端，按需添加项目目录。已配对的电脑断线用「重新连接」，不必重新配对。隧道注册且本机网关就绪后才请求切换。可从输入框旁确认实际执行位置。
- 换服务器会停止原本机进程。设备凭证及授权目录按服务器实例隔离；旧版的全局设备凭证须与当前登录账号的设备列表匹配才迁移，旧目录需要重新授权。移除目录授权不会删除用户文件。

### 回归检查

在装有 Playwright Chromium 的仓库根目录运行 `node apps/desktop/scripts/check-workspace-ui.mjs [截图目录]`。
该脚本使用真实壳层页面和模拟原生 IPC；不能代替 Win/macOS 安装包验证。发包前需用同一账号同时打开浏览器与桌面端，
核对网页可在电脑离线时独立发送，桌面端切换后下一条消息走所选环境，切换服务器后不出现上一台服务器的目录及审批。

## Windows 适配

- 参考 Codex 桌面版的信息层级，窗口顶部保留 44px 本地 app bar；Windows 上与系统 caption
  通过 Electron Window Controls Overlay 合并，失败则回退标准标题栏。标题固定为安装包内的
  “从简 / 桌面工作区”，不读取远端 DOM，也不伪造项目、任务或会话标题。
- app bar 只承载下载状态和更多操作；后退、前进、刷新、主页、缩放与下载等桌面命令由
  Electron 原生 `Menu` 和既有键盘快捷键提供，不在远端产品区注入脚本。
- Segoe UI Variable/system 字体、键盘可达、可见焦点、forced-colors/high-contrast 和 reduced
  motion 支持。
- 窗口位置/尺寸/maximized 持久化，多屏拔插后按当前 workArea 回收；Windows 11 22H2+ Mica 在不适用
  时安全回退不透明背景。
- F6 在远端产品区与本地 app bar 间循环焦点；Alt+Left/Right、Ctrl+R、Ctrl+0/+/-、鼠标
  前进/后退键和固定无隐私 Jump List 任务。
- 下载与离线状态是本地 modal：进入 modal 时 main 隐藏 product view，shell 扩展为整窗；关闭下载
  modal 或网络恢复后，main 恢复 product view、重新布局并把焦点还给产品区。两块 renderer 不叠层
  抢占输入。
- 支持托盘常驻：托盘菜单可显示/隐藏主窗口、切换「关闭时最小化到托盘」（默认关闭，写入 userData/desktop-settings.json）、退出。未开启该开关时点窗口 X 仍直接退出。
- 打包态注册 `openclaude://` 深链；仅 `openclaude://open?path=/...` 且 path 通过 pinned-origin 校验时才导航产品区，其余深链忽略并记日志。开发态不注册协议。开机自动启动可选；不静默安装更新，也不支持离线聊天。

## 开发与验证

要求 Node.js 22.12.0 或更高兼容版本：

```bash
npm --prefix apps/desktop ci
npm --prefix apps/desktop run check
npm --prefix apps/desktop start
```

离线行为型 smoke：

```bash
npm --prefix apps/desktop run smoke
```

smoke 使用安装包内本地 fixture，真实创建 shell/product 两个 view，验证 bridge 隔离、导航、
resize 布局和关闭销毁，不访问 `claudeai.chat`。它不能替代真实登录、OAuth、聊天、上传下载和
语音旅程。

macOS 可检查当前平台 unpacked 包结构或构建 DMG/ZIP：

```bash
npm --prefix apps/desktop run pack
npm --prefix apps/desktop run dist:mac
```

Windows x64 NSIS：

```bash
npm --prefix apps/desktop run dist:win
```

主要产物是 `release/win-unpacked/Clarvy.exe`、`release/Clarvy-Setup-<version>-x64.exe` 和 CI
生成的 `release/SHA256SUMS.txt`。

## 0.5.3 候选版 · 升级检查

- 启动时先显示窗口，服务器策略和本机服务并行准备。仅当停留在断网页、网络真实恢复时自动重连一次，不刷新正常聊天或设置页。
- 在「桌面设置」点击当前版本可定位到更新区域。只接受内置服务器发布的更高版本、匹配本机架构的 HTTPS 文件和 SHA-256；自定义服务器只显示发布页。取消下载或切换服务器后不继承旧的安装操作。
- Windows 在启动安装程序前要求确认；保存工作并等待本机任务完成再继续。macOS 打开 DMG 后退出旧版，将 Clarvy 拖到「应用程序」替换，再重新打开。
- 从 0.5.2 覆盖升级，不要先清空数据。真机核对同一服务器的登录、设置和配对恢复，旧版全局目录需重新授权；换服务器确认不会复用原授权。同步验证网页端仍独立使用云端。
- `dist:win` 核 Windows x64 NSIS，`dist:mac` 同时核 Apple 芯片及 Intel 各一份 DMG 和 ZIP。脚本检查版本文件集合、格式标记和解包目录中程序的 CPU 类型。CI 另生成 SHA-256 清单；下载后核对全部五个文件，不能用文件名或校验值替代系统签名、安装和升级测试。
- PR 构建仅供内测。正式分发前另核 macOS Developer ID 签名、公证、Gatekeeper 和两种芯片真机升级；当前 CI 只冒烟运行与构建机器匹配的 Mac 程序。

## 发布边界

`Windows app gate` 是 Windows canonical 的 required check：执行独立 `npm ci`、策略/合同测试、
unsigned NSIS 构建、packaged 双-view smoke 和 SHA-256。当前产物明确是 **unsigned 内测包**；
Windows 可能显示未知发布者/SmartScreen 警告，不能伪装成公开正式版，也不能指导用户关闭系统
保护。公开分发前必须完成组织代码签名、可信时间戳、`signtool verify`、不可变产物与 Win10/11
安装/升级/卸载真机矩阵。

本目录的 shell、Electron main、测试、图标、文档或 installer 改动均为 app-only：
**server runtime image rebuild = no**，不得运行 `scripts/deploy-v5.sh`，只走独立桌面安装包构建流程。

本地 shell 使用的 Microsoft Fluent UI System Icons 第三方来源、固定版本、registry integrity 与
MIT 许可见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
