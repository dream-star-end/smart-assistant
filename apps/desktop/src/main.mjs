import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import {
  createLoginDriver,
  installLocalRequests,
  localRequest,
  newLocalScope,
  prepareLocalIdentity,
  projectRoot,
  readLocalAccount,
  validateProjectRoot,
} from './nativeLocal.mjs'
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
import { createComputerInput } from './computer-input.mjs'
import { createComputerRuntime } from './computer-runtime.mjs'
import { attachProductContextMenu } from './context-menu.mjs'
import { nativeWindowOptions, resolveThemeModeFromColor } from './desktop-chrome.mjs'
import {
  buildProductDropBridgeScript,
  classifyDroppedLocalPath,
  describeDroppedFileError,
  forwardDroppedLocalFile,
} from './desktop-drop.mjs'
import {
  applyNavigationEnabled,
  buildApplicationMenuTemplate,
  buildMoreMenuTemplate,
} from './desktop-menu.mjs'
import {
  canNotifyDownloadComplete,
  createDownloadCompletedNotification,
  resolveUniqueDownloadPath,
  retainNotification,
  shouldReleaseNotificationOnClose,
} from './download-notify.mjs'
import { installTarget } from './install-target.mjs'
import {
  DEFAULT_DESKTOP_SETTINGS,
  DEFAULT_ZOOM_FACTOR,
  DesktopSettingsStore,
  ZOOM_FACTOR_MAX,
  ZOOM_FACTOR_MIN,
  installTargetPatch,
  normalizeZoomFactor,
} from './desktop-settings.mjs'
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
  clearBootstrapCache,
  publicOriginFromProductUrl,
} from './desktopBootstrap.mjs'
import { createDesktopPreferencesBridge, hasSessionWorkspace, readPermissionMode, savePermissionMode, setSessionWorkspace } from './desktop-preferences.mjs'
import { showPrivateApprovals } from './private-approvals.mjs'
import { runLocalHostSmoke } from './localHostSmoke.mjs'
import { createSmokeRunner } from './smokeRunner.mjs'
import { createHostLogger, resolveLogsDirectory } from './host/log.mjs'
import {
  createPendingApprovalStore,
} from './approvalWindow.mjs'
import { openFolderProject, publicProjectRoots } from './host/workspace/openFolderProject.mjs'
import { snapshotWorkspace } from './host/workspace/snapshot.mjs'
import { createWorkspaceStore } from './host/workspace/workspaces.mjs'
import {
  PROJECT_ROOTS_FILE_NAME,
  createProjectRootsStore,
  folderNameForPath,
} from './host/workspace/projectRoots.mjs'
import { createLocalModeController } from './localMode.mjs'
import { confirmsRoute, createLocalExecution, hasExecutionChannel, routingRequest } from './localExecution.mjs'
import { createPowerEventBridge } from './powerEvents.mjs'
import {
  IPC_CHANNELS,
  SHELL_INVOKE_CHANNELS,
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
  productBackgroundColor,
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
  isModalShellMode,
  normalizeShellMode,
  shellModeAfterDownloadsClose,
  shellModeAfterSettingsClose,
  shouldShowProduct,
  shouldShowShell,
} from './shell-mode.mjs'
import { inspectInstalledApp } from './installer.mjs'
import { createUpdateRecovery, installationMode, installReceipt, matchesDownloadedRelease } from './updateFlow.mjs'
import { checkForDesktopUpdate } from './updateChecker.mjs'
import { createElectronUpdateFetch, createUpdateDownloader } from './updateDownloader.mjs'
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
  DOWNLOAD_PROGRESS_THROTTLE_MS,
  applyWindowsAppearance,
  createDownloadProgressThrottle,
  handleDesktopShortcut,
  installJumpList,
  parseLaunchIntent,
} from './windows-integration.mjs'

const APP_ID = 'chat.claudeai.clarvy'
const APP_NAME = 'Clarvy'
const APP_DISPLAY_NAME = '从简'
const DEFAULT_OFFICIAL_PROFILE_NAME = '从简官方云端'
const SHELL_PARTITION = 'openclaude-v5-shell-v1'
const SMOKE_TIMEOUT_MS = 40_000
// limit-registered: desktop.auth.native_web_session_max_attempts
const NATIVE_WEB_SESSION_MAX_ATTEMPTS = 2
const ZOOM_MIN = ZOOM_FACTOR_MIN
const ZOOM_MAX = ZOOM_FACTOR_MAX
const ZOOM_STEP = 0.1
const ZOOM_PERSIST_DEBOUNCE_MS = 250
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SHELL_PRELOAD_PATH = path.join(__dirname, 'shell-preload.cjs')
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
let settingsPanel = 'servers'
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
let computer = null
let isQuitting = false
let pendingDeepLinkTarget = null
let enrollmentController = null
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
const updateRecovery = createUpdateRecovery(() => {
  if (!profileSwitching && !isQuitting && !startingServices) void checkUpdatesQuietly()
})
let shownTrayMinimizeNotice = false
const explicitSaveAsUrls = new Map()
const EXPLICIT_SAVE_AS_WINDOW_MS = 15_000

function markExplicitSaveAsUrl(url) {
  if (typeof url !== 'string' || !url) return
  const nowMs = Date.now()
  explicitSaveAsUrls.set(url, nowMs)
  for (const [key, ts] of explicitSaveAsUrls) {
    if (nowMs - ts > EXPLICIT_SAVE_AS_WINDOW_MS) explicitSaveAsUrls.delete(key)
  }
}

function consumeExplicitSaveAsUrl(urls) {
  const nowMs = Date.now()
  for (const url of urls) {
    const ts = explicitSaveAsUrls.get(url)
    if (typeof ts === 'number') {
      explicitSaveAsUrls.delete(url)
      if (nowMs - ts <= EXPLICIT_SAVE_AS_WINDOW_MS) return true
    }
  }
  return false
}

function isRemoteAccessActive() {
  return localLogin.current?.remote === true
}

function isLocalBridgeOnline() {
  return localPhase === 'ready' && execution?.stage === 'ready' &&
    hasExecutionChannel(tunnelState, lastGatewayState) && !lastHostError && !routingError
}

// Losing focus must never change who can approve a local operation.
function hostApprovalConfig() {
  return {
    allowRemoteApproval: localLogin.current?.remote === true && !localScope,
    permissionMode: localLogin.current?.permissionMode || 'default',
  }
}

function syncHostApprovalMode() {
  return hostSupervisor?.setApprovalMode?.(hostApprovalConfig())
}

function applyAllSurfacesTheme() {
  const dark = nativeTheme.shouldUseDarkColors === true
  const bg = productBackgroundColor(dark)
  productView?.setBackgroundColor?.(bg)
  for (const viewer of viewerWindows) {
    if (isAlive(viewer)) viewer.setBackgroundColor?.(bg)
  }
  pilot?.setTheme?.(dark ? 'dark' : 'light')
  pushShellState()
}

function syncProductThemeColor(color, webContents) {
  const mode = resolveThemeModeFromColor(color)
  if (!mode) return
  const applyTargetSource = (targetSource) => {
    if (targetSource !== 'system' && targetSource !== 'light' && targetSource !== 'dark') return
    if (nativeTheme.themeSource !== targetSource) {
      nativeTheme.themeSource = targetSource
    }
    applyAllSurfacesTheme()
  }
  if (webContents && !webContents.isDestroyed?.() && typeof webContents.executeJavaScript === 'function') {
    void webContents
      .executeJavaScript("(() => { try { return localStorage.getItem('oc_theme'); } catch { return null; } })()")
      .then((stored) => {
        if (stored === 'dark' || stored === 'light') {
          applyTargetSource(stored)
        } else if (stored === 'system') {
          applyTargetSource('system')
        } else {
          const currentDark = nativeTheme.shouldUseDarkColors === true
          if ((mode === 'dark') !== currentDark || nativeTheme.themeSource !== 'system') {
            applyTargetSource(mode)
          }
        }
      })
      .catch(() => {
        const currentDark = nativeTheme.shouldUseDarkColors === true
        if ((mode === 'dark') !== currentDark || nativeTheme.themeSource !== 'system') {
          applyTargetSource(mode)
        }
      })
    return
  }
  const currentDark = nativeTheme.shouldUseDarkColors === true
  if ((mode === 'dark') !== currentDark || nativeTheme.themeSource !== 'system') {
    applyTargetSource(mode)
  }
}
let hostUpdateRequired = false
let lastHostError = null
let lastGatewayState = null
const pendingApprovals = createPendingApprovalStore()
const profileOriginRegistry = defaultProfileOriginRegistry
const authFlowRegistry = new AuthFlowRegistry({ registry: profileOriginRegistry })
const profileMeta = new Map([['prod', { name: DEFAULT_OFFICIAL_PROFILE_NAME, deployEnv: 'prod' }]])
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
    name: meta?.name || (entry.id === 'prod' ? DEFAULT_OFFICIAL_PROFILE_NAME : entry.id),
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
    name: DEFAULT_OFFICIAL_PROFILE_NAME,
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

let oauthFeedbackSerial = 0
let lastOAuthFeedback = null
let lastNotifiedUpdateVersion = null
let lastFocusUpdateCheckAt = 0
let periodicUpdateTimer = null
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const UPDATE_FOCUS_THROTTLE_MS = 60 * 60 * 1000

function setShellOAuthFeedback(code, tone = 'error', message = '') {
  lastOAuthFeedback = {
    serial: ++oauthFeedbackSerial,
    code: String(code || ''),
    message: String(message || ''),
    tone,
  }
  pushShellState()
}

function notifyNativeAuthFailed(reason = 'auth-failed') {
  const code = sanitizeNativeAuthErrorCode(reason)
  setShellOAuthFeedback(code, 'error')
  const page = productWebContents
  const origin = activePublicOrigin()
  if (!page || page.isDestroyed() || !isPinnedOrigin(page.getURL(), origin)) return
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
  const dlState = updateDownloader?.getState?.()
  const detail = {
    canDownloadInApp: upd.canDownloadInApp === true,
    externalOnly: upd.externalOnly === true,
    releasePageUrl: typeof upd.releasePageUrl === 'string' ? upd.releasePageUrl : null,
    updateAvailable: upd.updateAvailable === true,
    latestVersion: typeof upd.latestVersion === 'string' ? upd.latestVersion : null,
    required: upd.required === true,
    downloadStatus: dlState?.status || 'idle',
    readyToInstall: dlState?.status === 'ready' && dlState?.verified === true,
  }
  void page
    .executeJavaScript(
      `window.dispatchEvent(new CustomEvent('clarvy:desktop-update-state', { detail: ${JSON.stringify(detail)} }))`,
    )
    .catch(() => {
      // Best-effort non-privileged update capability hint for DesktopCurrentClientCard.
    })
}

