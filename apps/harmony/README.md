# 从简 Clarvy HarmonyOS NEXT 原生客户端（`com.clarvy.harmony`）

面向从简（Clarvy）V5 平台的原生 HarmonyOS NEXT（ArkTS / ArkUI Stage 模型，API 12–20）手机客户端，采用「单对话主画布 + 左滑抽屉 + 全屏二级页」极简消费级架构，零第三方 OHPM 依赖，直接兼容平台离线 CLT 编译与 HAP 结构校验。

## 目录结构

```text
apps/harmony/
├── build-profile.json5                  # compatibleSdkVersion 5.0.0(12) / targetSdkVersion 6.0.0(20)
├── hvigorfile.ts / oh-package.json5
├── AppScope/                            # com.clarvy.harmony 应用配置与品牌图标
└── entry/
    ├── build-profile.json5 / hvigorfile.ts / oh-package.json5
    └── src/main/
        ├── module.json5                 # 单 entry 手机模块，最小权限白名单（INTERNET / GET_NETWORK_INFO / VIBRATE）
        ├── resources/                   # 页面路由、色彩、文案、分层图标与 18 枚矢量 SVG 图标
        └── ets/
            ├── entryability/EntryAbility.ets
            ├── model/                   # Models.ets / MarkdownParser.ets
            ├── utils/                   # HumanCopy.ets（消费级中文文案层） / Haptics.ets（微触感）
            ├── storage/ClarvyStore.ets  # @kit.AssetStoreKit 凭据安全托管与 500ms 防抖异步落盘
            ├── net/                     # ClarvyApiClient.ets / ChatStreamController.ets
            ├── theme/ThemePalette.ets   # 暖纸浅色 & 炭黑暗色设计系统 Token
            ├── components/              # LoginView / SidebarDrawer / ChatView / TasksView / WorkbenchView / SettingsView
            └── pages/Index.ets          # 单主画布、状态栏深浅联动、键盘避让、PanGesture 抽屉与 onBackPress 分层拦截
```

## 核心体验与能力

- **鸿蒙原生适配**：沉浸式全屏与 `setWindowSystemBarProperties` 深浅色状态栏联动、`TYPE_KEYBOARD` 软键盘动态避让、核心弹窗全量原生 `.bindSheet` 半模态、`PanGesture` 双向跟手抽屉、`onBackPress()` 分层拦截、`EdgeEffect.Spring` 弹性回弹、18 枚统一矢量 SVG 图标与微触感。
- **零闪烁实时与富交互**：基于 `@kit.NetworkKit` 直连 `/ws/user-chat-bridge`（含 `onForeground` 与 `connection` 切网秒级探活、在飞水合与 50ms 合帧精准 `revision` 局部刷新），支持 ArkUI `Text/Span` 行内富文本、表格/分割线/有序列表、原生交互卡片、`PhotoViewPicker`/`DocumentViewPicker` 真实选图选文件、`/api/media-sign` 图片缩略图与全屏大图预览、工具步骤柔和收敛、复制全文/重新生成/失败重发。
- **清晰二级页**：左滑抽屉直达「待确认与提醒」（待你确认 + 自然日期/时间日程提醒）、「探索」（媒体工坊、专家与技能、网页版从简，`Stack` 保活 ArkWeb 与同源安全拦截）、「设置」（账号剩余额度、外观、触感、清理缓存、关于与隐藏开发者彩蛋）。

## 离线构建与结构校验

```bash
K="$(readlink -f /run/oc/platform/appkit-skills/current)/coding-suite/scripts/appkit"
OC_USER_ID=3 python3 -I -B "$K/native_preview.py" --platform harmony --root "$(pwd)/apps/harmony"
```

离线 CLT 产出未签名模拟器专用 HAP；真机安装与上架请在 DevEco Studio 中配置个人/企业调试或发布签名 Profile。
