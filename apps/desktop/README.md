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

## 安装包与默认站点

- 商业版使用 `desktop-v<package.version>`，默认连接 `https://claudeai.chat`。官网首装和应用内更新使用同一组版本化安装包，见[商业版上架与回退](../../docs/V5_WINDOWS_DESKTOP.md#51-商业版官网直下与旧版兼容)。个人版与商业版共用源码、不共用发行标签；个人版仅作为预发布，不接管 GitHub Latest。
- 个人版须先确认**可公开的、长期稳定的 HTTPS 站点**。将无尾斜杠的 origin 设为发布仓库 Actions 变量 `CLARVY_PERSONAL_ORIGIN`；用同一环境变量运行 `node apps/desktop/scripts/prepare-release.mjs --print-tag` 得到专属标签（版本 + personal + origin 的 SHA-256 前 16 位）。该标记仅用于匹配版本与站点，不能代替签名。不要在仓库提交自用站点地址或凭证。
- 两个平台的 Tag 任务各自校验版本、站点及其 `/api/client/bootstrap` 的 dogfood 身份，打包进 app.asar，再由安装包冒烟校验。个人版发布后在对应实例逐平台配置现有的 `OC_DESKTOP_RELEASE_VERSION`、GitHub 直链、SHA-256、大小与签名状态。个人版只接受匹配当前 HTTPS Host、标签及文件名的直链，不使用公共 Latest 或拼接其他包的校验值。域名变化须发布新标签并更新下载配置。
- 首次启动或安装不同站点的包时，按 origin 选择或新增独立服务器配置；同站重启/升级保留用户主动切换。不会根据下载参数、剪贴板或深链自动信任新站点，不会从浏览器复制账号凭证。既有商业版更新信任边界保持不变。

## 架构边界

```text
BaseWindow
├─ app://aurora-shell (本地 Fluent shell，窄 preload IPC)
├─ 所选站点的产品页（沙箱 WebContentsView，无 preload/Node/IPC）
└─ 本机模式：主进程通过 utilityProcess 启动 Host 与随包 Gateway；Host 管理隧道、代理和审批
```

- shell 使用受控 `app://` handler、非持久 session 和严格 CSP；不能传任意 URL/path。
- product view 使用持久 product partition，按当前服务器配置锁定 origin；登录、Service Worker 和本地
  Web 存储与 Chromium 一致。
- OAuth/connector 窗与 product 共用 session，但没有 shell preload；外链、权限、blob 预览和
  危险下载继续 fail-closed。
- 下载面板只持有 opaque ID；只有已完成且仍在 main 登记表中的文件才能“在文件夹中显示”。

## 本机工作区与网页隔离

- 普通浏览器与手机默认走云端。桌面产品页单独声明连接来源，是否能连接本机仍由服务端校验登录、配对、开关和设备隧道。配对不会把同账号网页引流到本机。
- 支持 ClarvyLocal/1 的桌面端：登录后由主进程完成当前电脑的设备认证，不打开二次确认网页。通过侧栏「打开项目文件夹」、Ctrl/Cmd + O、最近打开或拖入文件夹，先选目录再建项目。同路径复用项目，取消不建空项目；新建云端项目在侧栏「…」。没有工作目录时不启动任意 cwd 的网关。系统安全存储不可用、证书撤销或设备数量超限时显示原因，不静默替换设备。
- 从 0.7.0 起，没有项目文件夹也可在设置中明确启用本机，不自动授权个人目录。绑定的项目在对应目录工作；未绑定的 `isolated_v1` 会话在实例、账号、设备各自的 `gateway/workspace/sessions/<id>` 工作，相对路径不落到上次打开的目录。
- 设备在线不是执行就绪。只有 Host 验过本次网关启动回执（可写工作区、授权配置、原生工具）、隧道注册且服务端确认当前设备路由，才进入 `ready`。这不保证远端模型可用。等待/故障期间不向云端代发；主动选择云端会保留在该会话。网页登录、其他电脑、既有的明确选择和在途任务不受默认策略影响。
- 主进程在每次本机启动时随机生成仅本次使用的连接凭据。注册只传摘要；产品视图仅在当前实例的绑定 WebSocket 握手时由网络层补入凭据，无 preload。其他客户端默认不能访问。「设置 → 我的电脑 → 允许同账号跨设备访问」须在目标 PC 明确同意，退出账号或更换实例即断开。失焦不会改变审批范围。
- 换服务器会停止原本机进程。设备凭证及授权目录按服务器实例隔离；旧版的全局设备凭证须与当前登录账号的设备列表匹配才迁移，旧目录需要重新授权。移除目录授权不会删除用户文件。

- 设备启停、文件夹授权、跨设备访问、审批、启动和托盘选项收在「设置 → 我的电脑」。服务器切换和安装更新使用独立的可信原生操作面板，离线时也能切换服务器。
- PC 只使用现有 Agent 的 `default`（自动审批）和 `bypassPermissions`（完全允许）模式。后者只放行已授权的 Agent 操作，不覆盖设备边界、敏感文件、强制高危保护或平台要求的本人确认。切换不追认之前的请求。权限提示位于对应会话输入框上方；仅本机时通过隔离的 DOM 接收本人的点击，跨设备开启时走原有会话权限帧。超时拒绝，不会同时弹出另一扇窗口。

### 回归检查

[状态、错误码和新旧版本兼容](../../docs/V5_WINDOWS_DESKTOP.md#2-架构与权威源) · [Windows 真机验收](docs/desktop-local-mode-manual-test.md)

在装有 Playwright Chromium 的仓库根目录运行 `node apps/desktop/scripts/check-workspace-ui.mjs [截图目录]`。
另运行 `node apps/desktop/scripts/check-private-approvals.mjs` 核对仅本机审批卡。上述脚本使用 Chromium 和模拟系统操作；不能代替 Win/macOS 安装包验证。发包前需用同一账号同时打开浏览器与桌面端，
核对网页可在电脑离线时独立发送，桌面端切换后下一条消息走所选环境，切换服务器后不出现上一台服务器的目录及审批。

## 主对话操作电脑

[Computer Use 使用指南](docs/pilot.md) · [工具链与验证](docs/pilot-general.md)。可直接在本机会话中要求打开应用、观察、标注、点击、输入、回读。快捷条只负责文字与语音输入；审批在原对话输入框上方。首次访问应用和共享窗口截图单独授权。断开、锁屏、停止或切换身份使旧操作失效。

## 原生窗口（Windows / macOS）

- 系统绘制唯一标题栏“从简”。拖动、双击、Windows 贴靠、macOS 红黄绿按钮与全屏均由系统管理；不覆盖网页首行、不依赖 WebContentsView 的 WCO 几何回调。
- Windows 按 Alt 显示原生菜单，macOS 使用系统菜单栏。Ctrl/Cmd + Shift + 空格唤起「桌面助手」，也可从聊天「…」、命令面板或托盘打开；Ctrl/Cmd + J 打开下载记录，Ctrl/Cmd + 逗号进入主设置。Esc 关闭面板。
- Segoe UI Variable/system 字体、键盘可达、可见焦点、forced-colors/high-contrast 和 reduced
  motion 支持。
- 窗口位置/尺寸/maximized 持久化，多屏拔插后按当前 workArea 回收；Windows 11 22H2+ Mica 在不适用
  时安全回退不透明背景。
- Alt+Left/Right、Ctrl+R、Ctrl+0/+/-、鼠标
  前进/后退键和固定无隐私 Jump List 任务。
- 下载与离线状态是本地 modal：进入 modal 时 main 隐藏 product view，shell 扩展为整窗；关闭下载
  modal 或网络恢复后，main 恢复 product view、重新布局并把焦点还给产品区。两块 renderer 不叠层
  抢占输入。
- 支持托盘常驻：可在主设置切换「关闭时最小化到托盘」，本机服务启用后默认保留在线，用户明确关闭该开关后按其选择执行。
- 打包态注册 `openclaude://` 深链；仅 `openclaude://open?path=/...` 且 path 通过 pinned-origin 校验时才导航产品区，其余深链忽略并记日志。开发态不注册协议。开机自动启动可选；不静默安装更新，也不支持离线聊天。

## 开发与验证

仓库根目录，使用与桌面打包 CI 相同的 Node.js 22.23.5 和 OpenSSL。首轮测试要求内置 SQLite 支持 `DatabaseSync.function`（Node.js 22.13 起），仅开启实验开关不够。根依赖用于构建网关和跨包测试，Electron 依赖单独安装：

```bash
npm ci
npm --prefix apps/desktop ci
npm --prefix apps/desktop run build:gateway
npm --prefix apps/desktop run check
npm --prefix apps/desktop start
```

开发入口和安装包共用 `scripts/start-desktop-gateway.mjs`。修改共享 Gateway 后重新构建；安装包只加载随包入口，不接受开发机的入口覆盖。执行[跨包契约和打包首轮测试](../../docs/V5_WINDOWS_DESKTOP.md#4-本地开发与验证)后，再做真实账号验收。

离线窗口 smoke：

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

## 升级检查

- 启动时先显示窗口，服务器策略和本机服务并行准备。仅当停留在断网页、网络真实恢复时自动重连一次，不刷新正常聊天或设置页。
- 在「桌面设置」点击当前版本可定位到更新区域。只接受内置发行站发布的更高版本、匹配本机架构的 HTTPS 文件和 SHA-256。个人包还须匹配打包时固定的 HTTPS 站点、官方仓库、站点专属标签、文件大小与签名标志；后台下载后由用户确认打开安装包，不做静默替换。切换至其他站点不会跨版本线安装；用户添加的服务器只显示发布页。取消下载或切换服务器后不继承旧的安装操作。
- Windows 在启动安装程序前要求确认；保存工作并等待本机任务完成再继续。macOS 打开 DMG 后退出旧版，将 Clarvy 拖到「应用程序」替换，再重新打开。
- 从上一版覆盖升级，不要先清空数据。真机核对同一服务器的登录、设置和配对恢复，旧版全局目录需重新授权；换服务器确认不会复用原授权。同步验证网页端仍独立使用云端。
- `dist:win` 核 Windows x64 NSIS，`dist:mac` 同时核 Apple 芯片及 Intel 各一份 DMG 和 ZIP。脚本检查版本文件集合、格式标记和解包目录中程序的 CPU 类型。CI 另生成 SHA-256 清单；下载后核对全部五个文件，不能用文件名或校验值替代系统签名、安装和升级测试。
- PR 构建仅供内测。正式分发前另核 macOS Developer ID 签名、公证、Gatekeeper 和两种芯片真机升级；当前 CI 只冒烟运行与构建机器匹配的 Mac 程序。

## 发布边界

`Desktop app gate` 汇总契约测试、随包网关、Windows NSIS 与 macOS 构建。Windows 安装后还会以模拟上游跑首轮；这不是登录实测。当前产物明确是 **unsigned 内测包**；
Windows 可能显示未知发布者/SmartScreen 警告，不能伪装成公开正式版，也不能指导用户关闭系统
保护。公开分发前必须完成组织代码签名、可信时间戳、`signtool verify`、不可变产物与 Win10/11
安装/升级/卸载真机矩阵。

本目录的 shell、Electron main、测试、图标、文档或 installer 改动均为 app-only：
**server runtime image rebuild = no**，不得运行 `scripts/deploy-v5.sh`，只走独立桌面安装包构建流程。

本地 shell 使用的 Microsoft Fluent UI System Icons 第三方来源、固定版本、registry integrity 与
MIT 许可见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。

### 个人版的独立更新清单

首次绑定仍由宿主启动配置决定。已绑定的自用实例后续上架不改系统环境、不重启。仅限未签名内测个人版，不能用于商业版。受保护主干的个人站点标签工作流成功后，核验站点和标签指向，在自用宿主的干净主干 checkout 下载三个原始安装包到空目录，再执行：

```bash
gh release download "$TAG" --repo dream-star-end/smart-assistant --dir "$DIR" --pattern '*.exe' --pattern '*.dmg'
python3 -I -B scripts/v5-desktop-personal.py check "$NEW" --expect "$OLD" --run-id "$RUN" --dir "$DIR"
python3 -I -B scripts/v5-desktop-personal.py publish "$NEW" --expect "$OLD" --run-id "$RUN" --dir "$DIR"
```

主服务每次请求读取一份私有快照，仍对浏览器 Host 做站点校验。切换后核对公网 JSON、Windows YML、三个包的实际字节与旧端升级体验。回读失败先核对实际指针和缓存，不盲重试。历史快照留在同一私有目录，回退不能覆盖原版本安装包或强制客户端降级。