function notifyUpdateAvailableQuietly(result) {
  if (smokeTest || smokeLocalHost || typeof Notification !== 'function') return
  if (typeof Notification.isSupported === 'function' && !Notification.isSupported()) return
  if (!result?.updateAvailable || result.newerRelease === false || !result.latestVersion) return
  if (lastNotifiedUpdateVersion === result.latestVersion) return
  lastNotifiedUpdateVersion = result.latestVersion
  const versionTag = `v${String(result.latestVersion).replace(/^v/i, '')}`
  let notification = null
  try {
    notification = new Notification({
      title: '从简有新版本',
      body: `发现从简 ${versionTag}，点击查看并更新`,
    })
    if (typeof notification.on === 'function') {
      notification.on('click', () => {
        showMainWindow()
        openSettingsPanel('update')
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

function closeAuxiliaryWindows() {
  if (authWindow && !authWindow.isDestroyed()) {
    authWindow.close()
  }
  authWindow = null
  for (const viewer of [...viewerWindows]) {
    if (!viewer.isDestroyed()) viewer.close()
  }
  viewerWindows.clear()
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
      setShellOAuthFeedback('link-complete', 'ok', 'GitHub 账号关联成功。')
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
      setShellOAuthFeedback('login-complete', 'ok', '登录成功。')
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
  const controller = ensureNativeAuthController()
  const opts = { ...options }
  if (opts.provider === 'github' && !opts.accessToken) {
    const profileId = opts.profileId || profileOriginRegistry.activeProfileId
    if (!controller.getSessionAccessToken(profileId)?.accessToken) {
      if (localLogin.current?.auth?.startsWith('Bearer ')) {
        opts.accessToken = localLogin.current.auth.slice(7)
      } else {
        const resolved = await resolveCurrentAccessToken().catch(() => null)
        if (resolved?.ok && resolved.accessToken) {
          opts.accessToken = resolved.accessToken
        }
      }
    }
  }
  return controller.beginNativeOAuthLogin(opts)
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
}

function localStatus(state) {
  if (localPhase === state) return
  if (localPhase === 'ready' && computer?.active) computer.stop()
  localPhase = state
  desktopTrayApi?.rebuild()
  pushShellState()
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

let projectRootsStore = null

function ensureProjectRootsStore() {
  if (projectRootsStore) return projectRootsStore
  projectRootsStore = createProjectRootsStore({
    filePath: path.join(localAccountRoot(), localLogin.current?.id || 'pending', PROJECT_ROOTS_FILE_NAME),
    platform: process.platform,
  })
  return projectRootsStore
}

function dispatchProjectFolderBound(detail) {
  const page = productWebContents
  const origin = activePublicOrigin()
  if (!page || page.isDestroyed() || !isPinnedOrigin(page.getURL(), origin)) return
  void page
    .executeJavaScript(
      `window.dispatchEvent(new CustomEvent('clarvy:project-folder-bound', { detail: ${JSON.stringify(detail)} }))`,
    )
    .catch(() => {})
  if (detail.action !== 'open') {
    void page.executeJavaScript("window.dispatchEvent(new Event('clarvy:devices-changed'))").catch(() => {})
  }
}

// Full-snapshot writes must arrive in order: readiness can race a first bind.
let projectRootsSyncTail = Promise.resolve()
function syncProjectRootsToServer() {
  const owner = enrollmentController
  const account = localLogin.current
  const task = projectRootsSyncTail.then(() => postProjectRoots(owner, account))
  projectRootsSyncTail = task.catch(() => {})
  return task
}

async function postProjectRoots(owner, account) {
  const current = () => owner === enrollmentController && account === localLogin.current && !profileSwitching && !isQuitting
  if (!current()) return { ok: false, error: 'profile-changed' }
  const deviceId = owner?.getStatus?.()?.deviceId || account?.id
  if (!owner || !deviceId) return { ok: false, error: 'device-not-bound' }
  try {
    const origin = activePublicOrigin()
    const projectRoots = publicProjectRoots(await ensureProjectRootsStore().listProjectRoots())
    if (!current()) return { ok: false, error: 'profile-changed' }
    const productSession = session.fromPartition(activeProductPartition())
    const sessionFetch = createSessionCookieFetch(productSession)
    const headers = {
      accept: 'application/json',
      'content-type': 'application/json',
    }
    if (localLogin.current?.auth?.startsWith('Bearer ')) {
      headers.authorization = localLogin.current.auth
    }
    const response = await sessionFetch(`${origin}/api/desktop/project-roots`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        device_id: deviceId,
        project_roots: projectRoots,
      }),
      signal: AbortSignal.timeout(8000),
    })
    return { ok: response.ok, status: response.status }
  } catch (error) {
    ensureAppLogger().debug?.('project_roots_sync_skipped', {
      message: error instanceof Error ? error.message : String(error),
    })
    return { ok: false, error: 'network-error' }
  }
}

async function inspectWorkspaceRoots(roots) {
  const list = Array.isArray(roots) ? roots : []
  const opts = {
    home: app.getPath('home'),
    protectedRoots: [identityRoot(), app.getPath('userData')],
  }
  const results = await Promise.all(list.map((root) => validateProjectRoot(root, opts)))
  const validRoots = []
  const workspaceItems = []
  const invalidWorkspaces = []
  for (let i = 0; i < list.length; i += 1) {
    const original = list[i]
    const checked = results[i]
    if (checked.ok && checked.root === original) {
      validRoots.push(original)
      workspaceItems.push({ path: original, valid: true, code: null, message: '' })
    } else if (checked.ok && checked.root) {
      validRoots.push(checked.root)
      workspaceItems.push({ path: original, valid: true, code: null, message: '' })
    } else {
      const item = {
        path: original,
        valid: false,
        code: checked.code || 'NOT_FOUND',
        message: checked.message || '找不到这个文件夹，可能已被移动或删除。',
      }
      workspaceItems.push(item)
      invalidWorkspaces.push(item)
    }
  }
  return { validRoots, workspaceItems, invalidWorkspaces }
}

async function resetLocalAccount() {
  pilot?.close()
  clearLocalTimers()
  restartCount = 0
  localScope = null
  localPhase = 'starting'
  enrollmentController = null
  workspaceStore = projectRootsStore = appIdentityStore = null
  lastHostError = null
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
    workspaceStore = null
    projectRootsStore = null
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
    const permissionMode = await readPermissionMode(path.join(root, record.deviceId))
    if (!valid()) return
    const saved = account.devices.find(d => d.id === record.deviceId)
    const remote = await desktopSettingsStore?.restoreRemoteAccess(
      profileOriginRegistry.activeProfileId, record.deviceId, Boolean(saved && !repair),
    )
    if (!valid()) return
    account.sessionWorkspace = !repair && !!saved && await hasSessionWorkspace(path.join(root, record.deviceId))
    if (!valid()) return
    account.permissionMode = permissionMode
    account.id = record.deviceId
    account.remote = remote === true
    workspaceStore = null
    projectRootsStore = null
    owner.markExistingIdentity(record)
    if (!repair && saved?.routing_mode === 'cloud') {
      localStatus('paused')
      return
    }
    const result = await toggleLocalMode(true, true)
    if (valid() && !result.ok) {
      localStatus('failed')
      return
    }
  },
  failure(code) {
    const state = ['revoked', 'limit', 'unavailable'].includes(code) ? code : 'failed'
    const storageMessage =
      process.platform === 'darwin'
        ? '系统安全存储不可用，请先解锁系统钥匙串。'
        : process.platform === 'win32'
          ? '系统凭据保护服务不可用，请检查 Windows 登录状态后重试。'
          : '系统安全存储不可用，请检查系统密钥环状态后重试。'
    lastHostError = { code: 'LOCAL_SETUP', message: code === 'storage' ? storageMessage
      : state === 'revoked' ? '这台电脑的授权已撤销，如需恢复请重新授权。'
      : state === 'limit' ? '绑定电脑数量已达上限，请在「设置 → 我的电脑」中移除不再使用的本机电脑。'
      : '暂时无法连接我的电脑，请检查登录和网络后重试。' }
    installEnrollment()
    localStatus(state)
  },
})

async function rebindLocalDevice() {
  if (profileSwitching || localAction) {
    return { ok: false, error: 'busy', message: '正在处理中，请稍候再试。' }
  }
  const cachePath = path.join(localProfileRoot(), 'bootstrap.json')
  await clearBootstrapCache(cachePath)
  desktopBootstrapState = null
  lastHostError = null
  hostUpdateRequired = false
  await stopLocalAgentHost()
  const reloaded = await loadDesktopBootstrap()
  if (!reloaded?.ready || reloaded.disabled) {
    return {
      ok: false,
      error: 'bootstrap-unavailable',
      message: reloaded?.message || '暂时无法重新获取服务器配置，请检查网络后重试。',
    }
  }
  try {
    await appIdentityStore?.revoke?.()
  } catch {
    /* best-effort clear of stale device cert signed by old CA */
  }
  if (localLogin.current) {
    await localLogin.retry(true)
  }
  return { ok: true }
}

async function openNativeProject() {
  const owner = enrollmentController
  const account = localLogin.current
  if (!account?.id || !owner || profileSwitching) return openDeviceSettings()
  const picked = await dialog.showOpenDialog(mainWindow, { title: '选择要授权的文件夹', properties: ['openDirectory'] })
  if (picked.canceled || !picked.filePaths[0] || owner !== enrollmentController ||
      account !== localLogin.current || profileSwitching || isQuitting) return
  const result = await applyWorkspaceRoot(picked.filePaths[0])
  if (!result.ok && owner === enrollmentController && account === localLogin.current) {
    void dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: '无法打开文件夹',
      message: result.message || '无法打开这个目录，请选择具体的项目文件夹。',
    })
  }
}

// Ctrl/Cmd+O, sidebar + and recent projects share one folder-first flow.
// The settings-only directory picker above must never create a project.
let openingFolderProject = false
async function openProjectFromFolder(existingPath) {
  if (openingFolderProject || profileSwitching || isQuitting) return
  const owner = enrollmentController
  const account = localLogin.current
  if (!account?.id || !owner) {
    void showMessage(mainWindow, {
      type: 'info', title: '打开项目文件夹',
      message: '请先完成登录，待这台电脑连接后再打开项目文件夹。',
    })
    return
  }
  const origin = activePublicOrigin()
  const deviceId = account.id
  const isCurrent = () => owner === enrollmentController && account === localLogin.current &&
    account.id === deviceId && !profileSwitching && !isQuitting
  openingFolderProject = true
  try {
    const result = await openFolderProject({
      isCurrent,
      store: ensureProjectRootsStore(),
      pick: async () => {
        if (existingPath) return existingPath
        const picked = await dialog.showOpenDialog(mainWindow, {
          title: '打开项目文件夹并授权访问',
          buttonLabel: '打开文件夹',
          properties: process.platform === 'darwin' ? ['openDirectory', 'createDirectory'] : ['openDirectory'],
          message: '选择或新建文件夹。从简将在授权的文件夹中工作。',
        })
        return picked.canceled ? null : picked.filePaths[0]
      },
      authorize: root => applyWorkspaceRoot(root, { hotOnly: true }),
      request: body => localRequest(origin, account.auth, '/api/chat-projects', body),
      sync: syncProjectRootsToServer,
    })
    if (!result || !isCurrent()) return
    if (result.ok) {
      dispatchProjectFolderBound({ ...result, deviceId })
    } else {
      void showMessage(mainWindow, { type: 'warning', title: '无法打开项目', message: result.message })
    }
  } catch {
    if (isCurrent()) void showMessage(mainWindow, {
      type: 'warning', title: '无法打开项目', message: '无法打开这个项目，请检查网络和文件夹权限后重试。',
    })
  } finally {
    openingFolderProject = false
  }
}

async function openRecentProject(folderPath) {
  if (typeof folderPath !== 'string' || !folderPath.trim()) return
  const account = localLogin.current
  if (!account?.id || !enrollmentController || profileSwitching) return openProjectFromFolder()
  const checked = await validateProjectRoot(folderPath, {
    home: app.getPath('home'),
    protectedRoots: [identityRoot(), app.getPath('userData')],
  })
  if (!checked.ok) {
    const choice = await showMessage(mainWindow, {
      type: 'warning',
      title: '无法打开最近文件夹',
      message: checked.message || '该文件夹不存在或无法访问。',
      detail: folderPath,
      buttons: ['从最近列表移除', '取消'],
      defaultId: 0,
      cancelId: 1,
    })
    if (choice.response === 0) {
      await desktopSettingsStore?.removeRecentWorkspace(folderPath)
      if (app.isReady?.()) installApplicationMenu()
      desktopTrayApi?.rebuild()
    }
    return
  }
  if (account !== localLogin.current) return
  const known = await ensureProjectRootsStore().projectIdsForPath(checked.root)
  if (account !== localLogin.current) return
  // Recent folders are shared by the app, not an authorization for this account.
  if (!known.length) return openDroppedFolder(checked.root)
  return openProjectFromFolder(checked.root)
}

