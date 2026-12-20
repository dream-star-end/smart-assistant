import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { createLoginDriver, installLocalRequests, newLocalScope, prepareLocalIdentity, projectRoot, readLocalAccount } from './nativeLocal.mjs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  BaseWindow,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  WebContentsView,
  app,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  protocol,
  safeStorage,
  desktopCapturer,
  screen,
  session,
  shell,
  utilityProcess,
} from 'electron'

import { createPilotController } from './pilot/controller.mjs'
import { attachProductContextMenu } from './context-menu.mjs'
import { nativeWindowOptions } from './desktop-chrome.mjs'
import {
  applyNavigationEnabled,
  buildApplicationMenuTemplate,
  buildMoreMenuTemplate,
} from './desktop-menu.mjs'
import {
  canNotifyDownloadComplete,
  createDownloadCompletedNotification,
  retainNotification,
  shouldReleaseNotificationOnClose,
} from './download-notify.mjs'
import { installTarget } from './install-target.mjs'
import { DEFAULT_DESKTOP_SETTINGS, DesktopSettingsStore, installTargetPatch } from './desktop-settings.mjs'
import {
  createDesktopTray,
  hideWindowForTray,
  loadTrayIcon,
  shouldHideInsteadOfClose,
} from './desktop-tray.mjs'
import {
  OPENCLAUDE_PROTOCOL,
  createOpenUrlQueue,
  dispatchOpenClaudeDeepLink,
  findOpenClaudeUrlInArgv,
} from './desktop-protocol.mjs'
import { DownloadRegistry, taskbarProgressState } from './download-registry.mjs'
import { fetchClientBootstrap } from './clientBootstrap.mjs'
import {
  createEnrollmentController,
  enrollPlatformName,
  LOCAL_HOST_PARTITION,
  LOCAL_HOST_URL,
  registerLocalHostProtocol,
} from './enroll.mjs'
import {
  createMemoryIdentityStore,
  createSafeStorageIdentityStore,
  resolveIdentityDirectory,
  localProfileDirectory,
} from './identity.mjs'
import {
  createHostSupervisor,
  loadDesktopHostConfig,
  readDesktopHostConfigFromEnv,
  DEFAULT_HOST_ENTRY,
} from './hostSupervisor.mjs'
import {
  BOOTSTRAP_PIN_CHANGED_MESSAGE,
  publicOriginFromProductUrl,
} from './desktopBootstrap.mjs'
import { runLocalHostSmoke } from './localHostSmoke.mjs'
import { createSmokeRunner } from './smokeRunner.mjs'
import { createHostLogger, resolveLogsDirectory } from './host/log.mjs'
import {
  APPROVAL_PENDING_CHANNEL,
  createPendingApprovalStore,
} from './approvalWindow.mjs'
import { snapshotWorkspace } from './host/workspace/snapshot.mjs'
import { createWorkspaceStore } from './host/workspace/workspaces.mjs'
import { createLocalModeController, createLocalRouteIntent } from './localMode.mjs'
import { createPowerEventBridge } from './powerEvents.mjs'
import {
  IPC_CHANNELS,
  LOCAL_STATUS_CHANNEL,
  SHELL_INVOKE_CHANNELS,
  createLocalHostIpcHandler,
  isTrustedShellEvent,
  parseShellCommand,
  parseUpdateAction,
} from './ipc-contract.mjs'
import { permissionDecision } from './permission-adapter.mjs'
import {
  clearNativeProfileSession,
  createSessionCookieFetch,
  establishNativeWebSession,
  exchangeNativeOAuthCode,
  resolveActiveProductAccessToken,
} from './productAccessToken.mjs'
import {
  AuthFlowRegistry,
  bindProfileCredentialCleanup,
  createMemorySecureStore,
  createNativeAuthController,
  createSafeStorageSecureStore,
  profilePartition,
  resolveProductPartition,
  secureRefreshTokenKey,
} from './profileRegistry.mjs'
import {
  PRODUCT_PARTITION,
  SMOKE_PRODUCT_PARTITION,
  closeWebContentsView,
  createProductView,
  productWebPreferences,
} from './product-view.mjs'
import {
  PINNED_APP_ORIGIN,
  ProfileOriginRegistry,
  classifyDesktopShellTrigger,
  classifyDownload,
  classifyTopLevelNavigation,
  classifyWindowOpen,
  defaultProfileOriginRegistry,
  downloadRisk,
  isOAuthFinalLanding,
  isOAuthReturn,
  isPinnedOrigin,
  openSafeExternalUrl,
  resolveStartUrl,
  sanitizeWindowsFilename,
  validateProfileOrigin,
} from './security-policy.mjs'
import {
  canFocusProduct,
  canOpenDownloads,
  canOpenMoreMenu,
  canOpenSettings,
  normalizeShellMode,
  shellModeAfterDownloadsClose,
  shellModeAfterSettingsClose,
  shouldShowProduct,
} from './shell-mode.mjs'
import { checkForDesktopUpdate } from './updateChecker.mjs'
import { createUpdateDownloader } from './updateDownloader.mjs'
import {
  SHELL_ORIGIN,
  SHELL_URL,
  SMOKE_PRODUCT_ROUTE_URL,
  SMOKE_PRODUCT_URL,
  registerShellProtocol,
  registerShellScheme,
} from './shell-protocol.mjs'
import {
  clickElementWithInput,
  sendKeyWithInput,
  waitForCondition,
  waitForViewLayout,
  waitForWebContentsEvent,
} from './smoke-harness.mjs'
import { calculateViewBounds } from './window-layout.mjs'
import {
  DEFAULT_WINDOW_STATE,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  WindowStateStore,
  fitAuxiliaryWindowBounds,
  recoverWindowToWorkAreas,
} from './window-state.mjs'
import {
  applyWindowsAppearance,
  handleDesktopShortcut,
  installJumpList,
  parseLaunchIntent,
} from './windows-integration.mjs'

const APP_ID = 'chat.claudeai.clarvy'
const APP_NAME = 'Clarvy'
const SHELL_PARTITION = 'openclaude-v5-shell-v1'
const SMOKE_TIMEOUT_MS = 40_000
// limit-registered: desktop.auth.native_web_session_max_attempts
const NATIVE_WEB_SESSION_MAX_ATTEMPTS = 2
const ZOOM_MIN = 0.5
const ZOOM_MAX = 3
const ZOOM_STEP = 0.1
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SHELL_PRELOAD_PATH = path.join(__dirname, 'shell-preload.cjs')
const LOCAL_PRELOAD_PATH = path.join(__dirname, 'local-preload.cjs')
const smokeTest = process.argv.includes('--smoke-test')
const smokeLocalHost = process.argv.includes('--smoke-local-host')

registerShellScheme(protocol)
app.enableSandbox()
app.setName(APP_NAME)
if (process.platform === 'win32') app.setAppUserModelId(APP_ID)
if (!smokeTest && app.isPackaged) app.setAsDefaultProtocolClient(OPENCLAUDE_PROTOCOL)

let mainWindow = null
let shellView = null
let productView = null
let productWebContents = null
let authWindow = null
let shellReady = false
let activeStartUrl = null
let shellMode = 'toolbar'
let windowStateStore = null
let detachWindowState = null
let removeWindowListeners = null
let creatingMainWindow = null
let smokeMenuOpenCount = 0
let applicationMenu = null
let desktopSettingsStore = null
let profilesReady = false
let pendingLaunchLink = null
let desktopTrayApi = null
let pilot = null
let isQuitting = false
let pendingDeepLinkTarget = null
let localHostWindow = null
let localHostWindowLoaded = false
let enrollmentController = null
let localHostIpcHandler = null
let workspaceStore = null
let desktopBootstrapState = null
let clientBootstrapState = null
let latestUpdateState = null
let updateCheckGeneration = 0
let checkingUpdate = false
let confirmingInstall = false
let startingServices = null
let updateDownloader = null
let lastNotifiedReadyFilePath = null
let hostUpdateRequired = false
let lastHostError = null
let lastGatewayState = null
const pendingApprovals = createPendingApprovalStore()
const profileOriginRegistry = defaultProfileOriginRegistry
const authFlowRegistry = new AuthFlowRegistry({ registry: profileOriginRegistry })
const profileMeta = new Map([['prod', { name: '商业版', deployEnv: 'prod' }]])
const lastNativeUserIdByProfile = new Map()
const webSessionFailedExchanges = new WeakMap()
let authSessionGeneration = 0
let profileCredentialStore = null
let nativeAuthController = null
profileOriginRegistry.onUnregister(({ profileId }) => {
  lastNativeUserIdByProfile.delete(profileId)
})

function activeProductPartition() {
  return resolveProductPartition(profileOriginRegistry, PRODUCT_PARTITION)
}

function partitionForProfile(profileId, instanceUid) {
  return profileId === 'prod' ? PRODUCT_PARTITION : profilePartition(profileId, instanceUid)
}

function activePublicOrigin() {
  if (!app.isPackaged && process.env.OPENCLAUDE_DESKTOP_DEV_URL) {
    return publicOriginFromProductUrl(process.env.OPENCLAUDE_DESKTOP_DEV_URL, {
      isPackaged: false,
    })
  }
  return profileOriginRegistry.activeOrigin || PINNED_APP_ORIGIN
}

function describeProfile(entry) {
  if (!entry) return null
  const meta = profileMeta.get(entry.id)
  return {
    id: entry.id,
    name: meta?.name || (entry.id === 'prod' ? '商业版' : entry.id),
    origin: entry.origin,
    deployEnv: meta?.deployEnv || (entry.id === 'prod' ? 'prod' : 'custom'),
    builtin: entry.builtin === true,
    active: entry.active === true,
  }
}

function listProfilesForShell() {
  return profileOriginRegistry.list().map(describeProfile).filter(Boolean)
}

function activeProfileForShell() {
  return describeProfile(profileOriginRegistry.getProfile(profileOriginRegistry.activeProfileId)) || {
    id: 'prod',
    name: '商业版',
    origin: PINNED_APP_ORIGIN,
    deployEnv: 'prod',
    builtin: true,
    active: true,
  }
}

export function applyAutoLaunchSetting(
  enabled,
  { appImpl = app, isPackaged = app.isPackaged } = {},
) {
  if (isPackaged !== true || typeof appImpl?.setLoginItemSettings !== 'function') {
    return { applied: false, enabled: enabled === true }
  }
  try {
    appImpl.setLoginItemSettings({ openAtLogin: enabled === true })
    return { applied: true, enabled: enabled === true }
  } catch (error) {
    console.warn('[windows] setLoginItemSettings failed:', error instanceof Error ? error.message : error)
    return { applied: false, enabled: enabled === true }
  }
}

