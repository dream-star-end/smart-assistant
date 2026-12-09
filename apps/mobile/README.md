# Clarvy V5 Mobile (`@openclaude/mobile`)

`apps/mobile` 是 V5 单主干多端统一架构下的 **移动端 Capacitor 一期壳**（对应 `OCV5-1169`）。

## 架构定位

- **一期（Capacitor 原生壳）**：包裹 `packages/web-react/dist` 产物，通过插件桥接口注入 5 个移动端宿主适配器（零第三方原生 SDK 强依赖，纯 Node 可单测），接入 V5 后端原生认证通道（OAuth2 PKCE + `openclaude://auth/callback` + `X-OpenClaude-Client-Mode: native`）。
- **二期（React Native 演进）**：保持相同 `packages/client-core` 适配器契约与多实例 `(profileId, origin, userId)` 隔离语义，仅替换原生视图层与 SQLite 存储适配器。

## 宿主适配器清单（`src/adapters/`）

| 适配器 | 职责 |
|---|---|
| `mobileAuthCredential.mjs` | iOS Keychain / Android Keystore 桥接，使用不可碰撞的长度前缀 `(profileId, origin, userId)` 键隔离多实例刷新令牌 |
| `mobileRuntimeEnv.mjs` | 移动端运行环境探针（前后台/网络态）+ System Browser PKCE 拉起 + `openclaude://auth/callback` Deep Link 强校验路由 |
| `mobileKeyValueStorage.mjs` | Capacitor Preferences 键值存储适配（带命名空间前缀） |
| `mobileRefreshLock.mjs` | 单进程按 `profileId` 串行的刷新令牌轮换互斥锁 |
| `mobileCrossTabSync.mjs` | 移动端单视图 Noop 跨标签页同步适配器 |

## 本地验证

```bash
cd apps/mobile
npm test
npm run check
```

## 独立发布 Tag 轨

移动端发布由独立 Tag 前缀 `mobile-v*` 触发 `.github/workflows/v5-mobile.yml`，与后端（`server-v*`）及桌面端（`desktop-v*`）完全解耦。