async function openDroppedFolder(folderPath) {
  const account = localLogin.current
  if (typeof folderPath !== 'string' || !folderPath.trim()) return
  const checked = await validateProjectRoot(folderPath, {
    home: app.getPath('home'),
    protectedRoots: [identityRoot(), app.getPath('userData')],
  })
  if (!checked.ok) {
    void showMessage(mainWindow, {
      type: 'warning',
      title: '无法打开该文件夹',
      message: checked.message || '请选择具体的项目文件夹。',
    })
    return
  }
  const folderName = folderNameForPath(checked.root, process.platform)
  const choice = await showMessage(mainWindow, {
    type: 'question',
    title: '打开项目文件夹',
    message: `将「${folderName}」作为项目打开？`,
    detail: `${checked.root}\n授权后，从简可在此目录内直接协助读写文件与运行任务。`,
    buttons: ['取消', '打开项目'],
    defaultId: 1,
    cancelId: 0,
  })
  if (choice.response !== 1 || account !== localLogin.current) return
  await openProjectFromFolder(checked.root)
}

async function bindProjectFolder(projectId) {
  const owner = enrollmentController
  const account = localLogin.current
  const deviceId = account?.id || null
  if (!account?.id || !owner || profileSwitching) {
    dispatchProjectFolderBound({
      projectId,
      ok: false,
      cancelled: false,
      action: 'bind',
      folderName: null,
      path: null,
      deviceId,
      error: 'login-required',
    })
    openDeviceSettings()
    return { ok: false, error: 'login-required' }
  }
  const picked = await dialog.showOpenDialog(isAlive(mainWindow) ? mainWindow : undefined, {
    title: '为项目选择本机文件夹',
    properties: ['openDirectory'],
  })
  if (owner !== enrollmentController || account !== localLogin.current) {
    dispatchProjectFolderBound({
      projectId,
      ok: false,
      cancelled: false,
      action: 'bind',
      folderName: null,
      path: null,
      deviceId,
      error: 'profile-changed',
    })
    return { ok: false, error: 'profile-changed' }
  }
  if (picked.canceled || !picked.filePaths?.[0]) {
    dispatchProjectFolderBound({
      projectId,
      ok: false,
      cancelled: true,
      action: 'bind',
      folderName: null,
      path: null,
      deviceId,
      error: null,
    })
    return { ok: false, cancelled: true }
  }
  const checked = await validateProjectRoot(picked.filePaths[0], {
    home: app.getPath('home'),
    protectedRoots: [identityRoot(), app.getPath('userData')],
  })
  if (!checked.ok) {
    const errCode = (checked.code || 'invalid-path').toLowerCase().replace(/_/g, '-')
    dispatchProjectFolderBound({
      projectId,
      ok: false,
      cancelled: false,
      action: 'bind',
      folderName: null,
      path: null,
      deviceId,
      error: errCode,
    })
    void showMessage(mainWindow, {
      type: 'warning',
      title: '无法选择该文件夹',
      message: checked.message || '请选择具体的项目文件夹。',
    })
    return { ok: false, error: errCode }
  }
  const current = () => owner === enrollmentController && account === localLogin.current &&
    !profileSwitching && !isQuitting
  if (!current()) return { ok: false, error: 'profile-changed' }
  const projStore = ensureProjectRootsStore()
  const bound = await projStore.bindProject(projectId, checked.root)
  if (!current()) return { ok: false, error: 'profile-changed' }
  if (!bound.ok) {
    dispatchProjectFolderBound({
      projectId,
      ok: false,
      cancelled: false,
      action: 'bind',
      folderName: null,
      path: null,
      deviceId,
      error: bound.error || 'workspace-failed',
    })
    return bound
  }
  // Authorize directory with hotOnly=true so running local gateway is never restarted;
  // gateway reads OPENCLAUDE_PROJECT_ROOTS_FILE per turn automatically.
  const wsRes = await applyWorkspaceRoot(checked.root, { hotOnly: true })
  if (!current()) return { ok: false, error: 'profile-changed' }
  if (!wsRes.ok) {
    dispatchProjectFolderBound({
      projectId,
      ok: false,
      cancelled: false,
      action: 'bind',
      folderName: null,
      path: null,
      deviceId,
      error: wsRes.error || 'workspace-failed',
    })
    return wsRes
  }
  const synced = await syncProjectRootsToServer()
  if (!current()) return { ok: false, error: 'profile-changed' }
  dispatchProjectFolderBound({
    projectId,
    ok: synced.ok,
    cancelled: false,
    action: 'bind',
    folderName: bound.folderName,
    deviceId,
    error: synced.ok ? null : 'sync-failed',
  })
  return { ok: true, projectId, folderName: bound.folderName, path: checked.root }
}

async function unbindProjectFolder(projectId) {
  const deviceId = localLogin.current?.id || null
  if (!localLogin.current?.id || !enrollmentController || profileSwitching) {
    dispatchProjectFolderBound({
      projectId,
      ok: false,
      cancelled: false,
      action: 'unbind',
      folderName: null,
      path: null,
      deviceId,
      error: 'login-required',
    })
    return { ok: false, error: 'login-required' }
  }
  const account = localLogin.current
  const result = await ensureProjectRootsStore().unbindProject(projectId)
  if (account !== localLogin.current) return { ok: false, error: 'profile-changed' }
  const synced = await syncProjectRootsToServer()
  if (account !== localLogin.current) return { ok: false, error: 'profile-changed' }
  dispatchProjectFolderBound({
    projectId,
    ok: result.ok === true && synced.ok,
    cancelled: false,
    action: 'unbind',
    folderName: null,
    path: null,
    deviceId,
    error: !synced.ok ? 'sync-failed' : result.ok ? null : (result.error || 'workspace-failed'),
  })
  return result
}

async function revealProjectFolder(projectId) {
  if (!localLogin.current?.id || !enrollmentController) return { ok: false, error: 'login-required' }
  const boundPath = await ensureProjectRootsStore().getProjectPath(projectId)
  if (!boundPath) {
    void showMessage(mainWindow, {
      type: 'info',
      title: '未找到本机文件夹',
      message: '该项目在当前电脑上尚未关联本机文件夹。',
    })
    return { ok: false, error: 'not-found' }
  }
  try {
    const info = await stat(boundPath)
    if (!info.isDirectory()) throw new Error('not-directory')
    const errMsg = await shell.openPath(boundPath)
    if (errMsg) shell.showItemInFolder(boundPath)
    return { ok: true, path: boundPath }
  } catch {
    void showMessage(mainWindow, {
      type: 'warning',
      title: '文件夹不存在',
      message: '已关联的本机文件夹已移动或被删除，请在项目设置中重新选择。',
      detail: boundPath,
    })
    return { ok: false, error: 'not-found' }
  }
}

async function setRemoteAccessEnabled(enabled, { quiet = false } = {}) {
  const next = enabled === true
  const profileId = profileOriginRegistry.activeProfileId
  const account = localLogin.current
  if (localAction || profileSwitching) return { ok: false, error: 'busy' }
  if (!account?.id) return { ok: false, error: 'not-ready' }
  await desktopSettingsStore?.setRemoteAccessEnabled(next, profileId, account.id)
  if (profileId !== profileOriginRegistry.activeProfileId || account !== localLogin.current) return { ok: false, error: 'profile-changed' }
  const changed = account.remote !== next
  account.remote = next
  if (changed && hostSupervisor) {
    if (!next) syncHostApprovalMode()
    // Revoke the previous connection before changing scope, even when reconnect fails.
    await stopLocalAgentHost()
    if (account !== localLogin.current || profileSwitching) return { ok: false, error: 'profile-changed' }
    const restarted = await toggleLocalMode(true, true)
    if (!restarted.ok) {
      localStatus('failed')
      return restarted
    }
  }
  pushShellState()
  notifyLocalChange()
  syncHostApprovalMode()
  if (app.isReady?.()) installApplicationMenu()
  desktopTrayApi?.rebuild()
  if (!quiet) ensureAppLogger().info('remote_access_changed', { enabled: next, profileId })
  return { ok: true, remoteAccess: next }
}

function buildDiagnosticsReport() {
  const active = activeProfileForShell()
  const dlState = updateDownloader?.getState?.() ?? null
  return JSON.stringify(
    {
      app: 'Clarvy Desktop',
      version: typeof app.getVersion === 'function' ? app.getVersion() : '0.5.0',
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron || '',
      chrome: process.versions.chrome || '',
      node: process.versions.node || '',
      profile: {
        id: active.id,
        name: active.name,
        origin: active.origin,
        deployEnv: active.deployEnv,
      },
      local: {
        phase: localPhase,
        executionStage: execution?.stage ?? null,
        tunnelState,
        localMode: ensureLocalMode().mode,
        desiredLocal: ensureLocalMode().desired,
        remoteEnabled: localLogin.current?.remote === true,
        bootstrapReady: desktopBootstrapState?.ready === true,
        bootstrapDisabled: desktopBootstrapState?.disabled === true,
        bootstrapPinChanged: desktopBootstrapState?.pinChanged === true,
        gatewayState: lastGatewayState,
        hostError: lastHostError,
      },
      update: latestUpdateState
        ? {
            status: latestUpdateState.status,
            latestVersion: latestUpdateState.latestVersion || null,
            signed: latestUpdateState.signed === true,
            sha256: latestUpdateState.sha256 || null,
            downloadStatus: dlState?.status || 'idle',
            downloadErrorCode: dlState?.errorCode || null,
          }
        : null,
      timestamp: new Date().toISOString(),
    },
    null,
    2,
  )
}