async function restorePersistedProfiles() {
  if (!desktopSettingsStore) return
  const persistedBindings = desktopSettingsStore.profileBindings
  if (persistedBindings.length > 0) {
    try {
      profileOriginRegistry.loadPersistedBindings(persistedBindings)
    } catch (error) {
      console.warn(
        '[windows] persisted profile bindings rejected:',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  let needsSync = false
  const updatedProfiles = []
  for (const entry of desktopSettingsStore.customProfiles) {
    try {
      const canonical = profileOriginRegistry.register(entry.id, entry.origin, {
        instanceUid: entry.instanceUid,
        restore: Boolean(entry.instanceUid),
      })
      const assignedUid = profileOriginRegistry.instanceUidOf(entry.id)
      profileMeta.set(entry.id, {
        name: entry.name || entry.id,
        deployEnv: entry.deployEnv || 'custom',
      })
      if (assignedUid !== entry.instanceUid || canonical !== entry.origin) {
        needsSync = true
      }
      updatedProfiles.push({
        ...entry,
        origin: canonical,
        instanceUid: assignedUid,
      })
    } catch (error) {
      needsSync = true
      console.warn(
        '[windows] skipped persisted custom profile:',
        entry.id,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  const desiredActiveId = desktopSettingsStore.activeProfileId
  if (profileOriginRegistry.hasProfile(desiredActiveId)) {
    profileOriginRegistry.setActive(desiredActiveId)
  } else if (installTarget.edition === 'personal') {
    throw new Error('Cannot restore the selected desktop profile')
  } else {
    profileOriginRegistry.setActive('prod')
    needsSync = true
  }

  if (needsSync) {
    await desktopSettingsStore.update({
      customProfiles: updatedProfiles,
      activeProfileId: profileOriginRegistry.activeProfileId,
      profileBindings: profileOriginRegistry.exportPersistedBindings(),
    })
  }
}

function ensureProfileCredentialStore() {
  if (profileCredentialStore) return profileCredentialStore
  try {
    if (typeof safeStorage?.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
      profileCredentialStore = createSafeStorageSecureStore({
        directory: resolveIdentityDirectory({
          userDataPath: app.getPath('userData'),
          env: process.env,
        }),
        safeStorage,
      })
      bindProfileCredentialCleanup(profileOriginRegistry, profileCredentialStore)
      return profileCredentialStore
    }
  } catch (error) {
    console.warn(
      '[windows] profile credential DPAPI unavailable:',
      error instanceof Error ? error.message : error,
    )
  }
  profileCredentialStore = createMemorySecureStore()
  bindProfileCredentialCleanup(profileOriginRegistry, profileCredentialStore)
  return profileCredentialStore
}

function sanitizeNativeAuthErrorCode(raw) {
  if (typeof raw !== 'string') return 'auth-failed'
  const trimmed = raw.trim().toLowerCase()
  return /^[a-z0-9._-]{1,64}$/.test(trimmed) ? trimmed : 'auth-failed'
}

function notifyNativeAuthFailed(reason = 'auth-failed') {
  const page = productWebContents
  const origin = activePublicOrigin()
  if (!page || page.isDestroyed() || !isPinnedOrigin(page.getURL(), origin)) return
  const code = sanitizeNativeAuthErrorCode(reason)
  void page
    .executeJavaScript(
      `window.dispatchEvent(new CustomEvent('clarvy:native-auth-failed', { detail: { code: ${JSON.stringify(code)} } }))`,
    )
    .catch(() => {
      // Best-effort non-privileged reset signal for DesktopAuthScreen.
    })
}

function notifyDesktopUpdateState() {
  const page = productWebContents
  const upd = latestUpdateState
  const origin = activePublicOrigin()
  if (!upd || upd.origin !== origin) return
  if (!page || page.isDestroyed() || !isPinnedOrigin(page.getURL(), origin)) return
  const detail = {
    canDownloadInApp: upd.canDownloadInApp === true,
    externalOnly: upd.externalOnly === true,
    releasePageUrl: typeof upd.releasePageUrl === 'string' ? upd.releasePageUrl : null,
  }
  void page
    .executeJavaScript(
      `window.dispatchEvent(new CustomEvent('clarvy:desktop-update-state', { detail: ${JSON.stringify(detail)} }))`,
    )
    .catch(() => {
      // Best-effort non-privileged update capability hint for DesktopCurrentClientCard.
    })
}

function closeAuxiliaryWindows({ includeLocalHost = true } = {}) {
  if (authWindow && !authWindow.isDestroyed()) {
    authWindow.close()
  }
  authWindow = null
  for (const viewer of [...viewerWindows]) {
    if (!viewer.isDestroyed()) viewer.close()
  }
  viewerWindows.clear()
  if (includeLocalHost && isAlive(localHostWindow)) {
    localHostWindow.destroy()
    localHostWindow = null
    localHostWindowLoaded = false
  }
}

function ensureNativeAuthController() {
  if (nativeAuthController) return nativeAuthController
  nativeAuthController = createNativeAuthController({
    registry: profileOriginRegistry,
    authFlows: authFlowRegistry,
    secureStore: ensureProfileCredentialStore(),
    exchangeCode: exchangeNativeOAuthCode,
    fetchImpl: (url, init) => net.fetch(url, init),
    openExternal: (url) => openExternal(url, { allowMailto: false }),
    onFocusWindow: () => showMainWindow(),
    onSessionAccessToken: async (exchanged) => {
      if (exchanged?.profileId && exchanged?.userId) {
        const userId = String(exchanged.userId)
        const prevUserId = lastNativeUserIdByProfile.get(exchanged.profileId)
        lastNativeUserIdByProfile.set(exchanged.profileId, userId)
        if (prevUserId && prevUserId !== userId) {
          authSessionGeneration += 1
        }
        await clearProfileNativeAuth(exchanged.profileId, { excludeUserId: userId })
      }
      // Establish embedded WebView HttpOnly session via POST /api/auth/native/web-session
      // (with automatic 404 fallback to legacy POST /api/auth/session) without rotating native RT.
      let webSessionOk = false
      let webSessionFailure = 'web-session-failed'
      try {
        const targetPartition = partitionForProfile(exchanged.profileId, exchanged.instanceUid)
        const targetSession = session.fromPartition(targetPartition)
        const sessionFetch = createSessionCookieFetch(targetSession)
        let refreshToken = ''
        try {
          const key = secureRefreshTokenKey(
            exchanged.profileId,
            exchanged.userId,
            exchanged.instanceUid,
            exchanged.origin,
          )
          refreshToken = (await ensureProfileCredentialStore().get(key)) || ''
        } catch {
          // Safe storage lookup failed; proceed so establishNativeWebSession reports explicit failure.
          refreshToken = ''
        }
        let lastResult = null
        for (let attempt = 0; attempt < NATIVE_WEB_SESSION_MAX_ATTEMPTS; attempt += 1) {
          try {
            lastResult = await establishNativeWebSession({
              origin: exchanged.origin,
              accessToken: exchanged.accessToken,
              refreshToken,
              fetchImpl: sessionFetch,
            })
            if (lastResult?.ok === true) {
              webSessionOk = true
              break
            }
            const status = typeof lastResult?.status === 'number' ? lastResult.status : 0
            const retryable = status === 429 || status >= 500
            if (!retryable) break
          } catch (error) {
            lastResult = {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            }
          }
        }
        if (!webSessionOk) {
          console.warn(
            '[windows] native web-session establishment failed:',
            lastResult?.status || lastResult?.error || 'unknown',
          )
          ensureAppLogger().warn('native_web_session_failed', {
            profileId: exchanged.profileId,
            status: lastResult?.status ?? null,
            error: lastResult?.error ?? null,
          })
        }
      } catch (error) {
        console.warn(
          '[windows] native session injection warning:',
          error instanceof Error ? error.message : String(error),
        )
      }
      if (!webSessionOk && exchanged && typeof exchanged === 'object') {
        webSessionFailedExchanges.set(exchanged, webSessionFailure)
      }
      if (
        hostSupervisor &&
        profileOriginRegistry.activeProfileId === exchanged.profileId &&
        (!localLogin.current || localLogin.current.user === String(exchanged.userId))
      ) {
        hostSupervisor.setConfig({
          publicOrigin: exchanged.origin,
          runtimeManifestToken: exchanged.accessToken,
        })
      }
    },
    onLinkComplete: (exchanged) => {
      console.info('[windows] native oauth link complete:', exchanged.linked, 'profile:', exchanged.profileId)
    },
    onAuthError: (err) => {
      const code = err?.error || (err?.status ? `http-${err.status}` : 'auth-failed')
      console.warn('[windows] native oauth exchange failed:', code)
      notifyNativeAuthFailed(code)
      showMainWindow()
    },
    onNavigate: (landing, exchanged) => {
      if (exchanged && webSessionFailedExchanges.has(exchanged)) {
        const reason = webSessionFailedExchanges.get(exchanged)
        webSessionFailedExchanges.delete(exchanged)
        notifyNativeAuthFailed(reason)
        showMainWindow()
        return
      }
      const targetUrl =
        exchanged?.kind === 'session' && exchanged?.origin
          ? `${exchanged.origin}/?native_login=1`
          : landing
      if (productWebContents && !productWebContents.isDestroyed()) {
        if (shellMode === 'settings') setShellMode('toolbar', { focusProductOnToolbar: true })
        void loadProductUrl(targetUrl)
        showMainWindow()
      } else {
        pendingDeepLinkTarget = targetUrl
        if (!smokeTest) void ensureNormalMainWindow()
      }
    },
  })
  return nativeAuthController
}

/** Real main-process entry point for initiating native OAuth login (`linuxdo`) or linking (`github`). */
export async function beginNativeOAuthLogin(options = {}) {
  return ensureNativeAuthController().beginNativeOAuthLogin(options)
}

/** Read the in-memory session access_token injected for `profileId` after native login exchange. */
export function getProfileSessionAccessToken(profileId = profileOriginRegistry.activeProfileId) {
  return ensureNativeAuthController().getSessionAccessToken(profileId)
}

function clarvyUserDataPath() {
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.win32.join(process.env.LOCALAPPDATA, 'Clarvy')
  }
  if (process.platform === 'darwin') {
    const resolvedHome = process.env.HOME || os.homedir()
    return path.posix.join(resolvedHome, 'Library', 'Application Support', 'Clarvy')
  }
  try {
    return app.getPath('userData')
  } catch {
    return os.tmpdir()
  }
}

function identityRoot() {
  return resolveIdentityDirectory({ userDataPath: app.getPath('userData'), env: process.env })
}

function localProfileRoot() {
  return localProfileDirectory(identityRoot(), profileOriginRegistry.activeInstanceUid, activePublicOrigin())
}

function localAccountRoot() {
  return path.join(localProfileRoot(), 'accounts', localLogin.current?.user || 'signed-out')
}

let localPhase = 'starting'
let localDeadline = null
let localRetry = null
let restartCount = 0
let localScope = null

function notifyLocalChange() {
  const page = productWebContents
  if (page && !page.isDestroyed() && isPinnedOrigin(page.getURL(), activePublicOrigin())) {
    void page.executeJavaScript("window.dispatchEvent(new Event('clarvy:devices-changed'))").catch(() => {})
  }
  void pushLocalHostStatus()
}

function localStatus(state) {
  if (localPhase === state) return
  localPhase = state
  notifyLocalChange()
}

function clearLocalTimers() {
  clearTimeout(localDeadline)
  clearTimeout(localRetry)
  localRetry = localDeadline = null
}

function connectionWatch(owner) {
  if (localDeadline || !owner || !ensureLocalMode().desired) return
  localStatus('starting')
  localDeadline = setTimeout(() => {
    localDeadline = null
    if (owner !== enrollmentController || !ensureLocalMode().desired) return
    lastHostError = { code: 'LOCAL_TIMEOUT', message: '本机启动超时。请检查连接后重试，未切到云端。' }
    localStatus('failed')
    if (restartCount++ < 1) {
      localRetry = setTimeout(() => {
        if (owner === enrollmentController && ensureLocalMode().desired && localPhase === 'failed') {
          void toggleLocalMode(true, true)
        }
      }, 3000)
    } else {
      void stopLocalAgentHost()
    }
  }, 30000)
}

function clearProfileNativeAuth(
  profileId = profileOriginRegistry.activeProfileId,
  { excludeUserId } = {},
) {
  if (excludeUserId === undefined) authSessionGeneration += 1
  return clearNativeProfileSession({
    registry: profileOriginRegistry,
    profileId,
    secureStore: ensureProfileCredentialStore(),
    lastNativeUserIdByProfile,
    nativeAuthController,
    fetchImpl: (url, init) => net.fetch(url, init),
    excludeUserId,
  })
}

async function handleWebLogout(appOrigin) {
  const profileId =
    (typeof appOrigin === 'string' && profileOriginRegistry.profileIdForOrigin(appOrigin)) ||
    profileOriginRegistry.activeProfileId
  const nativeCleanup = clearProfileNativeAuth(profileId)
  await Promise.allSettled([nativeCleanup, localLogin.clear()])
}

async function reconcileNativeUserForProfile(profileId, observedUserId) {
  const normalized =
    typeof observedUserId === 'string' || typeof observedUserId === 'number'
      ? String(observedUserId)
      : ''
  if (!profileId || !normalized) return
  const tracked = lastNativeUserIdByProfile.get(profileId)
  const cached = nativeAuthController?.getSessionAccessToken(profileId)?.userId
  if (
    (tracked !== undefined && String(tracked) !== normalized) ||
    (cached !== undefined && String(cached) !== normalized)
  ) {
    authSessionGeneration += 1
  }
  await clearProfileNativeAuth(profileId, { excludeUserId: normalized })
}

async function resetLocalAccount() {
  pilot?.close()
  clearLocalTimers()
  restartCount = 0
  localScope = null
  localPhase = 'starting'
  localHostIpcHandler = null
  enrollmentController = null
  workspaceStore = appIdentityStore = null
  lastHostError = null
  if (isAlive(localHostWindow)) localHostWindow.destroy()
  ensureLocalMode().disableLocal('account-change')
  await stopLocalAgentHost()
}

const localLogin = createLoginDriver({
  read: async (auth) => {
    const profileId = profileOriginRegistry.activeProfileId
    const origin = activePublicOrigin()
    const account = await readLocalAccount(origin, auth)
    if (profileOriginRegistry.activeProfileId === profileId && activePublicOrigin() === origin) {
      await reconcileNativeUserForProfile(profileId, account.user)
    }
    return account
  },
  reset: resetLocalAccount,
  async activate(account, current, repair) {
    if (startingServices) await startingServices
    if (!current() || isQuitting) return
    const origin = activePublicOrigin()
    const root = localAccountRoot()
    const old = localProfileRoot()
    if (isAlive(localHostWindow)) localHostWindow.destroy()
    workspaceStore = null
    appIdentityStore = createAppIdentityStore(root)
    enrollmentController = null
    const owner = installEnrollment()
    const valid = () => current() && enrollmentController === owner && !isQuitting
    localStatus('starting')
    if (!desktopHostConfig().ready && !desktopBootstrapState?.disabled) await loadDesktopBootstrap()
    if (!valid()) return
    if (!desktopHostConfig().ready || desktopBootstrapState?.disabled || desktopBootstrapState?.pinChanged) {
      throw Object.assign(new Error('unavailable'), { code: 'unavailable' })
    }
    restoringIdentity = true
    let record
    try {
      record = await prepareLocalIdentity({
        origin, auth: account.auth, store: appIdentityStore,
        legacy: [createAppIdentityStore(old), createAppIdentityStore(identityRoot())],
        devices: account.devices, isCurrent: valid, publicName: os.hostname().slice(0, 128), repair,
      })
    } finally {
      if (owner === enrollmentController) restoringIdentity = false
    }
    if (!valid()) return
    lastHostError = null
    account.id = record.deviceId
    workspaceStore = null
    owner.markExistingIdentity(record)
    const saved = account.devices.find(d => d.id === account.id)
    if (!repair && saved?.routing_mode === 'cloud') {
      localStatus('paused')
      return
    }
    const result = await toggleLocalMode(true, true)
    if (valid() && !result.ok) localStatus('failed')
  },
  failure(code) {
    const state = ['revoked', 'limit', 'unavailable'].includes(code) ? code : 'failed'
    lastHostError = { code: 'LOCAL_SETUP', message: code === 'storage' ? '系统安全存储不可用，请先解锁系统钥匙串。'
      : state === 'revoked' ? '这台电脑的授权已撤销，如需恢复请重新授权。'
      : state === 'limit' ? '设备数量已达上限，请在设备管理中移除不再使用的电脑。'
      : '暂时无法启动本机，请检查登录和网络后重试。' }
    installEnrollment()
    localStatus(state)
  },
})

async function openNativeProject() {
  const owner = enrollmentController
  const account = localLogin.current
  if (!account?.id || !owner || profileSwitching) return openLocalHostWindow()
  const picked = await dialog.showOpenDialog(mainWindow, { title: '打开项目文件夹并授权访问', properties: ['openDirectory'] })
  if (picked.canceled || !picked.filePaths[0] || owner !== enrollmentController || account !== localLogin.current) return
  const result = await applyWorkspaceRoot(picked.filePaths[0])
  if (!result.ok && owner === enrollmentController) {
    void dialog.showMessageBox(mainWindow, { type: 'warning', message: '无法打开这个目录，请选择具体的项目文件夹。' })
  }
}

async function changeRemoteAccess() {
  const account = localLogin.current
  if (!account?.id || localPhase !== 'ready') return openLocalHostWindow()
  const enable = !account.remote
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning', title: '跨设备访问',
    message: enable ? '允许同账号的其他设备使用这台电脑？' : '停止其他设备访问这台电脑？',
    detail: enable ? '其他设备将可以在已授权的项目目录中执行任务。仅本次登录有效，切换会重启本机服务。' : '切换会断开现有本机连接，恢复为仅限本机。',
    buttons: ['取消', enable ? '允许本次访问' : '停止访问'], defaultId: 0, cancelId: 0,
  })
  if (response !== 1 || account !== localLogin.current || localAction || profileSwitching) return
  if (!enable) await stopLocalAgentHost()
  if (account !== localLogin.current) return
  account.remote = enable
  const result = await toggleLocalMode(true, true)
  if (!result.ok && account === localLogin.current) {
    account.remote = false
    localStatus('failed')
  }
}

function ensureWorkspaceStore() {
  if (workspaceStore) return workspaceStore
  workspaceStore = createWorkspaceStore({
    filePath: path.join(localAccountRoot(), localLogin.current?.id || 'pending', 'workspaces.json'),
    platform: process.platform,
    env: process.env,
    userDataPath: clarvyUserDataPath(),
  })
  return workspaceStore
}

async function applyWorkspaceRoot(rootPath) {
  if (!localLogin.current?.id || profileSwitching || localAction) return { ok: false, error: 'login-required' }
  const store = ensureWorkspaceStore()
  const project = await projectRoot(rootPath, {
    home: app.getPath('home'), protectedRoots: [identityRoot(), app.getPath('userData')],
  })
  if (!project || store !== workspaceStore) return { ok: false, error: '请选择具体的项目文件夹。' }
  const result = await store.setWorkspace(project)
  if (store !== workspaceStore) return { ok: false, error: 'profile-changed' }
  if (result.ok) {
    if (!hostSupervisor) {
      if (localPhase !== 'paused') await toggleLocalMode(true, true)
    } else {
      connectionWatch(enrollmentController)
      hostSupervisor.setWorkspace?.(result.roots || [])
    }
    if (result.path) {
      void snapshotWorkspace(result.path).then((snap) => {
        if (snap.warning) console.warn('[windows] git snapshot:', snap.warning)
      })
    }
    void pushLocalHostStatus()
  }
  return result
}

async function removeWorkspaceRoot(rootPath) {
  if (typeof rootPath !== 'string' || rootPath.trim().length === 0) {
    return { ok: false, error: 'invalid-path' }
  }
  const store = ensureWorkspaceStore()
  const current = await store.getRoots()
  const needle = rootPath.trim().toLowerCase()
  const nextRoots = current.filter((entry) => entry.trim().toLowerCase() !== needle)
  const target = store.filePath
  const temporaryPath = `${target}.tmp-${process.pid}-${Date.now()}`
  const body = `${JSON.stringify({ version: 1, roots: nextRoots }, null, 2)}\n`
  await mkdir(path.dirname(target), { recursive: true })
  try {
    await writeFile(temporaryPath, body, { encoding: 'utf8', mode: 0o600 })
    await rename(temporaryPath, target)
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {})
    throw error
  }
  if (store !== workspaceStore) return { ok: false, error: 'profile-changed' }
  workspaceStore = null
  ensureWorkspaceStore()
  if (nextRoots.length === 0 && localPhase !== 'paused') {
    await stopLocalAgentHost()
    localStatus('folder')
  } else hostSupervisor?.setWorkspace?.(nextRoots)
  void pushLocalHostStatus()
  return { ok: true, roots: nextRoots, removed: rootPath }
}
let appIdentityStore = null
let hostSupervisor = null
let profileSwitching = false
let restoringIdentity = false
const localRouteIntent = createLocalRouteIntent()
let routingError = false
let tunnelState = 'offline'
let hostStopStarted = false
let appLogger = null
let localModeController = null
let powerBridge = null

function ensureAppLogger() {
  if (appLogger) return appLogger
  try {
    appLogger = createHostLogger({
      directory: resolveLogsDirectory({
        env: process.env,
        platform: process.platform,
        userDataPath: clarvyUserDataPath(),
      }),
    })
  } catch {
    appLogger = { info() {}, warn() {}, error() {}, debug() {} }
  }
  return appLogger
}

function ensureLocalMode() {
  if (localModeController) return localModeController
  localModeController = createLocalModeController({
    audit: (entry) => ensureAppLogger().info('local_mode', entry),
    onChange: () => desktopTrayApi?.rebuild(),
  })
  return localModeController
}
const liveNotifications = new Set()

const viewerWindows = new Set()
const configuredProductSessions = new WeakSet()
const configuredShellSessions = new WeakSet()
const protocolSessions = new WeakSet()
const downloads = new DownloadRegistry()
const activeDownloadProgress = new Map()
const productState = {
  loading: false,
  network: 'unknown',
  error: null,
}

function isAlive(value) {
  return Boolean(value && !value.isDestroyed())
}

function originOf(value) {
  try {
    return new URL(value).origin
  } catch {
    return ''
  }
}

function shellWebPreferences() {
  return {
    partition: SHELL_PARTITION,
    preload: SHELL_PRELOAD_PATH,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    plugins: false,
    experimentalFeatures: false,
    enableWebSQL: false,
    navigateOnDragDrop: false,
    safeDialogs: true,
    safeDialogsMessage: '此页面正在尝试创建更多对话框。',
    devTools: !app.isPackaged,
  }
}

function ensureShellProtocol(desktopSession) {
  if (protocolSessions.has(desktopSession)) return
  registerShellProtocol(desktopSession.protocol)
  protocolSessions.add(desktopSession)
}

function configureShellSession(desktopSession) {
  if (configuredShellSessions.has(desktopSession)) return
  desktopSession.setPermissionCheckHandler(() => false)
  desktopSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false)
  })
  desktopSession.setDevicePermissionHandler(() => false)
  desktopSession.setDisplayMediaRequestHandler((_request, callback) => callback({}))
  configuredShellSessions.add(desktopSession)
}

function installWebContentsHardening(webContents) {
  webContents.on('will-attach-webview', (event) => event.preventDefault())
  webContents.on('select-bluetooth-device', (event, _devices, callback) => {
    event.preventDefault()
    callback('')
  })
}

function installShellHardening(webContents) {
  installWebContentsHardening(webContents)
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  webContents.on('will-navigate', (event, targetUrl) => {
    if (targetUrl !== SHELL_URL) event.preventDefault()
  })
  webContents.on('will-redirect', (event, targetUrl, _isInPlace, isMainFrame) => {
    if (isMainFrame && targetUrl !== SHELL_URL) event.preventDefault()
  })
}

function showMessage(owner, options) {
  if (isAlive(owner)) return dialog.showMessageBox(owner, options)
  return dialog.showMessageBox(options)
}

function showMessageSync(owner, options) {
  if (isAlive(owner)) return dialog.showMessageBoxSync(owner, options)
  return dialog.showMessageBoxSync(options)
}

function openExternal(
  targetUrl,
  { allowMailto = true, allowLoopbackHttp = !app.isPackaged } = {},
) {
  return openSafeExternalUrl(targetUrl, {
    allowMailto,
    allowLoopbackHttp,
    onBlocked: (blocked) => {
      const scheme =
        typeof blocked === 'string'
          ? (/^([a-zA-Z][a-zA-Z0-9+.-]*:)/.exec(blocked.trim())?.[1] ?? 'invalid')
          : typeof blocked
      console.warn('[windows] blocked unsafe external url:', scheme)
    },
    open: (safeUrl) => {
      void shell.openExternal(safeUrl, { activate: true }).catch(() => {
        void showMessage(mainWindow, {
          type: 'error',
          title: APP_NAME,
          message: '无法打开外部链接',
          detail: '请确认系统已配置可用的默认浏览器或邮件应用。',
        })
      })
    },
  })
}

function handleDesktopShellTrigger(trigger) {
  if (!trigger || typeof trigger.action !== 'string') return false
  switch (trigger.action) {
    case 'browser-login':
      void beginNativeOAuthLogin({ provider: 'browser', openBrowser: true })
        .then((result) => {
          if (result && result.ok === false) {
            console.warn(
              '[windows] browser login trigger returned error:',
              result.error || result.status,
            )
            notifyNativeAuthFailed(result.error || 'browser-login-failed')
          }
        })
        .catch((error) => {
          console.warn(
            '[windows] browser login trigger failed:',
            error instanceof Error ? error.message : String(error),
          )
          notifyNativeAuthFailed('browser-login-failed')
        })
      return true
    case 'open-settings':
      return openSettingsPanel()
    case 'open-project':
      void openNativeProject()
      return true
    case 'open-local-host':
      openLocalHostWindow()
      return true
    case 'check-update':
      void checkUpdatesQuietly({ openSettingsOnFinish: true })
      return true
    case 'open-in-browser':
      if (typeof trigger.targetUrl === 'string' && trigger.targetUrl.length > 0) {
        return openExternal(trigger.targetUrl, { allowMailto: false })
      }
      return false
    default:
      return false
  }
}

function installWindowOpenPolicy(webContents, windowKind, appOrigin) {
  webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    const currentUrl = webContents.getURL()
    const trigger = classifyDesktopShellTrigger({
      windowKind,
      currentUrl,
      targetUrl,
      appOrigin,
    })
    if (trigger) {
      handleDesktopShellTrigger(trigger)
      return { action: 'deny' }
    }

    const action = classifyWindowOpen({
      windowKind,
      currentUrl,
      targetUrl,
      appOrigin,
    })

    if (action === 'blob-view') createBlobViewer(targetUrl, appOrigin)
    if (action === 'external') openExternal(targetUrl)
    return { action: 'deny' }
  })
}

function installAuxiliaryWindowRecovery(window) {
  const recover = () => recoverWindowToWorkAreas(window, screen.getAllDisplays())
  for (const eventName of ['display-added', 'display-removed', 'display-metrics-changed']) {
    screen.on(eventName, recover)
  }
  window.once('closed', () => {
    for (const eventName of ['display-added', 'display-removed', 'display-metrics-changed']) {
      screen.removeListener(eventName, recover)
    }
  })
}

function createBlobViewer(targetUrl, appOrigin) {
  if (!isAlive(mainWindow)) return

  const viewerBounds = fitAuxiliaryWindowBounds(screen.getDisplayMatching(mainWindow.getBounds()), {
    width: 1040,
    height: 760,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
  })

  const viewer = new BrowserWindow({
    parent: mainWindow,
    ...viewerBounds,
    show: false,
    autoHideMenuBar: true,
    title: `${APP_NAME} - 预览`,
    backgroundColor: '#0c0c11',
    webPreferences: productWebPreferences({
      partition: activeProductPartition(),
      devTools: !app.isPackaged,
    }),
  })
  viewerWindows.add(viewer)
  installAuxiliaryWindowRecovery(viewer)
  installWebContentsHardening(viewer.webContents)
  installWindowOpenPolicy(viewer.webContents, 'viewer', appOrigin)
  viewer.webContents.on('page-title-updated', (event) => event.preventDefault())

  viewer.webContents.on('will-navigate', (event, navigationUrl) => {
    event.preventDefault()
    const action = classifyWindowOpen({
      windowKind: 'viewer',
      currentUrl: viewer.webContents.getURL(),
      targetUrl: navigationUrl,
      appOrigin,
    })
    if (action === 'external') openExternal(navigationUrl)
  })
  viewer.once('ready-to-show', () => viewer.show())
  viewer.once('closed', () => viewerWindows.delete(viewer))
  void viewer.loadURL(targetUrl).catch(() => {
    if (!viewer.isDestroyed()) viewer.destroy()
  })
}

function handleNavigation(webContents, windowKind, targetUrl, event, appOrigin) {
  const action = classifyTopLevelNavigation({
    windowKind,
    currentUrl: webContents.getURL(),
    targetUrl,
    appOrigin,
  })

  if (action === 'allow' || action === 'oauth-return' || action === 'oauth-final') return action

  event.preventDefault()
  if (action === 'oauth') openOAuthWindow(targetUrl, appOrigin)
  if (action === 'external') openExternal(targetUrl)
  return action
}

function installNavigationPolicy(webContents, windowKind, appOrigin) {
  webContents.on('will-navigate', (event, targetUrl) => {
    handleNavigation(webContents, windowKind, targetUrl, event, appOrigin)
  })
  webContents.on('will-redirect', (event, targetUrl, _isInPlace, isMainFrame) => {
    if (isMainFrame) handleNavigation(webContents, windowKind, targetUrl, event, appOrigin)
  })
}

function openOAuthWindow(authorizeUrl, appOrigin) {
  if (!isAlive(mainWindow)) return
  if (authWindow && !authWindow.isDestroyed()) {
    authWindow.focus()
    return
  }

  let callbackSeen = false
  let completed = false
  const oauthBounds = fitAuxiliaryWindowBounds(screen.getDisplayMatching(mainWindow.getBounds()), {
    width: 760,
    height: 820,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
  })
  const oauth = new BrowserWindow({
    parent: mainWindow,
    ...oauthBounds,
    show: false,
    autoHideMenuBar: true,
    title: `${APP_NAME} - 安全授权`,
    backgroundColor: '#0c0c11',
    webPreferences: productWebPreferences({
      partition: activeProductPartition(),
      devTools: !app.isPackaged,
    }),
  })
  authWindow = oauth
  installAuxiliaryWindowRecovery(oauth)
  installWebContentsHardening(oauth.webContents)
  installNavigationPolicy(oauth.webContents, 'auth', appOrigin)
  installWindowOpenPolicy(oauth.webContents, 'auth', appOrigin)

  oauth.webContents.on('did-start-navigation', (_event, targetUrl, _isInPlace, isMainFrame) => {
    if (isMainFrame && isOAuthReturn(targetUrl, appOrigin)) callbackSeen = true
  })
  oauth.webContents.on('will-redirect', (_event, targetUrl, _isInPlace, isMainFrame) => {
    if (isMainFrame && isOAuthReturn(targetUrl, appOrigin)) callbackSeen = true
  })
  oauth.webContents.on('page-title-updated', (event) => event.preventDefault())
  oauth.webContents.on('did-navigate', (_event, targetUrl) => {
    try {
      oauth.setTitle(`${APP_NAME} - ${new URL(targetUrl).hostname}`)
    } catch {
      oauth.setTitle(`${APP_NAME} - 安全授权`)
    }

    if (!completed && callbackSeen && isOAuthFinalLanding(targetUrl, appOrigin)) {
      completed = true
      if (appOrigin !== activePublicOrigin()) {
        if (!oauth.isDestroyed()) oauth.close()
        return
      }
      void loadProductUrl(targetUrl).finally(() => {
        if (!oauth.isDestroyed()) oauth.close()
      })
    }
  })
  oauth.once('ready-to-show', () => oauth.show())
  oauth.once('closed', () => {
    if (authWindow === oauth) authWindow = null
  })
  void oauth.loadURL(authorizeUrl).catch(() => {
    if (!oauth.isDestroyed()) oauth.close()
    void showMessage(mainWindow, {
      type: 'error',
      title: APP_NAME,
      message: '无法打开授权页面',
      detail: '请检查网络连接后重试。',
    })
  })
}

function installPermissionPolicy(desktopSession, appOrigin) {
  desktopSession.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details = {}) =>
      permissionDecision({
        webContents,
        mainWebContents: productWebContents,
        permission,
        details,
        appOrigin,
        checkOrigin: requestingOrigin,
      }) === 'allow',
  )
  desktopSession.setPermissionRequestHandler((webContents, permission, callback, details = {}) => {
    callback(
      permissionDecision({
        webContents,
        mainWebContents: productWebContents,
        permission,
        details,
        appOrigin,
      }) === 'allow',
    )
  })
  desktopSession.setDevicePermissionHandler(() => false)
  desktopSession.setDisplayMediaRequestHandler((_request, callback) => callback({}))
}

function isTrustedDownloadContext(webContents, appOrigin) {
  if (!webContents || webContents.isDestroyed()) return false
  if (webContents === productWebContents) return isPinnedOrigin(webContents.getURL(), appOrigin)
  for (const viewer of viewerWindows) {
    if (!viewer.isDestroyed() && viewer.webContents === webContents) {
      return classifyDownload(webContents.getURL(), appOrigin) === 'allow'
    }
  }
  return false
}

function publicDownloads() {
  return downloads.list().map((entry) => ({
    id: entry.id,
    name: entry.fileName,
    state: entry.state,
    progress: entry.totalBytes > 0 ? Math.min(1, entry.receivedBytes / entry.totalBytes) : null,
    canShow: downloads.resolveCompletedPath(entry.id) !== null,
  }))
}