function copyDiagnosticsToClipboard() {
  try {
    clipboard.writeText(buildDiagnosticsReport())
    return { ok: true }
  } catch {
    return { ok: false, error: 'clipboard-failed' }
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

async function applyWorkspaceRoot(rootPath, { hotOnly = false } = {}) {
  if (!localLogin.current?.id || profileSwitching || localAction) {
    return { ok: false, error: 'login-required', message: '请先完成登录和本机初始化，再选择项目文件夹。' }
  }
  const store = ensureWorkspaceStore()
  const checked = await validateProjectRoot(rootPath, {
    home: app.getPath('home'),
    protectedRoots: [identityRoot(), app.getPath('userData')],
  })
  if (!checked.ok || store !== workspaceStore) {
    return {
      ok: false,
      error: (checked.code || 'invalid-path').toLowerCase().replace(/_/g, '-'),
      message: checked.message || '请选择具体的项目文件夹。',
    }
  }
  const project = checked.root
  const result = await store.setWorkspace(project)
  if (store !== workspaceStore) return { ok: false, error: 'profile-changed', message: '服务器已切换，请重新操作。' }
  if (result.ok) {
    await desktopSettingsStore?.recordRecentWorkspace(project)
    if (app.isReady?.()) installApplicationMenu()
    desktopTrayApi?.rebuild()
    const inspected = await inspectWorkspaceRoots(result.roots || [])
    if (store !== workspaceStore || profileSwitching) return { ok: false, error: 'profile-changed' }
    if (!hostSupervisor) {
      if (localPhase !== 'paused') await toggleLocalMode(true, true)
    } else {
      // No-op/hot changes do not restart the gateway. Only actual process
      // transitions should arm the connection watchdog.
      hostSupervisor.setWorkspace?.(inspected.validRoots, { hotOnly })
    }
    if (result.path) {
      void snapshotWorkspace(result.path).then((snap) => {
        if (snap.warning) console.warn('[windows] git snapshot:', snap.warning)
      })
    }
    notifyLocalChange()
    return { ...result, workspaceItems: inspected.workspaceItems }
  }
  return result
}

async function relocateWorkspaceRoot(oldPath) {
  if (typeof oldPath !== 'string' || !oldPath.trim()) {
    return { ok: false, error: 'invalid-path', message: '路径无效。' }
  }
  const owner = enrollmentController
  if (!owner || !localLogin.current?.id || profileSwitching) {
    return { ok: false, error: 'login-required', message: '请先完成登录再重新选择文件夹位置。' }
  }
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: `重新授权「${path.basename(oldPath)}」的位置`,
    properties: ['openDirectory'],
  })
  if (owner !== enrollmentController) return { ok: false, error: 'profile-changed', message: '服务器已切换。' }
  if (picked.canceled || !picked.filePaths?.[0]) return { ok: false, error: 'cancelled' }

  const checked = await validateProjectRoot(picked.filePaths[0], {
    home: app.getPath('home'),
    protectedRoots: [identityRoot(), app.getPath('userData')],
  })
  if (!checked.ok) {
    return { ok: false, error: 'invalid-path', message: checked.message }
  }
  const nextPath = checked.root
  const store = ensureWorkspaceStore()
  const current = await store.getRoots()
  const needle = oldPath.trim().toLowerCase()
  const replaced = []
  const seen = new Set()
  for (const entry of current) {
    const candidate = entry.trim().toLowerCase() === needle ? nextPath : entry
    const key = candidate.trim().toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    replaced.push(candidate)
  }
  if (!seen.has(nextPath.toLowerCase())) replaced.unshift(nextPath)
  const target = store.filePath
  const temporaryPath = `${target}.tmp-${process.pid}-${Date.now()}`
  const body = `${JSON.stringify({ version: 1, roots: replaced }, null, 2)}\n`
  await mkdir(path.dirname(target), { recursive: true })
  try {
    await writeFile(temporaryPath, body, { encoding: 'utf8', mode: 0o600 })
    await rename(temporaryPath, target)
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {})
    throw error
  }
  if (store !== workspaceStore) return { ok: false, error: 'profile-changed', message: '服务器已切换。' }
  workspaceStore = null
  ensureWorkspaceStore()
  await ensureProjectRootsStore().replacePath(oldPath, nextPath)
  await desktopSettingsStore?.recordRecentWorkspace(nextPath)
  if (app.isReady?.()) installApplicationMenu()
  desktopTrayApi?.rebuild()
  void syncProjectRootsToServer()

  const inspected = await inspectWorkspaceRoots(replaced)
  if (!hostSupervisor && localPhase !== 'paused' && inspected.validRoots.length > 0) {
    await toggleLocalMode(true, true)
  } else if (hostSupervisor) {
    hostSupervisor.setWorkspace?.(inspected.validRoots)
  }
  notifyLocalChange()
  return { ok: true, roots: replaced, workspaceItems: inspected.workspaceItems }
}