function installDownloadPolicy(desktopSession, appOrigin) {
  desktopSession.on('will-download', (event, item, webContents) => {
    const urlChain = item.getURLChain?.() ?? []
    const candidateUrls = [...urlChain, item.getURL()].filter(Boolean)
    const allowed =
      isTrustedDownloadContext(webContents, appOrigin) &&
      candidateUrls.length > 0 &&
      candidateUrls.every((targetUrl) => classifyDownload(targetUrl, appOrigin) === 'allow')
    if (!allowed) {
      event.preventDefault()
      return
    }

    const owner = BrowserWindow.fromWebContents(webContents) || mainWindow
    const filename = sanitizeWindowsFilename(item.getFilename())
    if (
      downloadRisk(filename) === 'dangerous' &&
      showMessageSync(owner, {
        type: 'warning',
        title: '危险文件类型',
        message: `“${filename}” 可能运行程序或脚本。`,
        detail: '只有在你确认文件来源和用途时才继续。从简不会自动打开它。',
        buttons: ['取消', '仍然下载'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      }) !== 1
    ) {
      event.preventDefault()
      return
    }

    item.setSaveDialogOptions({
      title: '保存从简下载',
      defaultPath: path.join(app.getPath('downloads'), filename),
      buttonLabel: '保存',
    })

    const id = downloads.register({ fileName: filename, totalBytes: item.getTotalBytes() })
    activeDownloadProgress.set(id, {
      state: 'progressing',
      receivedBytes: 0,
      totalBytes: item.getTotalBytes(),
    })
    updateTaskbarProgress()
    pushShellState()
    item.on('updated', (_updateEvent, state) => {
      const receivedBytes = item.getReceivedBytes()
      const totalBytes = item.getTotalBytes()
      downloads.update(id, { receivedBytes, totalBytes })
      activeDownloadProgress.set(id, { state, receivedBytes, totalBytes })
      updateTaskbarProgress()
      pushShellState()
    })
    item.once('done', (_doneEvent, state) => {
      if (state === 'completed') {
        const completed = downloads.complete(id, {
          filePath: item.getSavePath(),
          receivedBytes: item.getReceivedBytes(),
          totalBytes: item.getTotalBytes(),
        })
        if (
          canNotifyDownloadComplete({
            completed,
            windowAlive: isAlive(mainWindow),
            smokeTest,
          })
        ) {
          createDownloadCompletedNotification({
            NotificationImpl: Notification,
            id,
            registry: liveNotifications,
            releaseOnClose: shouldReleaseNotificationOnClose(process.platform),
            onShowDownload: (downloadId) => {
              if (!isAlive(mainWindow)) return
              void showRegisteredDownload(downloadId)
            },
          })
        }
      } else {
        downloads.fail(id, state === 'cancelled' ? 'cancelled' : 'interrupted')
      }
      activeDownloadProgress.delete(id)
      updateTaskbarProgress()
      pushShellState()
    })
  })
}

function updateTaskbarProgress() {
  if (!isAlive(mainWindow)) return
  const progress = taskbarProgressState(activeDownloadProgress.values())
  mainWindow.setProgressBar(progress.value, progress.options)
}

function configureProductSession(desktopSession, appOrigin) {
  if (configuredProductSessions.has(desktopSession)) return
  if (!smokeTest) installLocalRequests(desktopSession, {
    origin: appOrigin,
    current: () => productWebContents,
    observe: auth => { void localLogin.observe(auth) },
    logout: () => { void handleWebLogout(appOrigin) },
    getView: () => ({ state: localPhase, id: localLogin.current?.id, proof: localScope?.proof }),
    onRoutingMode: (change) => { void handleWebRoutingMode(change) },
  })
  installPermissionPolicy(desktopSession, appOrigin)
  installDownloadPolicy(desktopSession, appOrigin)
  configuredProductSessions.add(desktopSession)
}

function navigationSnapshot() {
  if (!productWebContents || productWebContents.isDestroyed()) {
    return { canGoBack: false, canGoForward: false }
  }
  try {
    return {
      canGoBack: productWebContents.navigationHistory.canGoBack(),
      canGoForward: productWebContents.navigationHistory.canGoForward(),
    }
  } catch {
    return { canGoBack: false, canGoForward: false }
  }
}

function shellStateSnapshot() {
  const dark = nativeTheme.shouldUseDarkColors === true
  let zoomFactor = 1
  try {
    if (productWebContents && !productWebContents.isDestroyed()) {
      zoomFactor = productWebContents.getZoomFactor()
    }
  } catch {
    zoomFactor = 1
  }
  return {
    navigation: navigationSnapshot(),
    loading: { active: productState.loading },
    network: productState.network,
    theme: {
      mode: dark ? 'dark' : 'light',
      forcedColors:
        nativeTheme.inForcedColorsMode === true || nativeTheme.shouldUseHighContrastColors === true,
      reduceTransparency: nativeTheme.prefersReducedTransparency === true,
    },
    downloads: publicDownloads(),
    error: productState.error,
    shellMode,
    zoomFactor,
    platform: process.platform,
    appVersion: typeof app.getVersion === 'function' ? app.getVersion() : '0.5.0',
    activeProfile: activeProfileForShell(),
    profiles: listProfilesForShell(),
    settings: {
      autoLaunch: desktopSettingsStore?.autoLaunch === true,
      closeToTray: desktopSettingsStore?.closeToTray === true,
      localModeEnabled: ensureLocalMode().desired,
      localConnected: tunnelState === 'registered' && lastGatewayState?.running === true &&
        !lastGatewayState.degraded && !lastGatewayState.error && !lastHostError,
    },
    update: latestUpdateState,
    checkingUpdate,
    updateDownload: ensureUpdateDownloader().getState(),
  }
}

function pushShellState() {
  refreshApplicationMenuEnabled()
  const shellWebContents = shellView?.webContents
  if (!shellReady || !shellWebContents || shellWebContents.isDestroyed()) return
  shellWebContents.send(IPC_CHANNELS.state, shellStateSnapshot())
}

function layoutViews() {
  if (!isAlive(mainWindow) || !shellView || !productView) return
  const bounds = mainWindow.getContentBounds()
  const layout = calculateViewBounds(bounds, { shellMode })
  productView.setBounds(layout.product)
  shellView.setBounds(layout.shell)
  shellView.setVisible(!shouldShowProduct(shellMode))
}

function setShellMode(nextMode, { focusProductOnToolbar = false } = {}) {
  const normalized = normalizeShellMode(nextMode)
  shellMode = normalized

  if (!shouldShowProduct(normalized)) {
    productView?.setVisible(false)
    layoutViews()
    focusShell()
    pushShellState()
    return
  }

  // Keep this order stable: reveal first, restore geometry second, and focus last.
  productView?.setVisible(true)
  layoutViews()
  if (focusProductOnToolbar) focusProduct()
  pushShellState()
}

function markProductLoading() {
  productState.loading = true
  pushShellState()
}

function markProductReady() {
  productState.loading = false
  productState.network = 'online'
  productState.error = null
  const recoveredFromOffline = shellMode === 'offline'
  setShellMode(recoveredFromOffline ? 'toolbar' : shellMode, {
    focusProductOnToolbar: recoveredFromOffline,
  })
}

function markProductFailed(kind = 'load-failed') {
  productState.loading = false
  productState.network = kind === 'offline' ? 'offline' : 'unknown'
  productState.error = {
    kind,
    message:
      kind === 'offline' ? '网络连接不可用，请检查后重试。' : '产品页面暂时无法加载，请重试。',
  }
  if (shellMode === 'settings') pushShellState()
  else setShellMode('offline')
}

function focusShell() {
  const shellWebContents = shellView?.webContents
  if (!shellWebContents || shellWebContents.isDestroyed()) return false
  shellWebContents.focus()
  return true
}

function focusProduct() {
  if (!canFocusProduct(shellMode) || !productView || productView.getVisible() !== true) return false
  if (!productWebContents || productWebContents.isDestroyed()) return false
  productWebContents.focus()
  return true
}

function focusForShellMode() {
  return canFocusProduct(shellMode) ? focusProduct() : focusShell()
}

function goBack() {
  const history = productWebContents?.navigationHistory
  if (!history?.canGoBack()) return false
  if (!canFocusProduct(shellMode)) focusShell()
  history.goBack()
  focusForShellMode()
  return true
}

function goForward() {
  const history = productWebContents?.navigationHistory
  if (!history?.canGoForward()) return false
  if (!canFocusProduct(shellMode)) focusShell()
  history.goForward()
  focusForShellMode()
  return true
}

function reloadProduct() {
  if (!productWebContents || productWebContents.isDestroyed()) return false
  if (productState.error && productState.loading) return false
  if (!canFocusProduct(shellMode)) focusShell()
  // A failed initial navigation or a crashed view may have no reloadable URL.
  if (productState.error && !isPinnedOrigin(productWebContents.getURL(), activePublicOrigin())) {
    void loadProductUrl(smokeTest ? SMOKE_PRODUCT_URL : activePublicOrigin() + '/')
    return true
  }
  markProductLoading()
  productWebContents.reload()
  focusForShellMode()
  return true
}

function homeProduct() {
  if (!activeStartUrl || !productWebContents || productWebContents.isDestroyed()) return false
  if (!canFocusProduct(shellMode)) focusShell()
  void loadProductUrl(activeStartUrl)
  focusForShellMode()
  return true
}

function setProductZoom(nextFactor) {
  if (!productWebContents || productWebContents.isDestroyed()) return false
  const normalized = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Number(nextFactor.toFixed(2))))
  productWebContents.setZoomFactor(normalized)
  pushShellState()
  focusForShellMode()
  return true
}

function adjustProductZoom(delta) {
  if (!productWebContents || productWebContents.isDestroyed()) return false
  return setProductZoom(productWebContents.getZoomFactor() + delta)
}

function openDownloadsPanel() {
  if (!isAlive(mainWindow)) {
    void ensureNormalMainWindow().then(() => {
      if (isAlive(mainWindow)) openDownloadsPanel()
    })
    return
  }
  showMainWindow()
  executeShellCommand({ type: 'downloads-open' })
}

function openSettingsPanel() {
  if (!isAlive(mainWindow)) {
    void ensureNormalMainWindow().then(() => {
      if (isAlive(mainWindow)) {
        showMainWindow()
        setShellMode('settings')
      }
    })
    return true
  }
  showMainWindow()
  if (canOpenSettings(productState)) setShellMode('settings')
  return true
}

function showAboutDialog() {
  const version = typeof app.getVersion === 'function' ? app.getVersion() : '0.5.0'
  const active = activeProfileForShell()
  void showMessage(mainWindow, {
    type: 'info',
    title: `关于 ${APP_NAME}`,
    message: `从简（${APP_NAME}）桌面端 v${version}`,
    detail: [
      `当前实例：${active.name} (${active.deployEnv})`,
      `实例地址：${active.origin}`,
      `Electron ${process.versions.electron || '-'} · Chrome ${process.versions.chrome || '-'} · Node ${process.versions.node || '-'}`,
    ].join('\n'),
  })
}

async function setAutoLaunchEnabled(enabled) {
  const value = enabled === true
  const previous = desktopSettingsStore?.autoLaunch === true
  if (!applyAutoLaunchSetting(value).applied) return { ok: false, error: 'not-applied' }
  try {
    await desktopSettingsStore?.setAutoLaunch(value)
  } catch (error) {
    applyAutoLaunchSetting(previous)
    throw error
  }
  installApplicationMenu()
  desktopTrayApi?.rebuild()
  pushShellState()
  return { ok: true, autoLaunch: value }
}

async function setCloseToTrayEnabled(enabled) {
  const value = enabled === true
  await desktopSettingsStore?.setCloseToTray(value)
  desktopTrayApi?.rebuild()
  pushShellState()
  return { ok: true, closeToTray: value }
}

function menuActions() {
  return {
    back: goBack,
    forward: goForward,
    reload: reloadProduct,
    home: homeProduct,
    zoomIn: () => adjustProductZoom(ZOOM_STEP),
    zoomOut: () => adjustProductZoom(-ZOOM_STEP),
    zoomReset: () => setProductZoom(1),
    openDownloads: openDownloadsPanel,
    openDownloadsFolder,
    openLocalSettings: () => openLocalHostWindow(),
    openProject: () => void openNativeProject(),
    remoteAccess: () => void changeRemoteAccess(),
    openPilot: pilot ? () => pilot.open() : undefined,
    pilotShortcut: pilot?.registered === true,
    openSettings: () => openSettingsPanel(),
    toggleAutoLaunch: (enabled) => {
      void setAutoLaunchEnabled(enabled)
    },
    checkUpdates: () => {
      void checkUpdatesQuietly({ openSettingsOnFinish: true })
    },
    installUpdate: () => {
      openSettingsPanel()
      void installDownloadedUpdate()
    },
    showAbout: () => showAboutDialog(),
  }
}

function refreshApplicationMenuEnabled() {
  if (!applicationMenu) return
  applyNavigationEnabled(applicationMenu, navigationSnapshot())
}

function installApplicationMenu() {
  applicationMenu = Menu.buildFromTemplate(
    buildApplicationMenuTemplate({
      platform: process.platform,
      actions: menuActions(),
      navigation: navigationSnapshot(),
      settings: { autoLaunch: desktopSettingsStore?.autoLaunch === true },
      update: latestUpdateState,
      updateDownload: updateDownloader?.getState?.() ?? null,
    }),
  )
  Menu.setApplicationMenu(applicationMenu)
}

function desktopActions(source = 'product') {
  return {
    back: goBack,
    forward: goForward,
    // Never focus the hidden local view. Modal panes retain Escape / Tab ownership.
    focusNextPane: source === 'shell' ? focusShell : openMoreMenu,
    ...(source === 'product' ? {
      openDownloads: openDownloadsPanel,
      openProject: () => void openNativeProject(),
      openSettings: openSettingsPanel,
    } : {}),
    reload: reloadProduct,
    zoomIn: () => adjustProductZoom(ZOOM_STEP),
    zoomOut: () => adjustProductZoom(-ZOOM_STEP),
    zoomReset: () => setProductZoom(1),
  }
}

function openMoreMenu() {
  if (!canOpenMoreMenu(shellMode) || !isAlive(mainWindow)) return false
  if (smokeTest) {
    smokeMenuOpenCount += 1
    focusProduct()
    return true
  }

  const menu = Menu.buildFromTemplate(
    buildMoreMenuTemplate({
      platform: process.platform,
      actions: menuActions(),
      navigation: navigationSnapshot(),
      settings: { autoLaunch: desktopSettingsStore?.autoLaunch === true },
      update: latestUpdateState,
      updateDownload: updateDownloader?.getState?.() ?? null,
    }),
  )
  menu.popup({
    window: mainWindow,
    callback: () => focusProduct(),
  })
  return true
}

function openDownloadsFolder() {
  void shell.openPath(app.getPath('downloads')).then((errorMessage) => {
    if (!errorMessage) return
    void showMessage(mainWindow, {
      type: 'error',
      title: APP_NAME,
      message: '无法打开下载文件夹',
      detail: errorMessage,
    })
  })
}

async function showRegisteredDownload(id) {
  const filePath = downloads.resolveCompletedPath(id)
  if (!filePath) return false
  try {
    const metadata = await stat(filePath)
    if (!metadata.isFile()) throw new Error('registered download is no longer a file')
    shell.showItemInFolder(filePath)
    return true
  } catch {
    downloads.fail(id, 'failed')
    pushShellState()
    return false
  }
}

function executeShellCommand(command) {
  switch (command.type) {
    case 'ready':
      pushShellState()
      return true
    case 'back':
      return goBack()
    case 'forward':
      return goForward()
    case 'reload':
      return reloadProduct()
    case 'home':
      return homeProduct()
    case 'open-more-menu':
      return openMoreMenu()
    case 'focus-product':
      return focusProduct()
    case 'downloads-open':
      if (!canOpenDownloads(productState)) return false
      setShellMode('downloads')
      return true
    case 'downloads-close': {
      const nextMode = shellModeAfterDownloadsClose(productState)
      setShellMode(nextMode, { focusProductOnToolbar: nextMode === 'toolbar' })
      return true
    }
    case 'settings-open':
      if (!canOpenSettings(productState)) return false
      setShellMode('settings')
      return true
    case 'settings-close': {
      const nextMode = shellModeAfterSettingsClose(productState)
      setShellMode(nextMode, { focusProductOnToolbar: nextMode === 'toolbar' })
      return true
    }
    case 'open-local-settings':
      openLocalHostWindow()
      return true
    case 'open-downloads-folder':
      openDownloadsFolder()
      return true
    case 'show-download': {
      void showRegisteredDownload(command.id)
      return downloads.resolveCompletedPath(command.id) !== null
    }
    case 'zoom-in':
      return adjustProductZoom(ZOOM_STEP)
    case 'zoom-out':
      return adjustProductZoom(-ZOOM_STEP)
    case 'zoom-reset':
      return setProductZoom(1)
    default:
      return false
  }
}

function onShellCommand(event, payload) {
  const shellWebContents = shellView?.webContents
  if (!shellWebContents || !isTrustedShellEvent(event, shellWebContents, SHELL_ORIGIN)) return
  const command = parseShellCommand(payload)
  if (!command) return
  executeShellCommand(command)
}