async function removeWorkspaceRoot(rootPath) {
  if (typeof rootPath !== 'string' || rootPath.trim().length === 0) {
    return { ok: false, error: 'invalid-path', message: '路径无效。' }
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
  if (store !== workspaceStore) return { ok: false, error: 'profile-changed', message: '服务器已切换。' }
  workspaceStore = null
  const replacement = ensureWorkspaceStore()
  const account = localLogin.current
  const changed = () => account !== localLogin.current || replacement !== workspaceStore
  const removedBindings = await ensureProjectRootsStore().removePath(rootPath).catch(() => ({ changed: false }))
  if (removedBindings.changed) void syncProjectRootsToServer()
  const inspected = await inspectWorkspaceRoots(nextRoots)
  if (changed()) return { ok: false, error: 'profile-changed' }
  if (inspected.validRoots.length === 0 && localPhase !== 'paused') {
    await stopLocalAgentHost()
    if (changed()) return { ok: false, error: 'profile-changed' }
    if (!nextRoots.length && account?.sessionWorkspace) {
      account.sessionWorkspace = false
      await setSessionWorkspace(path.join(localAccountRoot(), account.id), false)
      if (changed()) return { ok: false, error: 'profile-changed' }
    }
    localStatus(nextRoots.length === 0 ? 'folder' : 'failed')
  } else {
    hostSupervisor?.setWorkspace?.(inspected.validRoots)
  }
  notifyLocalChange()
  return { ok: true, roots: nextRoots, workspaceItems: inspected.workspaceItems, removed: rootPath }
}
let appIdentityStore = null
let hostSupervisor = null
let profileSwitching = false
let restoringIdentity = false
let execution = null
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
const downloadProgressThrottle = createDownloadProgressThrottle(
  () => {
    updateTaskbarProgress()
    pushShellState()
  },
  { intervalMs: DOWNLOAD_PROGRESS_THROTTLE_MS },
)
let lastMenuSyncKey = null
let zoomPersistTimer = null
let pendingZoomPersist = null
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
  registerShellProtocol(desktopSession.protocol, { allowSmoke: smokeTest })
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
          title: APP_DISPLAY_NAME,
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
    case 'computer-stop':
      if (computer?.active) computer.stop()
      return true
    case 'preferences':
      void handlePreferences(trigger)
      return true
    case 'open-settings':
      return localLogin.current ? openProductSettings('devices') : openSettingsPanel('servers')
    case 'open-downloads':
      return openDownloadsPanel()
    case 'open-folder-project':
      void openProjectFromFolder()
      return true
    case 'open-project':
      void openNativeProject()
      return true
    case 'bind-project-folder':
      if (typeof trigger.projectId === 'string' && trigger.projectId) {
        void bindProjectFolder(trigger.projectId)
        return true
      }
      return false
    case 'unbind-project-folder':
      if (typeof trigger.projectId === 'string' && trigger.projectId) {
        void unbindProjectFolder(trigger.projectId)
        return true
      }
      return false
    case 'reveal-project-folder':
      if (typeof trigger.projectId === 'string' && trigger.projectId) {
        void revealProjectFolder(trigger.projectId)
        return true
      }
      return false
    case 'open-local-host':
      openDeviceSettings()
      return true
    case 'open-pilot':
      if (pilot) {
        pilot.open()
        return true
      }
      return false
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
      if (webContents === productWebContents && appOrigin === activePublicOrigin()) handleDesktopShellTrigger(trigger)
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
    title: `${APP_DISPLAY_NAME} - 预览`,
    backgroundColor: productBackgroundColor(nativeTheme.shouldUseDarkColors === true),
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
  if (windowKind === 'main' && typeof targetUrl === 'string' && targetUrl.startsWith('file://')) {
    event.preventDefault()
    try {
      const localPath = fileURLToPath(targetUrl)
      void classifyDroppedLocalPath(localPath)
        .then((dropped) => {
          if (dropped.kind === 'directory') void openDroppedFolder(dropped.path)
          else if (dropped.kind === 'file') {
            void forwardDroppedLocalFile(dropped.path, webContents)
              .then((result) => {
                const notice = describeDroppedFileError(result)
                if (notice && isAlive(mainWindow)) {
                  void showMessage(mainWindow, {
                    type: 'info',
                    title: notice.title,
                    message: notice.message,
                    detail: notice.detail,
                  })
                }
              })
              .catch(() => {})
          }
        })
        .catch(() => {})
    } catch {
      /* ignore malformed file url */
    }
    return 'deny'
  }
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
    title: `${APP_DISPLAY_NAME} - 安全授权`,
    backgroundColor: productBackgroundColor(nativeTheme.shouldUseDarkColors === true),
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
    oauth.setTitle(`${APP_DISPLAY_NAME} - 安全授权`)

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
      title: APP_DISPLAY_NAME,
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

function notifyDownloadBlocked(appOrigin, reason) {
  const page = productWebContents
  if (!page || page.isDestroyed() || !isPinnedOrigin(page.getURL(), appOrigin)) return
  void page.executeJavaScript(
    `window.dispatchEvent(new CustomEvent('clarvy:download-blocked', { detail: ${JSON.stringify(reason)} }))`,
  ).catch(() => {
    // The product view may be navigating away.
  })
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
      notifyDownloadBlocked(appOrigin, 'untrusted')
      return
    }

    const owner = BrowserWindow.fromWebContents(webContents) || mainWindow
    const filename = sanitizeWindowsFilename(item.getFilename())
    const isDangerous = downloadRisk(filename) === 'dangerous'
    if (
      isDangerous &&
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
      notifyDownloadBlocked(appOrigin, 'cancelled')
      return
    }

    const downloadsDir = app.getPath('downloads')
    const explicitSaveAs = consumeExplicitSaveAsUrl(candidateUrls)
    let directSavePath = null
    if (isDangerous || explicitSaveAs) {
      item.setSaveDialogOptions({
        title: '保存从简下载',
        defaultPath: path.join(downloadsDir, filename),
        buttonLabel: '保存',
      })
    } else {
      directSavePath = resolveUniqueDownloadPath(downloadsDir, filename)
      item.setSavePath(directSavePath)
    }

    const id = downloads.register({ fileName: filename, totalBytes: item.getTotalBytes() })
    activeDownloadProgress.set(id, {
      state: 'progressing',
      receivedBytes: 0,
      totalBytes: item.getTotalBytes(),
    })
    downloadProgressThrottle.flush()
    item.on('updated', (_updateEvent, state) => {
      const receivedBytes = item.getReceivedBytes()
      const totalBytes = item.getTotalBytes()
      downloads.update(id, { receivedBytes, totalBytes })
      activeDownloadProgress.set(id, { state, receivedBytes, totalBytes })
      if (state === 'interrupted') {
        downloadProgressThrottle.flush()
      } else {
        downloadProgressThrottle.schedule()
      }
    })
    item.once('done', (_doneEvent, state) => {
      if (state === 'completed') {
        const completed = downloads.complete(id, {
          filePath: item.getSavePath() || directSavePath || '',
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
            fileName: filename,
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
      downloadProgressThrottle.flush()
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
    getView: () => ({ state: localPhase, id: localLogin.current?.id, proof: isLocalBridgeOnline() ? localScope?.proof : null }),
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

function shellStateSnapshot(navigation = navigationSnapshot()) {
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
    navigation,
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
    settingsPanel,
    zoomFactor,
    platform: process.platform,
    appVersion: typeof app.getVersion === 'function' ? app.getVersion() : '0.5.0',
    activeProfile: activeProfileForShell(),
    profiles: listProfilesForShell(),
    oauthFeedback: lastOAuthFeedback,
    update: latestUpdateState,
    checkingUpdate,
    updateDownload: ensureUpdateDownloader().getState(),
  }
}

function pushShellState() {
  const navigation = navigationSnapshot()
  refreshApplicationMenuEnabled(navigation)
  const shellWebContents = shellView?.webContents
  if (!shellReady || !shellWebContents || shellWebContents.isDestroyed()) return
  shellWebContents.send(IPC_CHANNELS.state, shellStateSnapshot(navigation))
}

function layoutViews() {
  if (!isAlive(mainWindow) || !shellView || !productView) return
  const bounds = mainWindow.getContentBounds()
  const layout = calculateViewBounds(bounds, { shellMode })
  productView.setBounds(layout.product)
  shellView.setBounds(layout.shell)
  shellView.setVisible(shouldShowShell(shellMode))
}

function setShellMode(nextMode, { focusProductOnToolbar = false } = {}) {
  const normalized = normalizeShellMode(nextMode)
  shellMode = normalized

  if (downloadProgressThrottle.hasPending()) {
    downloadProgressThrottle.cancel()
    updateTaskbarProgress()
  }
  productView?.setVisible(shouldShowProduct(normalized))
  layoutViews()
  if (isModalShellMode(normalized)) {
    focusShell()
  } else if (focusProductOnToolbar) {
    focusProduct()
  }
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
      kind === 'offline' ? '网络连接不可用，请检查后重试。' : '页面暂时无法加载，请稍后重试。',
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

function reloadProduct({ ignoreCache = false } = {}) {
  if (!productWebContents || productWebContents.isDestroyed()) return false
  if (productState.error && productState.loading) return false
  if (!canFocusProduct(shellMode)) focusShell()
  // A failed initial navigation or a crashed view may have no reloadable URL.
  if (productState.error && !isPinnedOrigin(productWebContents.getURL(), activePublicOrigin())) {
    void loadProductUrl(smokeTest ? SMOKE_PRODUCT_URL : activePublicOrigin() + '/')
    return true
  }
  markProductLoading()
  if (ignoreCache && typeof productWebContents.reloadIgnoringCache === 'function') {
    productWebContents.reloadIgnoringCache()
  } else {
    productWebContents.reload()
  }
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

function flushPendingZoomPersist() {
  if (zoomPersistTimer) {
    clearTimeout(zoomPersistTimer)
    zoomPersistTimer = null
  }
  const pending = pendingZoomPersist
  pendingZoomPersist = null
  if (!pending || smokeTest || !desktopSettingsStore) return
  void desktopSettingsStore.setZoomFactor(pending.zoomFactor, pending.profileId).catch(() => {})
}

function scheduleZoomPersist(profileId, zoomFactor, { immediate = false } = {}) {
  if (smokeTest || !desktopSettingsStore || !profileId) return
  pendingZoomPersist = { profileId, zoomFactor }
  if (immediate) {
    flushPendingZoomPersist()
    return
  }
  if (zoomPersistTimer) clearTimeout(zoomPersistTimer)
  zoomPersistTimer = setTimeout(() => {
    flushPendingZoomPersist()
  }, ZOOM_PERSIST_DEBOUNCE_MS)
  zoomPersistTimer.unref?.()
}

function persistedZoomFactorForActiveProfile() {
  const profileId = profileOriginRegistry.activeProfileId
  if (pendingZoomPersist && pendingZoomPersist.profileId === profileId) {
    return pendingZoomPersist.zoomFactor
  }
  return normalizeZoomFactor(desktopSettingsStore?.getZoomFactorForProfile(profileId))
}

function applyPersistedProductZoom(webContents, { isSmoke = false } = {}) {
  if (isSmoke || !webContents || webContents.isDestroyed()) return DEFAULT_ZOOM_FACTOR
  const factor = persistedZoomFactorForActiveProfile()
  try {
    webContents.setZoomFactor(factor)
  } catch {
    /* best effort */
  }
  return factor
}

function setProductZoom(nextFactor, { immediate = false } = {}) {
  if (!productWebContents || productWebContents.isDestroyed()) return false
  const normalized = normalizeZoomFactor(nextFactor)
  productWebContents.setZoomFactor(normalized)
  scheduleZoomPersist(profileOriginRegistry.activeProfileId, normalized, {
    immediate: immediate || normalized === DEFAULT_ZOOM_FACTOR,
  })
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
    return true
  }
  showMainWindow()
  return executeShellCommand({ type: 'downloads-open' })
}

function openSettingsPanel(panel = 'servers') {
  settingsPanel = panel === 'update' ? 'update' : 'servers'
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

function openProductSettings(section) {
  if (!isAlive(mainWindow)) {
    void ensureNormalMainWindow().then(() => {
      if (isAlive(mainWindow)) openProductSettings(section)
    })
    return true
  }
  showMainWindow()
  if (productState.error || !productWebContents || productWebContents.isDestroyed()) {
    return openSettingsPanel()
  }
  if (shellMode !== 'toolbar') setShellMode('toolbar', { focusProductOnToolbar: true })
  else focusProduct()
  const isMac = process.platform === 'darwin'
  void productWebContents
    .executeJavaScript(
      `(() => {
        const custom = new CustomEvent('clarvy:open-settings', { cancelable: true, detail: ${JSON.stringify(section === 'devices' ? { section } : {})} });
        if (!window.dispatchEvent(custom)) return true;
        const primary = new KeyboardEvent('keydown', {
          key: ',', code: 'Comma',
          metaKey: ${isMac ? 'true' : 'false'},
          ctrlKey: ${isMac ? 'false' : 'true'},
          shiftKey: false, bubbles: true, cancelable: true,
        });
        if (!window.dispatchEvent(primary)) return true;
        const fallback = new KeyboardEvent('keydown', {
          key: ',', code: 'Comma',
          metaKey: ${isMac ? 'true' : 'false'},
          ctrlKey: ${isMac ? 'false' : 'true'},
          shiftKey: true, bubbles: true, cancelable: true,
        });
        return !window.dispatchEvent(fallback);
      })()`,
    )
    .then(handled => { if (!handled) openSettingsPanel('servers') })
    .catch(() => {})
  return true
}

function showAboutDialog() {
  const version = typeof app.getVersion === 'function' ? app.getVersion() : '0.5.0'
  const active = activeProfileForShell()
  const detailLines =
    active.id === 'prod'
      ? [`当前服务：${active.name}`]
      : [`当前服务：${active.name}`, `服务地址：${active.origin}`]
  void showMessage(mainWindow, {
    type: 'info',
    title: '关于从简',
    message: `从简桌面版 v${version}`,
    detail: detailLines.join('\n'),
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
    reload: () => reloadProduct(),
    home: homeProduct,
    zoomIn: () => adjustProductZoom(ZOOM_STEP),
    zoomOut: () => adjustProductZoom(-ZOOM_STEP),
    zoomReset: () => setProductZoom(DEFAULT_ZOOM_FACTOR, { immediate: true }),
    openDownloads: openDownloadsPanel,
    openDownloadsFolder,
    openProject: () => void openProjectFromFolder(),
    openRecentProject: (folderPath) => void openRecentProject(folderPath),
    openPilot: pilot ? () => pilot.open() : undefined,
    pilotShortcut: pilot?.registered === true,
    openMainSettings: () => openProductSettings(),
    openSettings: () => openProductSettings(),
    checkUpdates: () => {
      void checkUpdatesQuietly({ openSettingsOnFinish: true })
    },
    installUpdate: () => {
      void installDownloadedUpdate()
    },
    showAbout: () => showAboutDialog(),
  }
}

function menuSyncKey(navigation) {
  return `${shellMode}:${navigation?.canGoBack === true}:${navigation?.canGoForward === true}`
}

function refreshApplicationMenuEnabled(navigation = navigationSnapshot(), { force = false } = {}) {
  if (!applicationMenu) return false
  const nextKey = menuSyncKey(navigation)
  if (!force && nextKey === lastMenuSyncKey) return false
  lastMenuSyncKey = nextKey
  applyNavigationEnabled(applicationMenu, navigation)
  return true
}

function installApplicationMenu() {
  const navigation = navigationSnapshot()
  applicationMenu = Menu.buildFromTemplate(
    buildApplicationMenuTemplate({
      platform: process.platform,
      actions: menuActions(),
      navigation,
      settings: { autoLaunch: desktopSettingsStore?.autoLaunch === true },
      recentWorkspaces: desktopSettingsStore?.recentWorkspaces || [],
      update: latestUpdateState,
      updateDownload: updateDownloader?.getState?.() ?? null,
    }),
  )
  lastMenuSyncKey = menuSyncKey(navigation)
  Menu.setApplicationMenu(applicationMenu)
}

function desktopActions(source = 'product') {
  return {
    back: goBack,
    forward: goForward,
    ...(source === 'product' ? {
      openDownloads: openDownloadsPanel,
      openProject: () => void openProjectFromFolder(),
      openMainSettings: openProductSettings,
      openSettings: openProductSettings,
    } : {}),
    reload: () => reloadProduct(),
    reloadIgnoringCache: () => reloadProduct({ ignoreCache: true }),
    zoomIn: () => adjustProductZoom(ZOOM_STEP),
    zoomOut: () => adjustProductZoom(-ZOOM_STEP),
    zoomReset: () => setProductZoom(DEFAULT_ZOOM_FACTOR, { immediate: true }),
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
      recentWorkspaces: desktopSettingsStore?.recentWorkspaces || [],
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
      title: APP_DISPLAY_NAME,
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
      settingsPanel = 'servers'
      setShellMode('settings')
      return true
    case 'settings-close': {
      const nextMode = shellModeAfterSettingsClose(productState)
      setShellMode(nextMode, { focusProductOnToolbar: nextMode === 'toolbar' })
      return true
    }
    case 'open-local-settings':
      openDeviceSettings()
      return true
    case 'open-pilot':
      if (pilot) {
        pilot.open()
        return true
      }
      return false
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
    onSaveAsRequest: markExplicitSaveAsUrl,
  })
  if (!isSmoke) {
    webContents.on('focus', () => {
      if (isAlive(mainWindow) && (mainWindow.isMinimized() || !mainWindow.isVisible())) {
        showMainWindow()
      }
    })
    webContents.on('did-change-theme-color', (_event, color) => {
      if (current()) syncProductThemeColor(color, webContents)
    })
  }

  const current = () => productWebContents === webContents && !webContents.isDestroyed()
  let failedNavigation = false
  let initialZoomRestored = false
  webContents.on('dom-ready', () => {
    if (!current() || initialZoomRestored) return
    initialZoomRestored = true
    applyPersistedProductZoom(webContents, { isSmoke })
    pushShellState()
  })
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
      if (!isSmoke && isPinnedOrigin(webContents.getURL(), appOrigin)) {
        void webContents.executeJavaScript(buildProductDropBridgeScript()).catch(() => {})
        if (pendingApprovals.size) syncPrivateApprovals()
      }
    }
  })
  webContents.on('did-navigate', pushShellState)
  webContents.on('did-navigate-in-page', pushShellState)
  webContents.on('did-fail-load', (_event, errorCode, _description, validatedUrl, isMainFrame) => {
    if (!current() || !isMainFrame || errorCode === -3) return
    if (isSmoke || isPinnedOrigin(validatedUrl, appOrigin)) {
      failedNavigation = true
      const offlineCodes = new Set([-2, -6, -7, -21, -100, -101, -102, -105, -106, -109, -118])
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
    applyAllSurfacesTheme()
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

  window.on('show', () => {
    desktopTrayApi?.rebuild()
  })
  window.on('hide', () => {
    desktopTrayApi?.rebuild()
  })
  window.on('focus', () => {
    if (smokeTest || smokeLocalHost || isQuitting) return
    const nowMs = Date.now()
    if (nowMs - lastFocusUpdateCheckAt >= UPDATE_FOCUS_THROTTLE_MS) {
      lastFocusUpdateCheckAt = nowMs
      void checkUpdatesQuietly()
    }
  })
  window.on('close', (event) => {
    const remoteAccess = isRemoteAccessActive()
    const localBridgeActive = isLocalBridgeOnline()
    if (
      shouldHideInsteadOfClose({
        isQuitting,
        closeToTray: desktopSettingsStore?.closeToTray === true,
        closeToTrayExplicit: desktopSettingsStore?.closeToTrayExplicit === true,
        remoteAccess,
        localBridgeActive,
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
      if (
        !shownTrayMinimizeNotice &&
        !smokeTest &&
        !smokeLocalHost &&
        (remoteAccess || localBridgeActive) &&
        typeof Notification === 'function' &&
        (typeof Notification.isSupported !== 'function' || Notification.isSupported())
      ) {
        shownTrayMinimizeNotice = true
        let notification = null
        try {
          notification = new Notification({
            title: '从简仍在后台托盘运行',
            body: remoteAccess
              ? '已最小化到系统托盘以保持跨设备访问在线；右键托盘图标可选择「退出从简」。'
              : '已最小化到系统托盘以保持本机连接在线；右键托盘图标可选择「退出从简」。',
          })
          notification.on?.('click', () => showMainWindow())
          retainNotification(notification, liveNotifications, {
            releaseOnClose: shouldReleaseNotificationOnClose(process.platform),
          })
          notification.show?.()
        } catch {
          if (notification) liveNotifications.delete(notification)
        }
      }
      return
    }
    closeAuxiliaryWindows()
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
    dark: nativeTheme.shouldUseDarkColors === true,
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
  applyPersistedProductZoom(localProductView.webContents, { isSmoke })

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
  const shellLoad = localShellView.webContents.loadURL(SHELL_URL)
  if (isSmoke) {
    try {
      await shellLoad
    } catch (error) {
      window.close()
      throw error
    }
  } else {
    void shellLoad.catch((error) => {
      console.warn('[windows] shell view load failed:', error instanceof Error ? error.message : String(error))
    })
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

// The old local-host URL remains a deep link, never a second window.
function openDeviceSettings() {
  return openProductSettings('devices')
}

function preferencesOwner() {
  const page = productWebContents
  const origin = activePublicOrigin()
  if (!page || page.isDestroyed() || profileSwitching || isQuitting || !isPinnedOrigin(page.getURL(), origin)) return null
  return { page, origin, account: localLogin.current, device: localLogin.current?.id, enrollment: enrollmentController }
}

const handlePreferences = createDesktopPreferencesBridge({
  owner: preferencesOwner,
  async snapshot() {
    const account = localLogin.current
    const roots = account?.id ? await ensureWorkspaceStore().getRoots() : []
    const { workspaceItems } = await inspectWorkspaceRoots(roots)
    return {
      signedIn: Boolean(account),
      phase: desktopBootstrapState?.pinChanged ? 'pin-changed' : localPhase,
      message: lastHostError?.code === 'LOCAL_SETUP' ? lastHostError.message : '',
      remoteAccess: isRemoteAccessActive(),
      autoLaunch: desktopSettingsStore?.autoLaunch === true,
      closeToTray: desktopSettingsStore?.shouldKeepInTray({ localBridgeActive: isLocalBridgeOnline() }) === true,
      permissionMode: account?.permissionMode || 'default',
      workspaceItems,
    }
  },
  perform: performPreference,
  reply({ page, origin }, receipt) {
    const code = `if (location.origin === ${JSON.stringify(origin)}) window.dispatchEvent(new CustomEvent('clarvy:desktop-preferences', { detail: ${JSON.stringify(receipt)} }))`
    void page.executeJavaScript(code).catch(() => {})
  },
})

async function performPreference(op, folder, current) {
  const account = localLogin.current
  const cancelled = { ok: false, error: 'cancelled' }
  const confirm = async (message, detail, button) => {
    const result = await showMessage(mainWindow, {
      type: 'question', message, detail, buttons: ['取消', button], defaultId: 0, cancelId: 0,
    })
    return result.response === 1 && current()
  }
  // Do not accept background document writes, direct paths or elevated
  // permissions from a product script. All grants use a native affordance.
  if (!isAlive(mainWindow) || !mainWindow.isFocused() || shellMode !== 'toolbar') return cancelled
  if (op === 'servers') return openSettingsPanel('servers')
  if (op === 'update') return checkUpdatesQuietly({ openSettingsOnFinish: true })
  if (op === 'diagnostics') return copyDiagnosticsToClipboard()
  if (op === 'autostart-on' || op === 'autostart-off') {
    if (op === 'autostart-on' && !await confirm('登录系统后自动启动从简？', '可在设置中随时关闭。', '开启')) return cancelled
    return setAutoLaunchEnabled(op === 'autostart-on')
  }
  if (op === 'tray-on' || op === 'tray-off') return setCloseToTrayEnabled(op === 'tray-on')
  if (!account || localAction) return { ok: false, error: 'not-ready' }
  if (op === 'rebind' && desktopBootstrapState?.pinChanged) {
    if (!await confirm('重新绑定这台电脑？', '服务器身份已更改。请先核实服务器地址和变更原因。', '重新绑定')) return cancelled
    return rebindLocalDevice()
  }
  if (op === 'connect' && (!account.id || localPhase === 'revoked')) return enrollmentController?.start()
  if (!account.id) return { ok: false, error: 'not-ready' }
  switch (op) {
    case 'automatic':
    case 'full-access': {
      const mode = op === 'full-access' ? 'bypassPermissions' : 'default'
      if (mode === account.permissionMode) return
      if (mode === 'bypassPermissions' && !await confirm('完全允许本机操作？',
        'Agent 可在已授权范围内直接修改文件、执行命令，不再逐项询问。此设置也适用于获准从其他设备发来的任务。',
        '完全允许')) return cancelled
      const saved = await savePermissionMode(path.join(localAccountRoot(), account.id), mode)
      if (!current()) return cancelled
      account.permissionMode = saved
      if (syncHostApprovalMode() === false && hostSupervisor?.isRunning()) {
        // Never leave a running, more-permissive process behind a failed revoke.
        await stopLocalAgentHost()
        if (!current()) return cancelled
        localStatus('failed')
        return { ok: false, message: '设置已保存，请重新连接这台电脑以应用。' }
      }
      return
    }
    case 'remote-on':
    case 'remote-off':
      if (account.remote === (op === 'remote-on')) return
      if (op === 'remote-on' && !await confirm('允许同账号跨设备访问？',
        '同账号网页端和其他设备可向此电脑发送本机任务、审批应用操作或共享截图。仅在你信任这些设备时开启。', '开启')) return cancelled
      return setRemoteAccessEnabled(op === 'remote-on')
    case 'connect': {
      const roots = await ensureWorkspaceStore().getRoots()
      if (!current() || !account.id) return cancelled
      if (!roots.length && !account.sessionWorkspace) {
        if (!await confirm('启用这台电脑？',
          '本机任务使用独立的对话目录，无需选择项目文件夹。首次查看应用或共享窗口截图时会在对话中向你确认。', '启用')) return cancelled
        await setSessionWorkspace(path.join(localAccountRoot(), account.id), true)
        if (!current()) return cancelled
        account.sessionWorkspace = true
      } else if (localPhase === 'paused' && !await confirm('启用这台电脑？',
        '恢复本机任务。首次操作应用和共享截图仍需确认。', '启用')) return cancelled
      return toggleLocalMode(true, true)
    }
    case 'pause':
      if (!await confirm('暂停使用这台电脑？', '这会中断正在执行的本机任务。文件和授权都会保留。', '暂停')) return cancelled
      return toggleLocalMode(false)
    case 'add-folder': {
      const picked = await dialog.showOpenDialog(mainWindow, {
        title: '选择要授权的文件夹', buttonLabel: '允许访问', properties: ['openDirectory'],
      })
      if (!current() || picked.canceled || !picked.filePaths?.[0]) return cancelled
      return applyWorkspaceRoot(picked.filePaths[0])
    }
    case 'remove-folder':
      if (!await confirm('移除文件夹授权？', `${folder}\n移除后会取消相关项目的关联，不会删除本地文件。`, '移除授权')) return cancelled
      return removeWorkspaceRoot(folder)
    case 'relocate-folder':
      return relocateWorkspaceRoot(folder)
    default:
      return { ok: false, error: 'invalid-action' }
  }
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
  // can only be replaced after an explicit action in a native confirmation.
  controller.start = async () => {
    if (!isCurrent()) throw new Error('服务器已切换')
    const repair = localPhase === 'revoked'
    if (repair) {
      const answer = await dialog.showMessageBox(mainWindow, {
        type: 'question', message: '重新授权这台电脑？', detail: '之前的设备已撤销。仅限本机使用。',
        buttons: ['取消', '重新授权'], cancelId: 0, defaultId: 0,
      })
      if (answer.response !== 1 || !isCurrent()) return { ok: false, error: 'cancelled' }
    }
    await localLogin.retry(repair)
    return {}
  }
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
      name: prevMeta.name || result.data.instanceName || (activeId === 'prod' ? DEFAULT_OFFICIAL_PROFILE_NAME : activeId),
      deployEnv: result.data.deployEnv || prevMeta.deployEnv || 'prod',
    })
    pushShellState()
  }
  return result
}

function resolveUpdatesDirectory() {
  return path.join(clarvyUserDataPath(), 'updates')
}

function notifyUpdateReady(downloadState) {
  if (smokeTest || smokeLocalHost || typeof Notification !== 'function') return
  if (typeof Notification.isSupported === 'function' && !Notification.isSupported()) return
  const release = latestUpdateState
  const rawVersion = downloadState?.targetVersion || latestUpdateState?.latestVersion || ''
  const versionTag = rawVersion ? `v${String(rawVersion).replace(/^v/i, '')}` : '新版本'
  let notification = null
  try {
    notification = new Notification({
      title: APP_DISPLAY_NAME,
      body: `从简 ${versionTag} 已下载并校验，点击查看更新`,
    })
    if (typeof notification.on === 'function') {
      notification.on('click', () => {
        showMainWindow()
        if (release === latestUpdateState && matchesDownloadedRelease(release, updateDownloader?.getState(), activePublicOrigin())) {
          void installDownloadedUpdate()
        } else {
          openSettingsPanel('update')
        }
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
    fetchImpl: createElectronUpdateFetch(net),
    platform: process.platform,
    arch: process.arch,
    spawnImpl: spawn,
    openPathImpl: (filePath) => shell.openPath(filePath),
    showItemInFolderImpl: (filePath) => shell.showItemInFolder(filePath),
    onStateChange: (nextState, prevState) => {
      pushShellState()
      const statusChanged = nextState.status !== prevState?.status
      if (statusChanged) {
        if (!profileSwitching && !isQuitting) {
          if (nextState.status === 'error') updateRecovery.failed(nextState.errorCode)
          if (nextState.status === 'ready') updateRecovery.reset()
          notifyDesktopUpdateState()
        }
        if (app.isReady?.()) installApplicationMenu()
        desktopTrayApi?.rebuild()
      }
      if (
        !profileSwitching && !isQuitting && nextState.status === 'ready' &&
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
  updateRecovery.checking()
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
  const valid = () => !checkingUpdate && !profileSwitching && !isQuitting && latestUpdateState === release &&
    matchesDownloadedRelease(release, downloader.getState(), activePublicOrigin())
  if (confirmingInstall || !valid()) return { ok: false, error: '请重新检查更新。' }
  const busy = () => computer?.active || localAction || pendingApprovals.size > 0
  const receipt = installReceipt(resolveUpdatesDirectory())
  confirmingInstall = true
  let marked = false
  try {
    if (busy()) {
      await dialog.showMessageBox({ type: 'info', title: '更新从简',
        message: '本机还有操作或审批正在进行，请完成后再更新。', buttons: ['知道了'] })
      return { ok: false, cancelled: true }
    }
    const currentVersion = app.getVersion()
    const installed = await inspectInstalledApp({ isPackaged: app.isPackaged })
    if (!valid()) return { ok: false, error: 'profile-changed' }
    const mode = installationMode(release, installTarget, installed.status, currentVersion)
    if (mode === 'blocked' || !app.isPackaged) {
      await dialog.showMessageBox({ type: 'warning', title: '更新从简',
        message: '无法确认应用的签名或发行身份，已停止安装。当前版本可继续使用。', buttons: ['知道了'] })
      return { ok: false, cancelled: true }
    }
    const automatic = mode === 'automatic'
    const action = automatic ? '重启并更新' : '打开安装包'
    const detail = automatic ? '将校验发布者身份并在退出后更新。'
      : (release.signed ? '' : '这是未签名内测包。') +
        (process.platform === 'darwin' ? '请将从简拖入“应用程序”完成安装。' : '请按安装向导完成更新。')
    const choice = await dialog.showMessageBox({
      type: release.signed ? 'question' : 'warning', title: '更新从简',
      message: `更新至从简 ${release.latestVersion}？`,
      detail: `${detail}请先保存文件并等待本机任务完成。`,
      buttons: ['稍后', action], cancelId: 0, defaultId: release.signed ? 1 : 0, noLink: true,
    })
    if (choice.response !== 1 || !valid() || busy()) return { ok: false, cancelled: true }
    if (automatic) {
      await receipt.mark(release.latestVersion)
      marked = true
      if (!valid() || busy()) return { ok: false, cancelled: true }
    }
    const result = await downloader.installUpdate({
      ...(automatic ? { automatic: { isPackaged: app.isPackaged, currentVersion, release } } : { manualRelease: release }),
      mayInstall: () => !busy() && !isQuitting && !profileSwitching && latestUpdateState === release,
      stopHost: () => stopLocalAgentHost(),
      quitApp: quitApplication,
    })
    if (result.ok) marked = false
    if (!result.ok && !isQuitting) openSettingsPanel('update')
    return result
  } catch {
    return { ok: false, error: '无法开始更新，请重试。' }
  } finally {
    if (marked) await receipt.clear().catch(() => {})
    confirmingInstall = false
  }
}

async function checkUpdatesQuietly({ openSettingsOnFinish = false, manual = openSettingsOnFinish } = {}) {
  if (openSettingsOnFinish) openSettingsPanel('update')
  const downloader = ensureUpdateDownloader()
  if (checkingUpdate || isQuitting || profileSwitching || confirmingInstall || ['downloading', 'verifying', 'installing'].includes(downloader.getState().status)) {
    return { ok: false, error: '请等待当前操作完成。' }
  }
  if (manual) updateRecovery.reset()
  else updateRecovery.checking()
  const generation = ++updateCheckGeneration
  const instance = profileOriginRegistry.activeInstanceUid
  const isCurrent = () => !isQuitting && generation === updateCheckGeneration && instance === profileOriginRegistry.activeInstanceUid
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
    const unavailable = !result.ok || Boolean(result.releaseError)
    if (unavailable) {
      updateRecovery.failed('NETWORK_ERROR')
      // A transient check failure must not discard a previously verified download.
      if (matchesDownloadedRelease(latestUpdateState, previous, activePublicOrigin())) return result
    } else if (!result.canDownloadInApp) {
      if (result.newerRelease && !result.externalOnly) updateRecovery.failed('HTTP_ERROR')
      else updateRecovery.reset()
    }
    if (result.canDownloadInApp) {
      result.installMode = 'manual'
      if (result.signed && result.commercialFeed) {
        const installed = await inspectInstalledApp({ isPackaged: app.isPackaged })
        if (!isCurrent()) return { ok: false, error: 'profile-changed' }
        result.installMode = installationMode(result, installTarget, installed.status, app.getVersion())
      }
    }
    if (previous.status === 'error' || (previous.status === 'ready' &&
        (!result.canDownloadInApp || previous.actualSha256 !== result.sha256 ||
         previous.targetVersion !== result.latestVersion))) {
      await downloader.reset()
      if (!isCurrent()) return { ok: false, error: 'profile-changed' }
    }
    latestUpdateState = result
    notifyDesktopUpdateState()
    if (isCurrent()) {
      checkingUpdate = false
    }
    if (result.updateAvailable && result.newerRelease !== false && result.canDownloadInApp === true) {
      if (!smokeTest && !smokeLocalHost && updateRecovery.allows(result.latestVersion) && downloader.getState().status === 'idle') {
        void startInAppUpdateDownload()
      }
    } else {
      notifyUpdateAvailableQuietly(result)
    }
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
      body: JSON.stringify(routingRequest(mode, deviceId)),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) return { ok: false, status: response.status }
    const reply = await response.json()
    if (!confirmsRoute(reply, mode, deviceId) || owner !== enrollmentController ||
        owner.getStatus().deviceId !== deviceId) return { ok: false, error: 'routing-not-confirmed' }
    // A constant, non-privileged invalidation only. The product re-reads the
    // authenticated device API; no device details are injected into the page.
    const target = productWebContents
    if (target && !target.isDestroyed() &&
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
function syncRequestedRoute(mode, controller, canSend = () => true) {
  const write = routingTail.then(async () => {
    if (controller !== enrollmentController || !controller) return false
    if (!canSend()) return null
    const active = execution
    const result = await syncDesktopRoutingMode(mode)
    if (controller !== enrollmentController || active !== execution) return false
    routingError = !result.ok
    return result.ok
  })
  routingTail = write.catch(() => false)
  return write
}

async function stopLocalAgentHost() {
  if (computer?.active) computer.stop()
  clearLocalTimers()
  localScope = null
  powerBridge?.setPollingActive?.(false)
  const sup = hostSupervisor
  hostSupervisor = null
  execution?.cancel()
  execution = null
  routingError = false
  for (const item of pendingApprovals.list()) {
    pendingApprovals.take(item.opId)
    sup?.sendApprovalResult(item.opId, false)
  }
  syncPrivateApprovals()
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
}

async function handleFallbackCloud(reason = 'user', { syncRemote = true } = {}) {
  const owner = enrollmentController
  if (!owner || profileSwitching) return { ok: false, error: 'profile-changed' }
  // Pausing stops the tunnel, but must not silently change the saved switch.
  localStatus('paused')
  const result = ensureLocalMode().fallbackCloud(reason)
  lastHostError = null
  await desktopSettingsStore?.setLocalModeEnabled(false)
  if (owner !== enrollmentController) return { ok: false, error: 'profile-changed' }
  await stopLocalAgentHost()
  const synced = syncRemote ? await syncRequestedRoute('cloud', owner) : true
  desktopTrayApi?.rebuild()
  pushShellState()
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
      openDeviceSettings()
      return { ok: false, error: 'not-ready', message: desktopBootstrapState?.message }
    }
    if (!desktopHostConfig().ready) await loadDesktopBootstrap()
    if (owner !== enrollmentController || !desktopHostConfig().ready || desktopBootstrapState?.disabled) {
      return { ok: false, error: 'not-ready', message: '暂时无法连接本机服务，请检查网络后重试。' }
    }
    const roots = await ensureWorkspaceStore().getRoots()
    if (owner !== enrollmentController) return { ok: false, error: 'profile-changed' }
    if (!roots.length && !localLogin.current?.sessionWorkspace) {
      localStatus('folder')
      if (!quiet) void openNativeProject()
      return { ok: true, mode: 'folder' }
    }
    const inspected = await inspectWorkspaceRoots(roots)
    if (owner !== enrollmentController) return { ok: false, error: 'profile-changed' }
    if (roots.length > 0 && inspected.validRoots.length === 0) {
      lastHostError = {
        code: 'PROJECT_MOVED',
        message: '已授权的项目文件夹均已移动、删除或无法访问。请重新选择位置，或移除后添加新文件夹。',
      }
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
    connectionWatch(owner)
    tunnelState = 'connecting'
    installLocalAgentHost(inspected.validRoots)
    desktopTrayApi?.rebuild()
    pushShellState()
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
  execution?.cancel()
  execution = null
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
    dark: nativeTheme.shouldUseDarkColors === true,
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
  applyPersistedProductZoom(nextView.webContents, { isSmoke: false })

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
  updateRecovery.reset()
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
  closeAuxiliaryWindows()
  downloads.clear()
  activeDownloadProgress.clear()
  downloadProgressThrottle.cancel()
  flushPendingZoomPersist()
  updateTaskbarProgress()
  await localLogin.clear()
  // Stop the old process before changing its origin. No pending approval,
  // folder picker, credential or late callback can cross the boundary.
  enrollmentController = null
  ensureLocalMode().disableLocal('profile-change')
  await stopLocalAgentHost()
  workspaceStore = null
  projectRootsStore = null
  appIdentityStore = null
  lastHostError = null
  desktopBootstrapState = null
  localModeController = null
  lastOAuthFeedback = null
  lastNotifiedUpdateVersion = null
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
  return { ok: true, profile: activeProfileForShell() }
}

function normalizeOriginInput(rawOrigin) {
  if (typeof rawOrigin !== 'string') return ''
  const trimmed = rawOrigin.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.username || parsed.password) return trimmed
    return parsed.origin
  } catch {
    return trimmed
  }
}

async function addCustomProfile({ id, name, origin, deployEnv } = {}) {
  const canonical = validateProfileOrigin(normalizeOriginInput(origin))
  if (!canonical) {
    return { ok: false, error: '请输入有效的 HTTPS 服务地址' }
  }
  if (app.isPackaged && !canonical.startsWith('https://')) {
    return { ok: false, error: '仅支持添加安全的 HTTPS 服务地址' }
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
  if (!probed?.ok) {
    return {
      ok: false,
      error: '无法连接到该服务器，或该地址不是有效的从简服务器，请检查地址和网络后重试。',
    }
  }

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
  } catch {
    // Another window may have registered this origin during bootstrap.
    return { ok: false, error: profileOriginRegistry.profileIdForOrigin(canonical)
      ? '此服务已添加，请从服务列表中选择。'
      : '暂时无法添加服务，请检查服务地址。' }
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
    return { ok: false, error: '无法移除默认官方服务' }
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
    try {
      const removedSession = session.fromPartition(
        partitionForProfile(removed.id, removed.instanceUid),
      )
      await Promise.allSettled([
        removedSession.clearStorageData(),
        removedSession.clearCache(),
      ])
    } catch {
      /* best-effort Chromium partition cleanup */
    }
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
      if (!smokeTest && !smokeLocalHost && app.isReady?.()) {
        showMainWindow()
        const detailMap = {
          'unknown-state': '该授权链接已过期或已使用，请重新发起操作。',
          'expired-state': '该授权链接已过期，请重新发起操作。',
          'unknown-profile': '链接指向的服务器尚未在桌面端配置。',
          'invalid-url': '链接格式无效，无法打开。',
        }
        const detail = detailMap[reason] || '该链接无效或已过期，请从最新页面重新打开。'
        void showMessage(mainWindow, {
          type: 'warning',
          title: '无法打开链接',
          message: '未能处理外部链接',
          detail,
        }).catch(() => {})
      }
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

async function loadDesktopSettingsAndProfiles() {
  if (smokeTest || desktopSettingsStore) return
  desktopSettingsStore = new DesktopSettingsStore({
    userDataPath: app.getPath('userData'),
    onError: (error) => console.error('[windows] desktop settings save failed:', error.message),
  })
  await desktopSettingsStore.load()
  await desktopSettingsStore.applyInstallTarget(installTarget)
  await restorePersistedProfiles()
  profilesReady = true
  applyAutoLaunchSetting(desktopSettingsStore.autoLaunch)
}

async function installDesktopTray() {
  if (smokeTest || desktopTrayApi) return
  await loadDesktopSettingsAndProfiles()
  const icon = await loadTrayIcon(nativeImage, {
    app,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    moduleDir: __dirname,
    resourcesPath: process.resourcesPath,
    platform: process.platform,
  })
  if (isQuitting || desktopTrayApi) return
  desktopTrayApi = createDesktopTray({
    Tray,
    Menu,
    icon,
    tooltip: '从简',
    getState: () => ({
      computerActive: computer?.active === true,
      windowVisible: isAlive(mainWindow) && mainWindow.isVisible(),
      closeToTray: desktopSettingsStore?.closeToTray === true,
      autoLaunch: desktopSettingsStore?.autoLaunch === true,
      tunnelState,
      localModeEnabled: ensureLocalMode().desired,
      localMode: ensureLocalMode().mode,
      executionReady: isLocalBridgeOnline(),
      localPhase,
      remoteAccess: isRemoteAccessActive(),
      recentWorkspaces: desktopSettingsStore?.recentWorkspaces || [],
      update: latestUpdateState,
      updateDownload: updateDownloader?.getState?.() ?? null,
    }),
    onShow: showMainWindow,
    onHide: hideMainWindow,
    onOpenRecentProject: (folderPath) => {
      void openRecentProject(folderPath)
    },
    onOpenPilot: pilot ? () => pilot.open() : undefined,
    onStopComputer: () => computer?.stop(),
    onOpenSettings: () => openProductSettings(),
    onCheckUpdates: () => {
      void checkUpdatesQuietly({ openSettingsOnFinish: true })
    },
    onInstallUpdate: () => {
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
  if (input.action === 'set-remote-access') {
    return setRemoteAccessEnabled(input.enabled === true)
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
    return checkUpdatesQuietly({ manual: true })
  }
  if (parsed.action === 'download') {
    updateRecovery.reset()
    return startInAppUpdateDownload()
  }
  if (parsed.action === 'cancel-download') {
    updateRecovery.pause(latestUpdateState?.latestVersion)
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
    openDeviceSettings()
    return { ok: true }
  }
  return { ok: false, error: 'invalid-action' }
})

function installProcessSafetyHandlers() {
  process.on('uncaughtException', (error) => {
    const message = error instanceof Error ? error.message : String(error)
    const logger = ensureAppLogger()
    logger.error('uncaught_exception', { message })
    logger.flushSync?.()
    console.error('[windows] uncaughtException:', message)
    if (!smokeTest && !smokeLocalHost && app.isReady?.()) {
      void showMessage(mainWindow, {
        type: 'error',
        title: '从简异常提示',
        message: '应用遇到未预期错误',
        detail: '如界面无法正常响应，请重新启动从简；详细日志已保存在本地以便排查。',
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

  app.on('open-file', (event, filePath) => {
    event.preventDefault()
    if (smokeTest || !filePath) return
    void stat(filePath)
      .then((info) => {
        if (info.isDirectory()) void openDroppedFolder(filePath)
      })
      .catch(() => {})
  })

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
          await runPilotSmoke({ app, BrowserWindow, screen, ipcMain, powerMonitor, session, safeStorage, nativeTheme })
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
        const input = createComputerInput({ owner: preferencesOwner, show: showMainWindow })
        computer = createComputerRuntime({
          desktopCapturer, globalShortcut, powerMonitor, screen,
          paint: marks => pilot?.paint(marks),
          onActivity: () => desktopTrayApi?.rebuild(),
          onStop: stopComputerApprovals,
        })
        pilot = createPilotController(
          { BrowserWindow, screen, ipcMain, dialog, powerMonitor, globalShortcut, session, safeStorage, desktopCapturer, nativeTheme },
          {
            getOwner: input.capture,
            onSubmit: input.submit,
            onStop: () => computer?.stop(),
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
      await loadDesktopSettingsAndProfiles()
      installApplicationMenu()
      // Do not put the first window behind remote bootstrap requests or tray icon loading.
      // Local activation and pairing still wait for the current server policy.
      startingServices = Promise.allSettled([
        loadClientBootstrapForActiveProfile(),
        loadDesktopBootstrap(),
      ])
      installEnrollment()
      ensureLocalMode()
      powerBridge = createPowerEventBridge({
        onSuspend: () => hostSupervisor?.sendPower('suspend'),
        onResume: () => {
          hostSupervisor?.sendPower('resume')
          updateRecovery.reconnect()
        },
        onNetworkChange: () => {
          hostSupervisor?.sendPower('network_change')
          if (net.isOnline()) updateRecovery.reconnect()
        },
      })
      powerBridge.attachElectron({ powerMonitor, net, startPolling: false })
      const launchDeepLink = findOpenClaudeUrlInArgv(process.argv)
      if (launchDeepLink) applyDeepLink(launchDeepLink)
      if (pendingLaunchLink) {
        applyDeepLink(pendingLaunchLink)
        pendingLaunchLink = null
      }
      openUrlQueue.markReady()
      await ensureNormalMainWindow()
      // Defer tray icon load and tray creation until after the first window is visible.
      void installDesktopTray().catch((error) => {
        console.warn('[windows] tray setup warning:', error instanceof Error ? error.message : String(error))
      })
      await startingServices
      startingServices = null
      if (isQuitting || profileSwitching) return
      const currentVersion = typeof app.getVersion === 'function' ? app.getVersion() : '0.5.0'
      void installReceipt(resolveUpdatesDirectory()).consume(currentVersion).then(receipt => {
        if (!receipt) return
        ensureAppLogger().info('update_handoff_result', { ...receipt, currentVersion })
        if (!receipt.updated && !isQuitting && !profileSwitching) openSettingsPanel('update')
      }).catch(() => {})
      void ensureUpdateDownloader()
        .cleanupStaleInstallers({ currentVersion })
        .catch(() => {})
      lastFocusUpdateCheckAt = Date.now()
      void checkUpdatesQuietly()
      if (!periodicUpdateTimer) {
        periodicUpdateTimer = setInterval(() => {
          if (!isQuitting && !profileSwitching) void checkUpdatesQuietly()
        }, UPDATE_CHECK_INTERVAL_MS)
        periodicUpdateTimer.unref?.()
      }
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

function stopComputerApprovals() {
  pilot?.stop()
  let changed = false
  for (const item of pendingApprovals.list()) {
    if (!/^(?:mcp__ocbridge__)?computer$/i.test(item.summary.tool)) continue
    if (!pendingApprovals.take(item.opId)) continue
    hostSupervisor?.sendApprovalResult(item.opId, false, { scope: 'once' })
    changed = true
  }
  if (changed) syncPrivateApprovals()
}

let privateApprovalRevision = 0
function syncPrivateApprovals() {
  const revision = ++privateApprovalRevision
  const ctx = preferencesOwner()
  const supervisor = hostSupervisor
  if (!ctx) return
  void showPrivateApprovals(ctx.page, ctx.origin, pendingApprovals.list()).then(result => {
    if (!result || revision !== privateApprovalRevision || !supervisor ||
        supervisor !== hostSupervisor || ctx.page !== productWebContents ||
        ctx.account !== localLogin.current || !isAlive(mainWindow)) return
    if (!mainWindow.isFocused() || shellMode !== 'toolbar') return syncPrivateApprovals()
    const decision = pendingApprovals.resolve(result.opId, result.allow)
    if (decision.ok) supervisor.sendApprovalResult(result.opId, decision.approved, { scope: 'once' })
    syncPrivateApprovals()
  }).catch(() => {
    // Navigations discard the isolated world. did-finish-load remounts the live queue.
  })
}

function notifyApproval(item) {
  if (smokeTest || smokeLocalHost || typeof Notification !== 'function' ||
      Notification.isSupported?.() === false) return
  const account = localLogin.current
  const page = productWebContents
  const show = () => {
    if (account !== localLogin.current || !pendingApprovals.has(item.opId)) return
    try {
      const notification = new Notification({ title: '本机操作需要确认', body: '打开对话查看并决定是否允许。' })
      notification.on('click', () => {
        if (account !== localLogin.current || !pendingApprovals.has(item.opId)) return
        showMainWindow()
        if (item.sessionId) applyDeepLink(`openclaude://chat/${item.sessionId}`)
      })
      retainNotification(notification, liveNotifications, {
        releaseOnClose: shouldReleaseNotificationOnClose(process.platform),
      })
      notification.show()
    } catch { /* notifications may be disabled */ }
  }
  if (isAlive(mainWindow) && mainWindow.isFocused() && page && !page.isDestroyed()) {
    void page.executeJavaScript("document.getElementById('pending-approval-bar-slot')?.dataset.sessionId")
      .then(sessionId => { if (!item.sessionId || sessionId !== item.sessionId) show() }).catch(show)
  } else show()
}

function installLocalAgentHost(prevalidatedRoots = null) {
  if (smokeTest || hostSupervisor) return hostSupervisor
  const wsStore = ensureWorkspaceStore()
  const projRootsStore = ensureProjectRootsStore()
  powerBridge?.setPollingActive?.(true)
  const owner = enrollmentController
  const account = localLogin.current
  const readiness = createLocalExecution({
    current: () => hostSupervisor === supervisor && owner === enrollmentController &&
      account === localLogin.current && !profileSwitching && !isQuitting && ensureLocalMode().desired,
    activate: canSend => syncRequestedRoute('desktop', owner, canSend),
    onChange: stage => {
      if (stage === 'starting' || stage === 'routing') {
        connectionWatch(owner)
        return
      }
      clearLocalTimers()
      localStatus(stage)
      if (stage === 'ready') {
        restartCount = 0
        void syncProjectRootsToServer()
      }
    },
  })
  const refreshExecution = () => readiness.update(tunnelState, lastGatewayState, lastHostError)
  const handleHostError = (err) => {
    if (hostSupervisor !== supervisor) return
    const normalized =
      err && typeof err === 'object'
        ? { code: String(err.code || 'HOST_ERROR'), message: String(err.message || err) }
        : { code: 'HOST_ERROR', message: String(err || 'unknown host error') }
    lastHostError = normalized
    refreshExecution()
    ensureAppLogger().warn('host_error', { errCode: normalized.code, message: normalized.message })
  }
  const identityStore = appIdentityStore
  const supervisor = createHostSupervisor({
    utilityProcess,
    attachComputer: computer ? (child) => computer.attach(child, () =>
      hostSupervisor === supervisor && account === localLogin.current && owner === enrollmentController &&
      !isQuitting && !profileSwitching && isLocalBridgeOnline() && ensureLocalMode().desired
    ) : undefined,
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
      ...hostApprovalConfig(),
      gatewayExtraEnv: {
        ...desktopHostConfig().gatewayExtraEnv,
        OPENCLAUDE_HOME: path.join(localAccountRoot(), localLogin.current.id, 'gateway'),
        OPENCLAUDE_PROJECT_ROOTS_FILE: projRootsStore.filePath,
      },
    },
    onState: (state) => {
      if (hostSupervisor !== supervisor) return
      tunnelState = state
      if (state === 'registered' && lastHostError?.code === 'LOCAL_TIMEOUT') lastHostError = null
      refreshExecution()
      desktopTrayApi?.rebuild()
      pushShellState()
    },
    onError: handleHostError,
    onHostError: handleHostError,
    onGatewayState: (gwState) => {
      if (hostSupervisor !== supervisor) return
      lastGatewayState = gwState && typeof gwState === 'object' ? { ...gwState } : null
      if (lastGatewayState?.executionReady) lastHostError = null
      refreshExecution()
      pushShellState()
    },
    onFallback: (info) => {
      if (hostSupervisor === supervisor) applyHostFallback(info?.reason || info?.code || 'host_unavailable')
    },
    onApprovalResolved: (info) => {
      if (hostSupervisor !== supervisor) return
      if (typeof info?.id === 'string' && info.id) {
        pendingApprovals.take(info.id)
        syncPrivateApprovals()
      }
    },
    onApprovalRequest: (info) => {
      if (hostSupervisor !== supervisor) return
      const payload = pendingApprovals.add(info)
      if (payload) {
        if (!payload.remote) syncPrivateApprovals()
        notifyApproval(payload)
      }
      ensureAppLogger().info('approval_request', { id: info?.id, kind: info?.kind })
    },
  })
  execution = readiness
  hostSupervisor = supervisor
  refreshExecution()
  void (async () => {
    const sup = hostSupervisor
    if (!sup) return
    let workspaceRoots = Array.isArray(prevalidatedRoots) ? prevalidatedRoots.slice() : []
    if (workspaceRoots.length === 0) {
      try {
        const rawRoots = await wsStore.getRoots()
        const inspected = await inspectWorkspaceRoots(rawRoots)
        workspaceRoots = inspected.validRoots
      } catch {
        workspaceRoots = []
      }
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
  updateRecovery.reset()
  downloadProgressThrottle.cancel()
  flushPendingZoomPersist()
  if (periodicUpdateTimer) {
    clearInterval(periodicUpdateTimer)
    periodicUpdateTimer = null
  }
  powerBridge?.setPollingActive?.(false)
  computer?.dispose()
  computer = null
  pilot?.dispose()
  pilot = null
  clearLocalTimers()
  nativeAuthController?.dispose?.()
  void windowStateStore?.flush().catch(() => {})
  appLogger?.flushSync?.()
  if (smokeTest || hostStopStarted || !hostSupervisor) return
  hostStopStarted = true
  event.preventDefault()
  Promise.resolve(hostSupervisor.stop())
    .catch(() => {})
    .finally(() => {
      appLogger?.flushSync?.()
      app.quit()
    })
})

app.on('window-all-closed', () => {
  if (!smokeTest && process.platform !== 'darwin') app.quit()
})