function installProductEvents(webContents, { appOrigin, isSmoke }) {
  installWebContentsHardening(webContents)
  installWindowOpenPolicy(webContents, 'main', appOrigin)
  if (!isSmoke) installNavigationPolicy(webContents, 'main', appOrigin)
  attachProductContextMenu(webContents, {
    MenuImpl: Menu,
    clipboardImpl: clipboard,
    isPackaged: app.isPackaged,
    appOrigin,
    getWindow: () => (isAlive(mainWindow) ? mainWindow : undefined),
    openExternal,
  })
  if (!isSmoke) {
    webContents.on('focus', () => {
      if (isAlive(mainWindow) && (mainWindow.isMinimized() || !mainWindow.isVisible())) {
        showMainWindow()
      }
    })
  }

  const current = () => productWebContents === webContents && !webContents.isDestroyed()
  let failedNavigation = false
  webContents.on('did-start-loading', () => {
    if (!current()) return
    failedNavigation = false
    markProductLoading()
  })
  webContents.on('did-stop-loading', () => {
    if (!current()) return
    productState.loading = false
    pushShellState()
  })
  // Chromium can finish rendering its own error document after did-fail-load.
  webContents.on('did-finish-load', () => {
    if (current() && !failedNavigation) {
      markProductReady()
      notifyDesktopUpdateState()
    }
  })
  webContents.on('did-navigate', pushShellState)
  webContents.on('did-navigate-in-page', pushShellState)
  webContents.on('did-fail-load', (_event, errorCode, _description, validatedUrl, isMainFrame) => {
    if (!current() || !isMainFrame || errorCode === -3) return
    if (isSmoke || isPinnedOrigin(validatedUrl, appOrigin)) {
      failedNavigation = true
      const offlineCodes = new Set([-2, -6, -7, -21, -105, -106, -109])
      markProductFailed(offlineCodes.has(errorCode) ? 'offline' : 'load-failed')
    }
  })
  webContents.on('render-process-gone', () => { if (current()) markProductFailed('load-failed') })
  webContents.on('before-input-event', (event, input) => {
    if (handleDesktopShortcut(input, desktopActions('product'))) event.preventDefault()
  })
}

async function loadProductUrl(targetUrl, { throwOnFailure = false } = {}) {
  if (!productWebContents || productWebContents.isDestroyed()) return false
  const target = productWebContents
  markProductLoading()
  try {
    await target.loadURL(targetUrl)
    return true
  } catch (error) {
    if (target === productWebContents && !productState.error && error?.code !== 'ERR_ABORTED') markProductFailed('load-failed')
    if (throwOnFailure) throw error
    return false
  }
}

function installWindowLifecycle(window, localShellView, localProductView) {
  const relayout = () => layoutViews()
  const updateAppearance = () => {
    const reduceTransparency = nativeTheme.prefersReducedTransparency === true
    applyWindowsAppearance({
      window,
      nativeTheme,
      platform: process.platform,
      systemVersion: process.getSystemVersion?.() ?? os.release(),
      transparencyEnabled: !reduceTransparency,
      reduceTransparency,
    })
    pushShellState()
  }
  const onDisplayChanged = () => {
    recoverWindowToWorkAreas(window, screen.getAllDisplays())
    layoutViews()
  }
  const onAppCommand = (_event, command) => {
    if (command === 'browser-backward') goBack()
    if (command === 'browser-forward') goForward()
  }

  for (const eventName of [
    'resize',
    'maximize',
    'unmaximize',
    'enter-full-screen',
    'leave-full-screen',
  ]) {
    window.on(eventName, relayout)
  }
  window.on('app-command', onAppCommand)
  screen.on('display-added', onDisplayChanged)
  screen.on('display-removed', onDisplayChanged)
  screen.on('display-metrics-changed', onDisplayChanged)
  nativeTheme.on('updated', updateAppearance)
  updateAppearance()

  removeWindowListeners = () => {
    for (const eventName of [
      'resize',
      'maximize',
      'unmaximize',
      'enter-full-screen',
      'leave-full-screen',
    ]) {
      window.removeListener(eventName, relayout)
    }
    window.removeListener('app-command', onAppCommand)
    screen.removeListener('display-added', onDisplayChanged)
    screen.removeListener('display-removed', onDisplayChanged)
    screen.removeListener('display-metrics-changed', onDisplayChanged)
    nativeTheme.removeListener('updated', updateAppearance)
  }

  window.on('show', () => desktopTrayApi?.rebuild())
  window.on('hide', () => desktopTrayApi?.rebuild())
  window.on('close', (event) => {
    if (
      shouldHideInsteadOfClose({
        isQuitting,
        closeToTray: desktopSettingsStore?.closeToTray === true,
        smokeTest,
      })
    ) {
      event.preventDefault()
      if (!window.isDestroyed()) {
        hideWindowForTray(window, {
          platform: process.platform,
          shouldHide: () => !isQuitting,
        })
      }
      return
    }
    closeAuxiliaryWindows({ includeLocalHost: true })
  })
  window.once('closed', () => {
    pilot?.close()
    removeWindowListeners?.()
    removeWindowListeners = null
    detachWindowState?.()
    detachWindowState = null
    if (windowStateStore) {
      void windowStateStore.flush().catch(() => {})
      windowStateStore.dispose()
      windowStateStore = null
    }

    const activeViewToClose = productView || localProductView
    closeWebContentsView(localShellView)
    closeWebContentsView(activeViewToClose)
    if (activeViewToClose !== localProductView) closeWebContentsView(localProductView)
    downloads.clear()
    liveNotifications.clear()
    shellReady = false
    if (mainWindow === window) mainWindow = null
    if (shellView === localShellView) shellView = null
    if (productView === activeViewToClose || productView === localProductView) productView = null
    if (
      productWebContents === activeViewToClose?.webContents ||
      productWebContents === localProductView.webContents
    ) {
      productWebContents = null
    }
  })
}

async function createMainWindow({ startUrl, appOrigin, isSmoke = false } = {}) {
  activeStartUrl = startUrl
  shellMode = 'toolbar'
  productState.loading = true
  productState.network = 'unknown'
  productState.error = null

  let initialState = { ...DEFAULT_WINDOW_STATE }
  if (isSmoke) {
    initialState = { width: 1000, height: 700, maximized: false }
  } else {
    windowStateStore = new WindowStateStore({
      userDataPath: app.getPath('userData'),
      onError: (error) => console.error('[windows] window state save failed:', error.message),
    })
    initialState = await windowStateStore.load({ workAreas: screen.getAllDisplays() })
  }

  const window = new BaseWindow(nativeWindowOptions({
    bounds: initialState,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    platform: process.platform,
    dark: nativeTheme.shouldUseDarkColors,
  }))
  window.accessibleTitle = '从简'
  mainWindow = window

  const localProductView = createProductView({
    partition: isSmoke ? SMOKE_PRODUCT_PARTITION : activeProductPartition(),
    devTools: !app.isPackaged,
    appVersion: typeof app.getVersion === 'function' ? app.getVersion() : '0.5.0',
    platform: process.platform,
    arch: process.arch,
  })
  const localShellView = new WebContentsView({ webPreferences: shellWebPreferences() })
  localShellView.setBackgroundColor('#00000000')
  localProductView.setVisible(true)
  productView = localProductView
  shellView = localShellView
  productWebContents = localProductView.webContents

  const shellSession = localShellView.webContents.session
  ensureShellProtocol(shellSession)
  configureShellSession(shellSession)
  if (isSmoke) ensureShellProtocol(localProductView.webContents.session)
  configureProductSession(localProductView.webContents.session, appOrigin)

  installShellHardening(localShellView.webContents)
  installProductEvents(localProductView.webContents, { appOrigin, isSmoke })
  localShellView.webContents.on('before-input-event', (event, input) => {
    if (handleDesktopShortcut(input, desktopActions('shell'))) event.preventDefault()
  })
  localShellView.webContents.on('did-finish-load', () => {
    shellReady = true
    pushShellState()
  })

  window.contentView.addChildView(localProductView)
  window.contentView.addChildView(localShellView)
  layoutViews()
  installWindowLifecycle(window, localShellView, localProductView)
  if (windowStateStore) detachWindowState = windowStateStore.attach(window)
  if (initialState.maximized) window.maximize()

  const productLoad = loadProductUrl(startUrl, { throwOnFailure: isSmoke })
  try {
    await localShellView.webContents.loadURL(SHELL_URL)
  } catch (error) {
    window.close()
    throw error
  }
  if (!window.isDestroyed()) {
    window.show()
    window.focus()
  }
  if (isSmoke) await productLoad
  else void productLoad

  return { window, shellView: localShellView, productView: localProductView }
}

const { runSmokeTest, writeSmokeFailureReport } = createSmokeRunner({
  SMOKE_TIMEOUT_MS,
  smokeTest,
  smokeLocalHost,
  state: {
    get mainWindow() {
      return mainWindow
    },
    get shellMode() {
      return shellMode
    },
    get smokeMenuOpenCount() {
      return smokeMenuOpenCount
    },
    set smokeMenuOpenCount(value) {
      smokeMenuOpenCount = value
    },
  },
  createMainWindow,
  homeProduct,
  isAlive,
  markProductFailed,
  menuActions,
  navigationSnapshot,
  openMoreMenu,
  pushShellState,
  shellStateSnapshot,
})

function createAppIdentityStore(directory = localProfileRoot()) {
  try {
    if (typeof safeStorage?.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
      return createSafeStorageIdentityStore({
        directory,
        safeStorage,
      })
    }
  } catch (error) {
    console.warn(
      '[windows] identity DPAPI unavailable:',
      error instanceof Error ? error.message : error,
    )
  }
  console.warn('[windows] identity store is in-memory only (safeStorage unavailable)')
  return createMemoryIdentityStore()
}

function localHostWebPreferences() {
  return {
    partition: LOCAL_HOST_PARTITION,
    preload: LOCAL_PRELOAD_PATH,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    plugins: false,
    experimentalFeatures: false,
    enableWebSQL: false,
    navigateOnDragDrop: false,
    safeDialogs: true,
    safeDialogsMessage: '此页面正在尝试创建更多对话框。',
    devTools: !app.isPackaged,
  }
}

function flushPendingApprovalsToWindow() {
  if (!localHostWindowLoaded || !isAlive(localHostWindow)) return
  const wc = localHostWindow.webContents
  if (!wc || wc.isDestroyed?.()) return
  for (const item of pendingApprovals.list()) {
    wc.send(APPROVAL_PENDING_CHANNEL, {
      opId: item.opId,
      summary: item.summary,
      deadlineAt: item.deadlineAt,
    })
  }
}

async function buildLocalHostStatusSnapshot() {
  const owner = enrollmentController
  const base =
    typeof enrollmentController?.getStatus === 'function'
      ? enrollmentController.getStatus()
      : { phase: 'idle', hasIdentity: false, enrollmentId: null }
  let workspaces = []
  try {
    workspaces = await ensureWorkspaceStore().getRoots()
  } catch {
    workspaces = []
  }
  if (owner !== enrollmentController) return null
  const activeProfile = activeProfileForShell()
  const pendingList = pendingApprovals.list()
  return {
    ...base,
    localMode: ensureLocalMode().mode,
    tunnelState,
    desiredLocal: ensureLocalMode().desired,
    nativeState: localPhase,
    signedIn: !!localLogin.current,
    remoteEnabled: localLogin.current?.remote === true,
    restoringIdentity,
    routingError,
    pendingApprovals: pendingList.length,
    pendingApprovalsList: pendingList,
    workspaces,
    bootstrapReady: desktopBootstrapState?.ready === true,
    bootstrapDisabled: desktopBootstrapState?.disabled === true,
    bootstrapMessage: desktopBootstrapState?.message || '',
    gatewayState: lastGatewayState,
    hostError: lastHostError,
    activeProfileId: activeProfile.id,
    activeProfileName: activeProfile.name,
    activeOrigin: activeProfile.origin,
  }
}

async function pushLocalHostStatus() {
  if (!localHostWindowLoaded || !isAlive(localHostWindow)) return
  const wc = localHostWindow.webContents
  if (!wc || wc.isDestroyed?.()) return
  try {
    const snapshot = await buildLocalHostStatusSnapshot()
    if (snapshot && !wc.isDestroyed?.()) {
      wc.send(LOCAL_STATUS_CHANNEL, snapshot)
    }
  } catch {
    /* best-effort status push */
  }
}

function ensureLocalHostWindow() {
  if (isAlive(localHostWindow)) return localHostWindow
  const desktopSession = session.fromPartition(LOCAL_HOST_PARTITION)
  if (!protocolSessions.has(desktopSession)) {
    registerLocalHostProtocol(desktopSession.protocol)
    protocolSessions.add(desktopSession)
  }
  desktopSession.setPermissionCheckHandler(() => false)
  desktopSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false)
  })
  localHostWindowLoaded = false
  localHostWindow = new BrowserWindow({
    width: 560,
    height: 700,
    minWidth: 440,
    minHeight: 520,
    show: false,
    autoHideMenuBar: true,
    title: `${APP_NAME} · 本地模式与工作区`,
    webPreferences: localHostWebPreferences(),
  })
  installAuxiliaryWindowRecovery(localHostWindow)
  installWebContentsHardening(localHostWindow.webContents)
  localHostWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  localHostWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (targetUrl !== LOCAL_HOST_URL) event.preventDefault()
  })
  localHostWindow.webContents.on('did-finish-load', () => {
    localHostWindowLoaded = true
    flushPendingApprovalsToWindow()
    void pushLocalHostStatus()
  })
  localHostWindow.once('closed', () => {
    localHostWindow = null
    localHostWindowLoaded = false
  })
  void localHostWindow.loadURL(LOCAL_HOST_URL)
  return localHostWindow
}

function openLocalHostWindow() {
  const win = ensureLocalHostWindow()
  if (!isAlive(win)) return null
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  if (localHostWindowLoaded) {
    flushPendingApprovalsToWindow()
    void pushLocalHostStatus()
  }
  return win
}

function installEnrollment() {
  if (enrollmentController) return enrollmentController
  if (!appIdentityStore) appIdentityStore = createMemoryIdentityStore()
  enrollmentController = createEnrollmentController({
    origin: activePublicOrigin(),
    platform: enrollPlatformName(process.platform),
    identityStore: appIdentityStore,
    openExternal: (targetUrl) => openExternal(targetUrl, { allowMailto: false }),
    publicName: os.hostname().slice(0, 128),
    audit: (event, fields) => {
      ensureAppLogger().info(event, fields || {})
    },
  })
  const controller = enrollmentController
  const isCurrent = () => controller === enrollmentController
  // A local retry never opens an external confirmation page. A revoked device
  // can only be replaced after an explicit action in the trusted local window.
  controller.start = async () => {
    if (!isCurrent()) throw new Error('服务器已切换')
    const repair = localPhase === 'revoked'
    if (repair) {
      const answer = await dialog.showMessageBox(mainWindow, {
        type: 'question', message: '重新授权这台电脑？', detail: '之前的设备已撤销。仅限本机使用。',
        buttons: ['取消', '重新授权'], cancelId: 0, defaultId: 0,
      })
      if (answer.response !== 1 || !isCurrent()) throw new Error('已取消')
    }
    await localLogin.retry(repair)
    return {}
  }
  localHostIpcHandler = createLocalHostIpcHandler({
    getLocalWebContents: () => (isAlive(localHostWindow) ? localHostWindow.webContents : null),
    enrollment: enrollmentController,
    audit: (entry) => ensureAppLogger().info(entry.event || 'ipc', entry),
    localMode: ensureLocalMode(),
    onFallbackCloud: () => toggleLocalMode(false),
    onConnectLocal: () => toggleLocalMode(true, true),
    getProductStatus: () => buildLocalHostStatusSnapshot(),
    workspace: {
      setWorkspace: (rootPath) => applyWorkspaceRoot(rootPath),
      removeWorkspace: (rootPath) => removeWorkspaceRoot(rootPath),
      chooseWorkspace: async () => {
        const win = ensureLocalHostWindow()
        if (isAlive(win)) win.show()
        const picked = await dialog.showOpenDialog(isAlive(win) ? win : undefined, {
          title: '选择工作区',
          properties: ['openDirectory'],
        })
        if (!isCurrent()) return { ok: false, error: 'profile-changed' }
        if (picked.canceled || !picked.filePaths?.[0]) {
          return { ok: false, error: 'cancelled' }
        }
        return applyWorkspaceRoot(picked.filePaths[0])
      },
    },
    approval: {
      approve(id) {
        const resolved = pendingApprovals.resolve(id, true)
        if (!resolved.ok) return resolved
        hostSupervisor?.sendApprovalResult(id, true)
        void pushLocalHostStatus()
        return resolved
      },
      deny(id) {
        const resolved = pendingApprovals.resolve(id, false)
        if (!resolved.ok) return resolved
        hostSupervisor?.sendApprovalResult(id, false)
        void pushLocalHostStatus()
        return resolved
      },
    },
  })
  return enrollmentController
}

async function loadClientBootstrapForActiveProfile() {
  const origin = activePublicOrigin()
  const version = typeof app.getVersion === 'function' ? app.getVersion() : '0.5.0'
  const result = await fetchClientBootstrap({
    origin,
    clientVersion: version,
    fetchImpl: (url, init) => net.fetch(url, init),
  })
  if (origin !== activePublicOrigin()) return { ok: false, error: 'profile-changed' }
  if (result.ok && result.data) {
    clientBootstrapState = result.data
    const activeId = profileOriginRegistry.activeProfileId
    const prevMeta = profileMeta.get(activeId) || {}
    profileMeta.set(activeId, {
      name: prevMeta.name || result.data.instanceName || (activeId === 'prod' ? '商业版' : activeId),
      deployEnv: result.data.deployEnv || prevMeta.deployEnv || 'prod',
    })
    pushShellState()
    void pushLocalHostStatus()
  }
  return result
}

function resolveUpdatesDirectory() {
  return path.join(clarvyUserDataPath(), 'updates')
}

function notifyUpdateReady(downloadState) {
  if (smokeTest || smokeLocalHost || typeof Notification !== 'function') return
  if (typeof Notification.isSupported === 'function' && !Notification.isSupported()) return
  const rawVersion = downloadState?.targetVersion || latestUpdateState?.latestVersion || ''
  const versionTag = rawVersion ? `v${String(rawVersion).replace(/^v/i, '')}` : '新版本'
  let notification = null
  try {
    notification = new Notification({
      title: APP_NAME,
      body: `Clarvy ${versionTag} 已下载完成，点击立即安装`,
    })
    if (typeof notification.on === 'function') {
      notification.on('click', () => {
        showMainWindow()
        openSettingsPanel()
      })
    }
    retainNotification(notification, liveNotifications, {
      releaseOnClose: shouldReleaseNotificationOnClose(process.platform),
    })
    notification.show?.()
  } catch {
    if (notification) liveNotifications.delete(notification)
  }
}

function ensureUpdateDownloader() {
  if (updateDownloader) return updateDownloader
  updateDownloader = createUpdateDownloader({
    updatesDir: resolveUpdatesDirectory(),
    fetchImpl: (url, init) => net.fetch(url, init),
    platform: process.platform,
    arch: process.arch,
    spawnImpl: spawn,
    openPathImpl: (filePath) => shell.openPath(filePath),
    showItemInFolderImpl: (filePath) => shell.showItemInFolder(filePath),
    onStateChange: (nextState, prevState) => {
      pushShellState()
      const statusChanged = nextState.status !== prevState?.status
      if (statusChanged) {
        if (app.isReady?.()) installApplicationMenu()
        desktopTrayApi?.rebuild()
      }
      if (
        nextState.status === 'ready' &&
        prevState?.status !== 'ready' &&
        prevState?.status !== 'installing' &&
        nextState.filePath &&
        nextState.filePath !== lastNotifiedReadyFilePath
      ) {
        lastNotifiedReadyFilePath = nextState.filePath
        notifyUpdateReady(nextState)
      }
    },
  })
  return updateDownloader
}

function startInAppUpdateDownload() {
  if (profileSwitching || confirmingInstall || checkingUpdate || !latestUpdateState?.canDownloadInApp ||
      latestUpdateState.origin !== activePublicOrigin()) {
    return { ok: false, error: 'no-download-url' }
  }
  return ensureUpdateDownloader().startDownload({
    url: latestUpdateState.installerUrl,
    targetVersion: latestUpdateState?.latestVersion ?? null,
    fileName: latestUpdateState?.fileName ?? null,
    expectedSha256: latestUpdateState?.sha256 ?? null,
    expectedSize: latestUpdateState?.size ?? null,
  })
}

async function installDownloadedUpdate() {
  const downloader = ensureUpdateDownloader()
  const release = latestUpdateState
  const ready = downloader.getState()
  if (confirmingInstall || checkingUpdate || profileSwitching || ready.status !== 'ready' ||
      !release?.canDownloadInApp || release.origin !== activePublicOrigin() ||
      ready.targetVersion !== release.latestVersion || !ready.verified || ready.actualSha256 !== release.sha256) {
    return { ok: false, error: '请重新检查更新。' }
  }
  if (process.platform === 'win32') {
    confirmingInstall = true
    try {
      const choice = await dialog.showMessageBox({
        type: 'question',
        title: '更新从简',
        message: `退出从简并启动 ${ready.targetVersion} 安装程序？`,
        detail: '请先保存文件并等待本机任务完成。安装程序启动后，当前工作区将关闭。' +
          (release.signed ? '' : '\n此版本未声明代码签名，文件校验不能替代签名。'),
        buttons: ['稍后', '退出并安装'], cancelId: 0, defaultId: 0, noLink: true,
      })
      if (choice.response !== 1) return { ok: false, cancelled: true }
    } catch {
      return { ok: false, error: '无法打开安装确认窗口，请重试。' }
    } finally {
      confirmingInstall = false
    }
    if (latestUpdateState !== release || profileSwitching) return { ok: false, error: '请重新检查更新。' }
  }
  return downloader.installUpdate({
    stopHost: () => stopLocalAgentHost(),
    quitApp: () => {
      isQuitting = true
      app.quit()
    },
  })
}

async function checkUpdatesQuietly({ openSettingsOnFinish = false } = {}) {
  if (openSettingsOnFinish) openSettingsPanel()
  const downloader = ensureUpdateDownloader()
  if (profileSwitching || confirmingInstall || ['downloading', 'verifying', 'installing'].includes(downloader.getState().status)) {
    return { ok: false, error: '请等待当前操作完成。' }
  }
  const generation = ++updateCheckGeneration
  const instance = profileOriginRegistry.activeInstanceUid
  const isCurrent = () => generation === updateCheckGeneration && instance === profileOriginRegistry.activeInstanceUid
  checkingUpdate = true
  pushShellState()
  try {
    const result = await checkForDesktopUpdate({
      origin: activePublicOrigin(),
      currentVersion: typeof app.getVersion === 'function' ? app.getVersion() : '0.5.0',
      platform: process.platform,
      arch: process.arch,
      bootstrapUpgradePolicy: clientBootstrapState?.upgradePolicy || 'none',
      hostUpdateRequired,
      fetchImpl: (url, init) => net.fetch(url, init),
    })
    if (!isCurrent()) return { ok: false, error: 'profile-changed' }
    const previous = downloader.getState()
    if (previous.status === 'error' || (previous.status === 'ready' &&
        (!result.canDownloadInApp || previous.actualSha256 !== result.sha256 ||
         previous.targetVersion !== result.latestVersion))) {
      await downloader.reset()
      if (!isCurrent()) return { ok: false, error: 'profile-changed' }
    }
    latestUpdateState = result
    notifyDesktopUpdateState()
    if (app.isReady?.()) installApplicationMenu()
    desktopTrayApi?.rebuild()
    return result
  } finally {
    if (isCurrent()) {
      checkingUpdate = false
      pushShellState()
    }
  }
}

async function loadDesktopBootstrap() {
  const instance = profileOriginRegistry.activeInstanceUid
  let result
  try {
    result = await loadDesktopHostConfig({
      publicOrigin: activePublicOrigin(),
      cachePath: path.join(localProfileRoot(), 'bootstrap.json'),
      env: process.env,
      fetchImpl: (url, init) => net.fetch(url, init),
    })
  } catch (error) {
    result = {
      ready: false,
      disabled: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
  if (instance !== profileOriginRegistry.activeInstanceUid) return null
  desktopBootstrapState = result
  if (desktopBootstrapState?.pinChanged) {
    applyHostFallback('pin_changed')
    ensureAppLogger().warn('bootstrap_pin_changed', { message: BOOTSTRAP_PIN_CHANGED_MESSAGE })
  }
  void pushLocalHostStatus()
  return desktopBootstrapState
}

function desktopHostConfig() {
  if (desktopBootstrapState?.ready) return desktopBootstrapState
  return readDesktopHostConfigFromEnv(process.env)
}

async function resolveCurrentAccessToken() {
  const profileId = profileOriginRegistry.activeProfileId
  const productSession = session.fromPartition(activeProductPartition())
  const sessionFetch = createSessionCookieFetch(productSession)
  const nativeUserId =
    lastNativeUserIdByProfile.get(profileId) ||
    ensureNativeAuthController().getSessionAccessToken(profileId)?.userId
  return resolveActiveProductAccessToken({
    registry: profileOriginRegistry,
    profileId,
    userId: nativeUserId,
    secureStore: ensureProfileCredentialStore(),
    sessionFetch,
    nativeFetch: (url, init) => net.fetch(url, init),
  })
}

async function syncDesktopRoutingMode(mode) {
  if (mode !== 'desktop' && mode !== 'cloud') return { ok: false, error: 'invalid-mode' }
  try {
    const origin = activePublicOrigin()
    const owner = enrollmentController
    const tokenResult = { ok: !!localLogin.current, accessToken: localLogin.current?.auth.slice(7) }
    if (!owner || owner !== enrollmentController) return { ok: false, error: 'profile-changed' }
    const productSession = session.fromPartition(activeProductPartition())
    const sessionFetch = createSessionCookieFetch(productSession)
    const headers = {
      accept: 'application/json',
      'content-type': 'application/json',
    }
    if (tokenResult?.ok && tokenResult.accessToken) {
      headers.authorization = `Bearer ${tokenResult.accessToken}`
    }
    const deviceId = owner.getStatus().deviceId
    if (!deviceId) return { ok: false, error: 'device-not-bound' }
    const response = await sessionFetch(`${origin}/api/desktop/routing-mode`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode, device_id: deviceId }),
      signal: AbortSignal.timeout(8000),
    })
    // A constant, non-privileged invalidation only. The product re-reads the
    // authenticated device API; no device details are injected into the page.
    const target = productWebContents
    if (response.ok && owner === enrollmentController && target && !target.isDestroyed() &&
        isPinnedOrigin(target.getURL(), origin)) {
      void target.executeJavaScript("window.dispatchEvent(new Event('clarvy:devices-changed'))").catch(() => {})
    }
    return { ok: response.ok, status: response.status }
  } catch (error) {
    ensureAppLogger().debug?.('routing_mode_sync_skipped', {
      mode,
      message: error instanceof Error ? error.message : String(error),
    })
    return { ok: false, error: 'network-error' }
  }
}

// User requests can overlap a late tunnel registration. Apply in order, never
// write a previous instance's choice to the new active profile.
let routingTail = Promise.resolve()
function syncRequestedRoute(mode, controller) {
  const write = routingTail.then(async () => {
    if (controller !== enrollmentController || !controller) return false
    const result = await syncDesktopRoutingMode(mode)
    if (controller !== enrollmentController) return false
    routingError = !result.ok
    void pushLocalHostStatus()
    return result.ok
  })
  routingTail = write.catch(() => false)
  return write
}

async function stopLocalAgentHost() {
  clearLocalTimers()
  localScope = null
  const sup = hostSupervisor
  hostSupervisor = null
  localRouteIntent.cancel()
  routingError = false
  for (const item of pendingApprovals.list()) {
    pendingApprovals.take(item.opId)
    sup?.sendApprovalResult(item.opId, false)
  }
  tunnelState = 'offline'
  lastGatewayState = null
  if (sup) {
    try {
      await sup.stop()
    } catch (error) {
      console.warn('[windows] host stop warning:', error instanceof Error ? error.message : error)
    }
  }
  desktopTrayApi?.rebuild()
  void pushLocalHostStatus()
}

async function handleFallbackCloud(reason = 'user', { syncRemote = true } = {}) {
  const owner = enrollmentController
  if (!owner || profileSwitching) return { ok: false, error: 'profile-changed' }
  if (localLogin.current) localLogin.current.remote = false
  localStatus('paused')
  const result = ensureLocalMode().fallbackCloud(reason)
  lastHostError = null
  await desktopSettingsStore?.setLocalModeEnabled(false)
  if (owner !== enrollmentController) return { ok: false, error: 'profile-changed' }
  await stopLocalAgentHost()
  const synced = syncRemote ? await syncRequestedRoute('cloud', owner) : true
  desktopTrayApi?.rebuild()
  pushShellState()
  void pushLocalHostStatus()
  return synced ? result : { ok: false, error: 'routing-failed' }
}

let localAction = null
let localActionTail = Promise.resolve()
async function toggleLocalMode(enabled, quiet = false, { syncRemote = true, reason = 'user' } = {}) {
  if (profileSwitching || localAction) return { ok: false, error: 'busy' }
  const owner = enrollmentController
  localAction = owner
  let finishAction
  localActionTail = new Promise((resolve) => {
    finishAction = resolve
  })
  try {
    if (!enabled) return await handleFallbackCloud(reason, { syncRemote })
    if (startingServices) await startingServices
    if (!owner || owner !== enrollmentController) return { ok: false, error: 'profile-changed' }
    if (!localLogin.current?.id || !owner.getStatus().hasIdentity || desktopBootstrapState?.disabled) {
      openLocalHostWindow()
      return { ok: false, error: 'not-ready', message: desktopBootstrapState?.message }
    }
    if (!desktopHostConfig().ready) await loadDesktopBootstrap()
    if (owner !== enrollmentController || !desktopHostConfig().ready || desktopBootstrapState?.disabled) {
      return { ok: false, error: 'not-ready', message: '暂时无法连接本机服务，请检查网络后重试。' }
    }
    const roots = await ensureWorkspaceStore().getRoots()
    if (owner !== enrollmentController) return { ok: false, error: 'profile-changed' }
    if (!roots.length) {
      localStatus('folder')
      if (!quiet) void openNativeProject()
      return { ok: true, mode: 'folder' }
    }
    const checked = await Promise.all(roots.map(root => projectRoot(root, {
      home: app.getPath('home'), protectedRoots: [identityRoot(), app.getPath('userData')],
    })))
    if (owner !== enrollmentController) return { ok: false, error: 'profile-changed' }
    if (checked.some((root, i) => !root || root !== roots[i])) {
      lastHostError = { code: 'PROJECT_MOVED', message: '项目已移动或不可访问。请移除失效的目录后重新打开。' }
      localStatus('failed')
      return { ok: false, message: lastHostError.message }
    }
    const result = ensureLocalMode().enableLocal()
    if (!result.ok) return result
    if (hostSupervisor) await stopLocalAgentHost()
    if (owner !== enrollmentController) return { ok: false, error: 'profile-changed' }
    await desktopSettingsStore?.setLocalModeEnabled(true)
    if (owner !== enrollmentController) return { ok: false, error: 'profile-changed' }
    lastHostError = null
    routingError = false
    localScope = localLogin.current.remote ? null : newLocalScope()
    localRouteIntent.request()
    connectionWatch(owner)
    tunnelState = 'connecting'
    installLocalAgentHost()
    desktopTrayApi?.rebuild()
    pushShellState()
    void pushLocalHostStatus()
    return { ok: true, mode: 'connecting' }
  } finally {
    localAction = null
    finishAction?.()
  }
}

async function handleWebRoutingMode({ mode, deviceId } = {}) {
  if (mode !== 'cloud' && mode !== 'desktop') return
  const expectedOwner = enrollmentController
  if (localAction) {
    await localActionTail
  }
  if (profileSwitching || isQuitting || !expectedOwner || expectedOwner !== enrollmentController) return
  if (deviceId && localLogin.current?.id && deviceId !== localLogin.current.id) return
  if (mode === 'cloud') {
    if (localPhase === 'paused' && !hostSupervisor && !ensureLocalMode().desired) return
    await toggleLocalMode(false, true, { syncRemote: false, reason: 'web' })
    return
  }
  if (hostSupervisor && ensureLocalMode().desired && localPhase === 'ready') return
  await toggleLocalMode(true, false)
}

function applyHostFallback(reason) {
  clearLocalTimers()
  localStatus('failed')
  localRouteIntent.cancel()
  if (reason === 'UPDATE_REQUIRED' || reason === 'update_required') {
    hostUpdateRequired = true
    void checkUpdatesQuietly()
  }
  const mode = ensureLocalMode()
  if (reason === 'killswitch') mode.noteKillSwitch()
  else if (reason === 'flag_off') mode.noteFlagOff()
  else mode.noteHostUnavailable(reason || 'host_unavailable')
  void desktopSettingsStore?.setLocalModeEnabled(false)
  desktopTrayApi?.rebuild()
  pushShellState()
  void pushLocalHostStatus()
  ensureAppLogger().warn('local_suspended', { reason })
}

function deriveProfileIdFromOrigin(origin) {
  try {
    const host = new URL(origin).hostname.toLowerCase()
    const base = host.replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '').replace(/__/g, '-')
    const candidate = (base || 'instance').slice(0, 48)
    if (!profileOriginRegistry.hasProfile(candidate) && ProfileOriginRegistry.isValidProfileId(candidate)) {
      return candidate
    }
    for (let i = 2; i <= 99; i += 1) {
      const numbered = `${candidate.slice(0, 44)}-${i}`
      if (!profileOriginRegistry.hasProfile(numbered) && ProfileOriginRegistry.isValidProfileId(numbered)) {
        return numbered
      }
    }
  } catch {
    /* fallback below */
  }
  return `inst-${Date.now().toString(36)}`
}

async function swapProductViewForActiveProfile() {
  const nextOrigin = activePublicOrigin()
  const nextStartUrl = `${nextOrigin}/`
  activeStartUrl = nextStartUrl
  productState.loading = true
  productState.network = 'unknown'
  productState.error = null

  if (!isAlive(mainWindow) || !shellView) {
    pushShellState()
    return
  }

  const oldView = productView
  const nextView = createProductView({
    partition: activeProductPartition(),
    devTools: !app.isPackaged,
    appVersion: typeof app.getVersion === 'function' ? app.getVersion() : '0.5.0',
    platform: process.platform,
    arch: process.arch,
  })
  configureProductSession(nextView.webContents.session, nextOrigin)
  installProductEvents(nextView.webContents, { appOrigin: nextOrigin, isSmoke: false })
  nextView.setVisible(shouldShowProduct('toolbar'))

  mainWindow.contentView.addChildView(nextView, 0)
  productView = nextView
  productWebContents = nextView.webContents

  if (oldView && oldView !== nextView) {
    try {
      mainWindow.contentView.removeChildView(oldView)
    } catch {
      /* ignore */
    }
    closeWebContentsView(oldView)
  }

  setShellMode('toolbar', { focusProductOnToolbar: true })
  void loadProductUrl(nextStartUrl)
}

async function switchProfile(profileId) {
  if (!profileOriginRegistry.hasProfile(profileId)) {
    return { ok: false, error: '未找到指定的服务器实例' }
  }
  if (profileSwitching || localAction) return { ok: false, error: '正在切换，请稍候' }
  if (confirmingInstall || updateDownloader?.getState().status === 'installing') {
    return { ok: false, error: '正在准备安装，请稍后再切换服务器。' }
  }
  profileSwitching = true
  ++updateCheckGeneration
  checkingUpdate = false
  try {
    return await activateProfile(profileId)
  } finally {
    profileSwitching = false
    void checkUpdatesQuietly()
  }
}

async function activateProfile(profileId) {
  authSessionGeneration += 1
  pilot?.close()
  closeAuxiliaryWindows({ includeLocalHost: true })
  downloads.clear()
  activeDownloadProgress.clear()
  updateTaskbarProgress()
  await localLogin.clear()
  // Stop the old process before changing its origin. No pending approval,
  // folder picker, credential or late callback can cross the boundary.
  localHostIpcHandler = null
  enrollmentController = null
  ensureLocalMode().disableLocal('profile-change')
  await stopLocalAgentHost()
  await desktopSettingsStore?.setLocalModeEnabled(false)
  workspaceStore = null
  appIdentityStore = null
  lastHostError = null
  desktopBootstrapState = null
  localModeController = null
  profileOriginRegistry.setActive(profileId)
  await desktopSettingsStore?.setActiveProfileId(profileId)
  hostUpdateRequired = false
  clientBootstrapState = null
  latestUpdateState = null
  lastNotifiedReadyFilePath = null
  await updateDownloader?.reset?.().catch(() => {})

  await swapProductViewForActiveProfile()
  await Promise.allSettled([loadClientBootstrapForActiveProfile(), loadDesktopBootstrap()])
  installEnrollment()
  desktopTrayApi?.rebuild()
  pushShellState()
  void pushLocalHostStatus()
  return { ok: true, profile: activeProfileForShell() }
}

async function addCustomProfile({ id, name, origin, deployEnv } = {}) {
  const canonical = validateProfileOrigin(origin)
  if (!canonical) {
    return { ok: false, error: '请输入有效的 HTTPS 实例地址（不能包含路径或参数）' }
  }
  if (app.isPackaged && !canonical.startsWith('https://')) {
    return { ok: false, error: '正式打包版仅允许添加 HTTPS 实例' }
  }
  const existingId = profileOriginRegistry.profileIdForOrigin(canonical)
  if (existingId) {
    return switchProfile(existingId)
  }

  const version = typeof app.getVersion === 'function' ? app.getVersion() : '0.5.0'
  const probed = await fetchClientBootstrap({
    origin: canonical,
    clientVersion: version,
    fetchImpl: (url, init) => net.fetch(url, init),
  })

  const profileId =
    typeof id === 'string' && ProfileOriginRegistry.isValidProfileId(id) && id !== 'prod'
      ? id
      : deriveProfileIdFromOrigin(canonical)
  const resolvedName =
    (typeof name === 'string' && name.trim().slice(0, 64)) ||
    probed.data?.instanceName ||
    new URL(canonical).hostname
  const resolvedEnv =
    (typeof deployEnv === 'string' && deployEnv.trim().slice(0, 32)) ||
    probed.data?.deployEnv ||
    'custom'

  try {
    profileOriginRegistry.register(profileId, canonical)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '注册实例失败' }
  }

  const instanceUid = profileOriginRegistry.instanceUidOf(profileId)
  profileMeta.set(profileId, { name: resolvedName, deployEnv: resolvedEnv })
  await desktopSettingsStore?.upsertCustomProfile(
    {
      id: profileId,
      name: resolvedName,
      origin: canonical,
      deployEnv: resolvedEnv,
      instanceUid,
    },
    { profileBindings: profileOriginRegistry.exportPersistedBindings() },
  )

  return switchProfile(profileId)
}

async function removeCustomProfile(profileId) {
  if (profileId === 'prod' || !profileOriginRegistry.hasProfile(profileId)) {
    return { ok: false, error: '无法移除内置商业版' }
  }
  if (profileSwitching || localAction) return { ok: false, error: '正在切换，请稍候' }
  const removed = profileOriginRegistry.list().find(item => item.id === profileId)
  const wasActive = profileOriginRegistry.activeProfileId === profileId
  if (wasActive) {
    const switched = await switchProfile('prod')
    if (!switched.ok) return switched
  }
  await profileOriginRegistry.unregisterProfile(profileId)
  if (removed) {
    // Only the profile-scoped copy; never delete the old unscoped file or any user directory.
    const root = localProfileDirectory(identityRoot(), removed.instanceUid, removed.origin)
    await createAppIdentityStore(root).revoke()
  }
  profileMeta.delete(profileId)
  await desktopSettingsStore?.removeCustomProfile(profileId, {
    profileBindings: profileOriginRegistry.exportPersistedBindings(),
  })
  pushShellState()
  return { ok: true }
}

function applyDeepLink(raw) {
  const result = dispatchOpenClaudeDeepLink(raw, {
    registry: profileOriginRegistry,
    authFlows: authFlowRegistry,
    onAuthExchange: (parsed) => {
      void ensureNativeAuthController()
        .handleAuthExchange(parsed)
        .catch((error) => {
          console.warn(
            '[windows] native oauth exchange error:',
            error instanceof Error ? error.message : String(error),
          )
          notifyNativeAuthFailed('exchange-failed')
          showMainWindow()
        })
    },
    onAuthError: (parsed) => {
      console.info('[windows] native oauth callback error:', parsed.error, 'profile:', parsed.profileId)
      notifyNativeAuthFailed(parsed?.error || 'access_denied')
      showMainWindow()
    },
    onEnroll: (parsed) => {
      if (!enrollmentController) {
        console.info('[windows] ignored deep link: enroll-not-ready')
        return
      }
      void enrollmentController.handleCallback(parsed)
    },
    onOpen: (parsed) => {
      if (!productWebContents || productWebContents.isDestroyed()) {
        pendingDeepLinkTarget = parsed.targetUrl
        if (!smokeTest) void ensureNormalMainWindow()
        return
      }
      void loadProductUrl(parsed.targetUrl)
      showMainWindow()
    },
    onIgnore: (reason) => {
      console.info('[windows] ignored deep link:', reason)
    },
  })
  return result.handled
}

function showMainWindow() {
  if (!isAlive(mainWindow)) {
    void ensureNormalMainWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function hideMainWindow() {
  if (isAlive(mainWindow) && mainWindow.isVisible()) {
    hideWindowForTray(mainWindow, {
      platform: process.platform,
      shouldHide: () => !isQuitting,
    })
  }
}

function quitApplication() {
  isQuitting = true
  app.quit()
}

async function installDesktopTray() {
  if (smokeTest || desktopTrayApi) return
  desktopSettingsStore = new DesktopSettingsStore({
    userDataPath: app.getPath('userData'),
    onError: (error) => console.error('[windows] desktop settings save failed:', error.message),
  })
  await desktopSettingsStore.load()
  await desktopSettingsStore.applyInstallTarget(installTarget)
  await restorePersistedProfiles()
  profilesReady = true
  applyAutoLaunchSetting(desktopSettingsStore.autoLaunch)
  const icon = await loadTrayIcon(nativeImage, {
    app,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    moduleDir: __dirname,
    resourcesPath: process.resourcesPath,
    platform: process.platform,
  })
  desktopTrayApi = createDesktopTray({
    Tray,
    Menu,
    icon,
    tooltip: APP_NAME,
    getState: () => ({
      windowVisible: isAlive(mainWindow) && mainWindow.isVisible(),
      closeToTray: desktopSettingsStore?.closeToTray === true,
      autoLaunch: desktopSettingsStore?.autoLaunch === true,
      tunnelState,
      localModeEnabled: ensureLocalMode().desired,
      localMode: ensureLocalMode().mode,
      update: latestUpdateState,
      updateDownload: updateDownloader?.getState?.() ?? null,
    }),
    onShow: showMainWindow,
    onHide: hideMainWindow,
    onToggleCloseToTray: (value) => {
      void setCloseToTrayEnabled(value === true)
    },
    onToggleAutoLaunch: (value) => {
      void setAutoLaunchEnabled(value === true)
    },
    onToggleLocalMode: (enabled) => {
      void toggleLocalMode(enabled === true)
    },
    onOpenLocalSettings: () => {
      openLocalHostWindow()
    },
    onOpenDownloads: openDownloadsPanel,
    onOpenPilot: pilot ? () => pilot.open() : undefined,
    onOpenSettings: () => {
      openSettingsPanel()
    },
    onCheckUpdates: () => {
      void checkUpdatesQuietly({ openSettingsOnFinish: true })
    },
    onInstallUpdate: () => {
      openSettingsPanel()
      void installDownloadedUpdate()
    },
    onShowAbout: () => {
      showAboutDialog()
    },
    onQuit: quitApplication,
  })
}

function normalStartUrl() {
  return resolveStartUrl({
    isPackaged: app.isPackaged,
    devUrl: process.env.OPENCLAUDE_DESKTOP_DEV_URL,
    registry: profileOriginRegistry,
  })
}

async function ensureNormalMainWindow() {
  // macOS activation and a second launch can race the initial settings read.
  if (!profilesReady) return null
  if (isAlive(mainWindow)) return mainWindow
  if (creatingMainWindow) return creatingMainWindow
  const startUrl = pendingDeepLinkTarget || normalStartUrl()
  pendingDeepLinkTarget = null
  creatingMainWindow = createMainWindow({
    startUrl,
    appOrigin: originOf(startUrl) || activePublicOrigin(),
  })
    .then(({ window }) => window)
    .finally(() => {
      creatingMainWindow = null
    })
  return creatingMainWindow
}

function isTrustedMainShellEvent(event) {
  const shellWebContents = shellView?.webContents
  return Boolean(shellWebContents && isTrustedShellEvent(event, shellWebContents, SHELL_ORIGIN))
}

ipcMain.on(IPC_CHANNELS.command, onShellCommand)
ipcMain.handle(IPC_CHANNELS.localHost, (event, payload) => {
  if (!localHostIpcHandler) {
    return { ok: false, error: 'forbidden' }
  }
  return localHostIpcHandler(event, payload)
})
// IPC channel: openclaude:native-oauth-begin
ipcMain.handle(SHELL_INVOKE_CHANNELS.nativeOAuthBegin, (event, payload) => {
  if (!isTrustedMainShellEvent(event)) {
    return { ok: false, error: 'forbidden' }
  }
  const input = payload && typeof payload === 'object' ? payload : {}
  const provider =
    input.provider === 'github'
      ? 'github'
      : input.provider === 'linuxdo'
        ? 'linuxdo'
        : 'browser'
  return beginNativeOAuthLogin({
    profileId: typeof input.profileId === 'string' ? input.profileId : profileOriginRegistry.activeProfileId,
    provider,
    accessToken: typeof input.accessToken === 'string' ? input.accessToken : undefined,
    openBrowser: true,
  })
})
ipcMain.handle(SHELL_INVOKE_CHANNELS.profiles, async (event, payload) => {
  if (!isTrustedMainShellEvent(event)) {
    return { ok: false, error: 'forbidden' }
  }
  const input = payload && typeof payload === 'object' ? payload : {}
  if (input.action === 'list') {
    return { ok: true, activeProfileId: profileOriginRegistry.activeProfileId, profiles: listProfilesForShell() }
  }
  if (input.action === 'switch' && typeof input.profileId === 'string') {
    return switchProfile(input.profileId)
  }
  if (input.action === 'add') {
    return addCustomProfile({
      id: input.id,
      name: input.name,
      origin: input.origin,
      deployEnv: input.deployEnv,
    })
  }
  if (input.action === 'remove' && typeof input.profileId === 'string') {
    return removeCustomProfile(input.profileId)
  }
  if (input.action === 'probe' && typeof input.origin === 'string') {
    const version = typeof app.getVersion === 'function' ? app.getVersion() : '0.5.0'
    return fetchClientBootstrap({
      origin: input.origin,
      clientVersion: version,
      fetchImpl: (url, init) => net.fetch(url, init),
    })
  }
  return { ok: false, error: 'invalid-action' }
})
ipcMain.handle(SHELL_INVOKE_CHANNELS.settings, async (event, payload) => {
  if (!isTrustedMainShellEvent(event)) {
    return { ok: false, error: 'forbidden' }
  }
  const input = payload && typeof payload === 'object' ? payload : {}
  if (input.action === 'get') {
    return {
      ok: true,
      settings: desktopSettingsStore?.snapshot?.() || {
        autoLaunch: false,
        closeToTray: false,
        localModeEnabled: false,
        activeProfileId: profileOriginRegistry.activeProfileId,
      },
    }
  }
  if (input.action === 'set-auto-launch') {
    return setAutoLaunchEnabled(input.enabled === true)
  }
  if (input.action === 'set-close-to-tray') {
    return setCloseToTrayEnabled(input.enabled === true)
  }
  return { ok: false, error: 'invalid-action' }
})
ipcMain.handle(SHELL_INVOKE_CHANNELS.update, async (event, payload) => {
  if (!isTrustedMainShellEvent(event)) {
    return { ok: false, error: 'forbidden' }
  }
  const parsed = parseUpdateAction(payload)
  if (!parsed) {
    return { ok: false, error: 'invalid-action' }
  }
  if (parsed.action === 'check') {
    return checkUpdatesQuietly({ openSettingsOnFinish: false })
  }
  if (parsed.action === 'download') {
    return startInAppUpdateDownload()
  }
  if (parsed.action === 'cancel-download') {
    return ensureUpdateDownloader().cancelDownload()
  }
  if (parsed.action === 'install') {
    return installDownloadedUpdate()
  }
  if (parsed.action === 'reveal-download') {
    if (profileSwitching || latestUpdateState?.origin !== activePublicOrigin()) {
      return { ok: false, error: 'profile-changed' }
    }
    return ensureUpdateDownloader().revealDownload()
  }
  if (parsed.action === 'open-download') {
    if (profileSwitching || checkingUpdate || !latestUpdateState?.newerRelease ||
        latestUpdateState.origin !== activePublicOrigin()) return { ok: false, error: 'no-download-url' }
    const url = latestUpdateState.downloadUrl || latestUpdateState.releasePageUrl
    if (typeof url === 'string' && openExternal(url, { allowMailto: false, allowLoopbackHttp: false })) {
      return { ok: true, url }
    }
    return { ok: false, error: 'no-download-url' }
  }
  return { ok: false, error: 'invalid-action' }
})
ipcMain.handle(SHELL_INVOKE_CHANNELS.localSettings, (event, payload) => {
  if (!isTrustedMainShellEvent(event)) {
    return { ok: false, error: 'forbidden' }
  }
  const input = payload && typeof payload === 'object' ? payload : {}
  if (input.action === 'open') {
    openLocalHostWindow()
    return { ok: true }
  }
  return { ok: false, error: 'invalid-action' }
})

function installProcessSafetyHandlers() {
  process.on('uncaughtException', (error) => {
    const message = error instanceof Error ? error.message : String(error)
    ensureAppLogger().error('uncaught_exception', { message })
    console.error('[windows] uncaughtException:', message)
    if (!smokeTest && !smokeLocalHost && app.isReady?.()) {
      void showMessage(mainWindow, {
        type: 'error',
        title: `${APP_NAME} 异常提示`,
        message: '桌面主进程发生未预期错误',
        detail: `${message}\n\n如界面无法恢复，请重新启动应用。`,
      }).catch(() => {})
    }
  })
  process.on('unhandledRejection', (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason)
    ensureAppLogger().error('unhandled_rejection', { message })
    console.warn('[windows] unhandledRejection:', message)
  })
  app.on('child-process-gone', (_event, details) => {
    ensureAppLogger().warn('child_process_gone', {
      type: details?.type || 'unknown',
      reason: details?.reason || 'unknown',
      exitCode: details?.exitCode ?? null,
    })
    if (details?.reason && details.reason !== 'clean-exit') {
      console.warn(
        '[windows] child-process-gone:',
        details.type,
        details.reason,
        'exitCode=',
        details.exitCode,
      )
    }
  })
}

installProcessSafetyHandlers()

const hasSingleInstanceLock = smokeTest || app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    const deepLink = findOpenClaudeUrlInArgv(argv)
    if (!profilesReady) {
      if (deepLink) pendingLaunchLink = deepLink
      return
    }
    if (deepLink && applyDeepLink(deepLink)) return
    const intent = parseLaunchIntent(argv)
    if (!isAlive(mainWindow)) {
      void ensureNormalMainWindow()
      return
    }
    if (intent?.type === 'home') homeProduct()
    showMainWindow()
  })

  const openUrlQueue = createOpenUrlQueue({
    onUrl: (url) => applyDeepLink(url),
  })
  openUrlQueue.attachToApp(app)

  app
    .whenReady()
    .then(async () => {
      installApplicationMenu()
      if (!smokeTest && process.platform === 'win32') installJumpList({ app })
      if (smokeLocalHost) {
        try {
          const exitCode = await runLocalHostSmoke({
            createSupervisor: (opts) => createHostSupervisor({
              utilityProcess,
              hostEntry: DEFAULT_HOST_ENTRY,
              env: process.env,
              identityLoader: async () => null,
              config: { registerOrigin: '', egressOrigin: '', spkiPin: '', deviceCaPem: '' },
              ...opts,
            }),
          })
          app.exit(exitCode)
        } catch (error) {
          console.error('[windows] local-host smoke failed:', error instanceof Error ? error.message : error)
          await writeSmokeFailureReport('local-host', error)
          app.exit(1)
        }
        return
      }
      if (smokeTest) {
        try {
          // Check the actual target packed into this binary, not just CI source files.
          const fresh = { ...DEFAULT_DESKTOP_SETTINGS, ...installTargetPatch(DEFAULT_DESKTOP_SETTINGS, installTarget) }
          const selected = fresh.customProfiles.find(item => item.id === fresh.activeProfileId)
          assert.equal(selected?.origin ?? PINNED_APP_ORIGIN, installTarget.origin)
          if (process.env.CLARVY_SMOKE_EXPECT_ORIGIN) {
            assert.equal(installTarget.origin, process.env.CLARVY_SMOKE_EXPECT_ORIGIN)
          }
          const { runPilotSmoke } = await import('./pilot/smoke.mjs')
          await runPilotSmoke({ app, BrowserWindow, screen, ipcMain, powerMonitor, session, safeStorage })
        } catch (error) {
          await writeSmokeFailureReport('smoke', error)
          console.error('[desktop] Pilot smoke failed:', error)
          app.exit(1)
          return
        }
        const exitCode = await runSmokeTest()
        app.exit(exitCode)
        return
      }
      if (process.platform === 'win32' || process.platform === 'darwin') {
        pilot = createPilotController(
          { BrowserWindow, screen, ipcMain, dialog, powerMonitor, globalShortcut, session, safeStorage, desktopCapturer },
          {
            getRoot: localAccountRoot,
            getAuth: async () => {
              const origin = activePublicOrigin()
              const owner = localLogin.current
              const gen = authSessionGeneration
              if (profileSwitching || isQuitting) return null
              if (owner?.auth) return { origin, accessToken: owner.auth.slice(7) }
              const result = await resolveCurrentAccessToken()
              if (
                !result.ok ||
                profileSwitching ||
                activePublicOrigin() !== origin ||
                owner !== localLogin.current ||
                gen !== authSessionGeneration
              ) {
                return null
              }
              return { origin, accessToken: result.accessToken }
            },
          },
        )
      }
      await installDesktopTray()
      installApplicationMenu()
      // Do not put the first window behind two remote bootstrap requests.
      // Local activation and pairing still wait for the current server policy.
      startingServices = Promise.allSettled([
        loadClientBootstrapForActiveProfile(),
        loadDesktopBootstrap(),
      ])
      installEnrollment()
      ensureLocalMode()
      powerBridge = createPowerEventBridge({
        onSuspend: () => hostSupervisor?.sendPower('suspend'),
        onResume: () => hostSupervisor?.sendPower('resume'),
        onNetworkChange: () => hostSupervisor?.sendPower('network_change'),
      })
      powerBridge.attachElectron({ powerMonitor, net })
      const launchDeepLink = findOpenClaudeUrlInArgv(process.argv)
      if (launchDeepLink) applyDeepLink(launchDeepLink)
      if (pendingLaunchLink) {
        applyDeepLink(pendingLaunchLink)
        pendingLaunchLink = null
      }
      openUrlQueue.markReady()
      await ensureNormalMainWindow()
      await startingServices
      startingServices = null
      if (isQuitting || profileSwitching) return
      const currentVersion = typeof app.getVersion === 'function' ? app.getVersion() : '0.5.0'
      void ensureUpdateDownloader()
        .cleanupStaleInstallers({ currentVersion })
        .catch(() => {})
      void checkUpdatesQuietly()
    })
    .catch(async (error) => {
      console.error('[windows] startup failed:', error instanceof Error ? error.stack : error)
      await writeSmokeFailureReport('startup', error)
      app.exit(1)
    })
}

app.on('activate', () => {
  if (smokeTest) return
  if (!isAlive(mainWindow)) void ensureNormalMainWindow()
  else showMainWindow()
})

function installLocalAgentHost() {
  if (smokeTest || hostSupervisor) return hostSupervisor
  const wsStore = ensureWorkspaceStore()
  const handleHostError = (err) => {
    if (hostSupervisor !== supervisor) return
    const normalized =
      err && typeof err === 'object'
        ? { code: String(err.code || 'HOST_ERROR'), message: String(err.message || err) }
        : { code: 'HOST_ERROR', message: String(err || 'unknown host error') }
    lastHostError = normalized
    ensureAppLogger().warn('host_error', { errCode: normalized.code, message: normalized.message })
    void pushLocalHostStatus()
  }
  const requestRouteIfReady = () => {
    if (!ensureLocalMode().desired) return
    const owner = enrollmentController
    if (tunnelState !== 'registered' || !lastGatewayState?.running || lastGatewayState.degraded || lastGatewayState.error) {
      connectionWatch(owner)
      return
    }
    const ready = (ok) => {
      if (supervisor !== hostSupervisor || owner !== enrollmentController || tunnelState !== 'registered' ||
          !lastGatewayState?.running || lastGatewayState.error || lastGatewayState.degraded) return
      clearLocalTimers()
      restartCount = 0
      localStatus(ok ? 'ready' : 'failed')
    }
    if (localRouteIntent.takeIfReady(tunnelState, lastGatewayState)) {
      void syncRequestedRoute('desktop', owner).then(ready)
    } else if (!routingError && localPhase !== 'ready') {
      void routingTail.then(ready)
    }
  }
  const identityStore = appIdentityStore
  const supervisor = createHostSupervisor({
    utilityProcess,
    env: process.env,
    workspacesPath: wsStore.filePath,
    identityLoader: async () => {
      try {
        return (await identityStore?.load()) ?? null
      } catch {
        return null
      }
    },
    config: {
      ...desktopHostConfig(),
      localProofHash: localScope?.hash,
      gatewayExtraEnv: {
        ...desktopHostConfig().gatewayExtraEnv,
        OPENCLAUDE_HOME: path.join(localAccountRoot(), localLogin.current.id, 'gateway'),
      },
    },
    onState: (state) => {
      if (hostSupervisor !== supervisor) return
      tunnelState = state
      if (state === 'registered') lastHostError = null
      requestRouteIfReady()
      desktopTrayApi?.rebuild()
      pushShellState()
      void pushLocalHostStatus()
    },
    onError: handleHostError,
    onHostError: handleHostError,
    onGatewayState: (gwState) => {
      if (hostSupervisor !== supervisor) return
      lastGatewayState = gwState && typeof gwState === 'object' ? { ...gwState } : null
      requestRouteIfReady()
      pushShellState()
      void pushLocalHostStatus()
    },
    onFallback: (info) => {
      if (hostSupervisor === supervisor) applyHostFallback(info?.reason || info?.code || 'host_unavailable')
    },
    onApprovalRequest: (info) => {
      if (hostSupervisor !== supervisor) return
      const payload = pendingApprovals.add(info)
      const win = ensureLocalHostWindow()
      if (payload && isAlive(win) && !win.webContents.isDestroyed?.()) {
        if (localHostWindowLoaded) {
          win.webContents.send(APPROVAL_PENDING_CHANNEL, {
            opId: payload.opId,
            summary: payload.summary,
            deadlineAt: payload.deadlineAt,
          })
          void pushLocalHostStatus()
        }
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      }
      ensureAppLogger().info('approval_request', { id: info?.id, kind: info?.kind })
    },
  })
  hostSupervisor = supervisor
  void (async () => {
    const sup = hostSupervisor
    if (!sup) return
    let workspaceRoots = []
    try {
      workspaceRoots = await wsStore.getRoots()
    } catch {
      workspaceRoots = []
    }
    try {
      if (hostSupervisor !== supervisor) return
      const publicOrigin = activePublicOrigin()
      const tokenResult = { ok: !!localLogin.current, accessToken: localLogin.current?.auth.slice(7) }
      sup.setConfig({
        publicOrigin,
        masterHttps: desktopBootstrapState?.masterHttps || '',
        runtimeManifestUrl: desktopHostConfig().runtimeManifestUrl || '',
        runtimeManifestToken: tokenResult?.ok ? tokenResult.accessToken : undefined,
        workspaceRoots,
      })
    } catch {
      /* JWT is optional; bake remains the fallback */
    }
    if (workspaceRoots.length > 0) {
      sup.setWorkspace?.(workspaceRoots)
    }
    if (hostSupervisor === supervisor) await sup.start()
  })().catch((error) => {
    handleHostError({ code: 'HOST_START_FAILED', message: error instanceof Error ? error.message : String(error) })
  })
  return hostSupervisor
}

app.on('before-quit', (event) => {
  isQuitting = true
  pilot?.dispose()
  pilot = null
  clearLocalTimers()
  nativeAuthController?.dispose?.()
  if (isAlive(localHostWindow)) localHostWindow.destroy()
  void windowStateStore?.flush().catch(() => {})
  if (smokeTest || hostStopStarted || !hostSupervisor) return
  hostStopStarted = true
  event.preventDefault()
  Promise.resolve(hostSupervisor.stop())
    .catch(() => {})
    .finally(() => app.quit())
})

app.on('window-all-closed', () => {
  if (!smokeTest && process.platform !== 'darwin') app.quit()
})
