import assert from 'node:assert/strict'
import { stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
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
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  utilityProcess,
} from 'electron'

import {
  applyCaptionOverlay,
  createWindowWithCaptionFallback,
} from './desktop-chrome.mjs'
import {
  applyNavigationEnabled,
  buildApplicationMenuTemplate,
  buildMoreMenuTemplate,
} from './desktop-menu.mjs'
import {
  canNotifyDownloadComplete,
  createDownloadCompletedNotification,
  shouldReleaseNotificationOnClose,
} from './download-notify.mjs'
import { DesktopSettingsStore } from './desktop-settings.mjs'
import {
  createDesktopTray,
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
import {
  createEnrollmentController,
  LOCAL_HOST_PARTITION,
  LOCAL_HOST_URL,
  registerLocalHostProtocol,
} from './enroll.mjs'
import {
  createMemoryIdentityStore,
  createSafeStorageIdentityStore,
  resolveIdentityDirectory,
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
import { createApprovalController } from './host/workspace/approval.mjs'
import {
  APPROVAL_PENDING_CHANNEL,
  createPendingApprovalStore,
} from './approvalWindow.mjs'
import { snapshotWorkspace } from './host/workspace/snapshot.mjs'
import { createWorkspaceStore } from './host/workspace/workspaces.mjs'
import { createLocalModeController, LocalMode } from './localMode.mjs'
import { createPowerEventBridge } from './powerEvents.mjs'
import {
  IPC_CHANNELS,
  createLocalHostIpcHandler,
  isTrustedShellEvent,
  parseShellCommand,
} from './ipc-contract.mjs'
import { permissionDecision } from './permission-adapter.mjs'
import {
  createSessionCookieFetch,
  exchangeNativeOAuthCode,
  refreshProductAccessToken,
} from './productAccessToken.mjs'
import {
  AuthFlowRegistry,
  bindProfileCredentialCleanup,
  createMemorySecureStore,
  createNativeAuthController,
  createSafeStorageSecureStore,
  profilePartition,
  resolveProductPartition,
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
  classifyDownload,
  classifyTopLevelNavigation,
  classifyWindowOpen,
  defaultProfileOriginRegistry,
  downloadRisk,
  isOAuthFinalLanding,
  isOAuthReturn,
  isPinnedOrigin,
  resolveStartUrl,
  sanitizeWindowsFilename,
} from './security-policy.mjs'
import {
  canFocusProduct,
  canOpenDownloads,
  canOpenMoreMenu,
  normalizeShellMode,
  shellModeAfterDownloadsClose,
  shouldShowProduct,
} from './shell-mode.mjs'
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
import { TOOLBAR_HEIGHT, calculateViewBounds } from './window-layout.mjs'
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
let overlayActive = false
let applicationMenu = null
let desktopSettingsStore = null
let desktopTrayApi = null
let isQuitting = false
let pendingDeepLinkTarget = null
let localHostWindow = null
let enrollmentController = null
let localHostIpcHandler = null
let workspaceStore = null
let approvalController = null
let desktopBootstrapState = null
const pendingApprovals = createPendingApprovalStore()
const profileOriginRegistry = defaultProfileOriginRegistry
const authFlowRegistry = new AuthFlowRegistry({ registry: profileOriginRegistry })
let profileCredentialStore = null
let nativeAuthController = null

function activeProductPartition() {
  return resolveProductPartition(profileOriginRegistry, PRODUCT_PARTITION)
}

function partitionForProfile(profileId, instanceUid) {
  return profileId === 'prod' ? PRODUCT_PARTITION : profilePartition(profileId, instanceUid)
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

function ensureNativeAuthController() {
  if (nativeAuthController) return nativeAuthController
  nativeAuthController = createNativeAuthController({
    registry: profileOriginRegistry,
    authFlows: authFlowRegistry,
    secureStore: ensureProfileCredentialStore(),
    exchangeCode: exchangeNativeOAuthCode,
    fetchImpl: (url, init) => net.fetch(url, init),
    openExternal: (url) => openExternal(url),
    onSessionAccessToken: async (exchanged) => {
      // Inject returned access_token into the profile's isolated session partition & host supervisor.
      try {
        const targetPartition = partitionForProfile(exchanged.profileId, exchanged.instanceUid)
        const targetSession = session.fromPartition(targetPartition)
        const sessionFetch = createSessionCookieFetch(targetSession)
        await sessionFetch(`${exchanged.origin}/api/auth/session`, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${exchanged.accessToken}`,
          },
        })
      } catch (error) {
        console.warn(
          '[windows] native session injection warning:',
          error instanceof Error ? error.message : String(error),
        )
      }
      if (hostSupervisor && profileOriginRegistry.activeProfileId === exchanged.profileId) {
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
      console.warn('[windows] native oauth exchange failed:', err?.error || err?.status)
    },
    onNavigate: (landing) => {
      if (productWebContents && !productWebContents.isDestroyed()) {
        void loadProductUrl(landing)
        showMainWindow()
      } else {
        pendingDeepLinkTarget = landing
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

function ensureWorkspaceStore() {
  if (workspaceStore) return workspaceStore
  workspaceStore = createWorkspaceStore({
    platform: process.platform,
    env: process.env,
    userDataPath: clarvyUserDataPath(),
  })
  return workspaceStore
}

async function applyWorkspaceRoot(rootPath) {
  const result = await ensureWorkspaceStore().setWorkspace(rootPath)
  if (result.ok && result.path) {
    void snapshotWorkspace(result.path).then((snap) => {
      if (snap.warning) console.warn('[windows] git snapshot:', snap.warning)
    })
  }
  return result
}

function ensureApprovalController() {
  if (approvalController) return approvalController
  approvalController = createApprovalController({
    prompt: async () => {
      const win = ensureLocalHostWindow()
      if (isAlive(win)) win.show()
    },
    audit: (entry) => ensureAppLogger().info(entry.event, { id: entry.id, reason: entry.reason }),
  })
  return approvalController
}
let appIdentityStore = null
let hostSupervisor = null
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

function openExternal(targetUrl) {
  void shell.openExternal(targetUrl, { activate: true }).catch(() => {
    void showMessage(mainWindow, {
      type: 'error',
      title: APP_NAME,
      message: '无法打开外部链接',
      detail: '请确认系统已配置可用的默认浏览器或邮件应用。',
    })
  })
}

function installWindowOpenPolicy(webContents, windowKind, appOrigin) {
  webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    const action = classifyWindowOpen({
      windowKind,
      currentUrl: webContents.getURL(),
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
        detail: '只有在你确认文件来源和用途时才继续。OpenClaude 不会自动打开它。',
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
      title: '保存 OpenClaude 下载',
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
    overlayActive,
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
  setShellMode('offline')
}

function focusShell() {
  const shellWebContents = shellView?.webContents
  if (!shellWebContents || shellWebContents.isDestroyed()) return false
  shellWebContents.focus()
  return true
}

function focusShellAppBar() {
  const shellWebContents = shellView?.webContents
  if (!focusShell() || !shellWebContents || shellWebContents.isDestroyed()) return false
  void shellWebContents
    .executeJavaScript("document.querySelector('#downloads-button')?.focus()")
    .catch(() => {})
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
  if (!canFocusProduct(shellMode)) focusShell()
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

function menuActions() {
  return {
    back: goBack,
    forward: goForward,
    reload: reloadProduct,
    home: homeProduct,
    zoomIn: () => adjustProductZoom(ZOOM_STEP),
    zoomOut: () => adjustProductZoom(-ZOOM_STEP),
    zoomReset: () => setProductZoom(1),
    openDownloadsFolder,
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
    }),
  )
  Menu.setApplicationMenu(applicationMenu)
}

function desktopActions(source = 'product') {
  return {
    back: goBack,
    forward: goForward,
    focusNextPane: source === 'shell' ? focusProduct : focusShellAppBar,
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

  webContents.on('did-start-loading', markProductLoading)
  webContents.on('did-stop-loading', () => {
    productState.loading = false
    pushShellState()
  })
  webContents.on('did-finish-load', markProductReady)
  webContents.on('did-navigate', pushShellState)
  webContents.on('did-navigate-in-page', pushShellState)
  webContents.on('did-fail-load', (_event, errorCode, _description, validatedUrl, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return
    if (isSmoke || isPinnedOrigin(validatedUrl, appOrigin)) {
      const offlineCodes = new Set([-2, -6, -7, -21, -105, -106, -109])
      markProductFailed(offlineCodes.has(errorCode) ? 'offline' : 'load-failed')
    }
  })
  webContents.on('render-process-gone', () => markProductFailed('load-failed'))
  webContents.on('before-input-event', (event, input) => {
    if (handleDesktopShortcut(input, desktopActions('product'))) event.preventDefault()
  })
}

async function loadProductUrl(targetUrl, { throwOnFailure = false } = {}) {
  if (!productWebContents || productWebContents.isDestroyed()) return false
  markProductLoading()
  try {
    await productWebContents.loadURL(targetUrl)
    return true
  } catch (error) {
    if (!productState.error) markProductFailed('load-failed')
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
    applyCaptionOverlay(window, { overlayActive, nativeTheme })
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
      if (!window.isDestroyed()) window.hide()
      return
    }
    if (authWindow && !authWindow.isDestroyed()) authWindow.close()
    for (const viewer of viewerWindows) {
      if (!viewer.isDestroyed()) viewer.close()
    }
  })
  window.once('closed', () => {
    removeWindowListeners?.()
    removeWindowListeners = null
    detachWindowState?.()
    detachWindowState = null
    if (windowStateStore) {
      void windowStateStore.flush().catch(() => {})
      windowStateStore.dispose()
      windowStateStore = null
    }

    closeWebContentsView(localShellView)
    closeWebContentsView(localProductView)
    downloads.clear()
    liveNotifications.clear()
    shellReady = false
    overlayActive = false
    if (mainWindow === window) mainWindow = null
    if (shellView === localShellView) shellView = null
    if (productView === localProductView) productView = null
    if (productWebContents === localProductView.webContents) productWebContents = null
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

  const { window, overlayActive: createdOverlay } = createWindowWithCaptionFallback({
    platform: process.platform,
    theme: {
      dark: nativeTheme.shouldUseDarkColors === true,
      forcedColors:
        nativeTheme.inForcedColorsMode === true || nativeTheme.shouldUseHighContrastColors === true,
    },
    extraOptions: {
      ...(Number.isFinite(initialState.x) ? { x: initialState.x } : {}),
      ...(Number.isFinite(initialState.y) ? { y: initialState.y } : {}),
      width: initialState.width,
      height: initialState.height,
      minWidth: MIN_WINDOW_WIDTH,
      minHeight: MIN_WINDOW_HEIGHT,
      show: false,
      autoHideMenuBar: true,
      title: APP_NAME,
      backgroundColor: '#202020',
    },
    createWindow: (options) => new BaseWindow(options),
  })
  overlayActive = createdOverlay
  window.accessibleTitle = APP_NAME
  mainWindow = window

  const localProductView = createProductView({
    partition: isSmoke ? SMOKE_PRODUCT_PARTITION : activeProductPartition(),
    devTools: !app.isPackaged,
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
    get overlayActive() {
      return overlayActive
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

function createAppIdentityStore() {
  try {
    if (typeof safeStorage?.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
      return createSafeStorageIdentityStore({
        directory: resolveIdentityDirectory({
          userDataPath: app.getPath('userData'),
          env: process.env,
        }),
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
  localHostWindow = new BrowserWindow({
    width: 480,
    height: 640,
    show: false,
    autoHideMenuBar: true,
    webPreferences: localHostWebPreferences(),
  })
  installWebContentsHardening(localHostWindow.webContents)
  localHostWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  localHostWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (targetUrl !== LOCAL_HOST_URL) event.preventDefault()
  })
  localHostWindow.once('closed', () => {
    localHostWindow = null
  })
  void localHostWindow.loadURL(LOCAL_HOST_URL)
  return localHostWindow
}

function installEnrollment() {
  if (enrollmentController) return enrollmentController
  if (!appIdentityStore) appIdentityStore = createAppIdentityStore()
  enrollmentController = createEnrollmentController({
    origin: PINNED_APP_ORIGIN,
    identityStore: appIdentityStore,
    openExternal: (targetUrl) => openExternal(targetUrl),
    publicName: os.hostname().slice(0, 128),
    audit: (event, fields) => {
      ensureAppLogger().info(event, fields || {})
    },
  })
  const originalCallback = enrollmentController.handleCallback.bind(enrollmentController)
  enrollmentController.handleCallback = async (parsed) => {
    const result = await originalCallback(parsed)
    if (result?.ok && appIdentityStore) {
      try {
        const rec = await appIdentityStore.load()
        if (rec) await hostSupervisor?.sendEnrollResult(rec)
      } catch (error) {
        console.warn('[windows] host enroll-result failed:', error instanceof Error ? error.message : error)
      }
    }
    return result
  }
  localHostIpcHandler = createLocalHostIpcHandler({
    getLocalWebContents: () => (isAlive(localHostWindow) ? localHostWindow.webContents : null),
    enrollment: enrollmentController,
    audit: (entry) => ensureAppLogger().info(entry.event || 'ipc', entry),
    localMode: ensureLocalMode(),
    getProductStatus: () => ({
      localMode: ensureLocalMode().mode,
      tunnelState,
      desiredLocal: ensureLocalMode().desired,
      pendingApprovals: pendingApprovals.size,
      bootstrapDisabled: desktopBootstrapState?.disabled === true,
    }),
    workspace: {
      setWorkspace: (rootPath) => applyWorkspaceRoot(rootPath),
      chooseWorkspace: async () => {
        const win = ensureLocalHostWindow()
        if (isAlive(win)) win.show()
        const picked = await dialog.showOpenDialog(isAlive(win) ? win : undefined, {
          title: '选择工作区',
          properties: ['openDirectory'],
        })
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
        return resolved
      },
      deny(id) {
        const resolved = pendingApprovals.resolve(id, false)
        if (!resolved.ok) return resolved
        hostSupervisor?.sendApprovalResult(id, false)
        return resolved
      },
    },
  })
  return enrollmentController
}

async function loadDesktopBootstrap() {
  try {
    desktopBootstrapState = await loadDesktopHostConfig({
      publicOrigin: publicOriginFromProductUrl(process.env.OPENCLAUDE_DESKTOP_DEV_URL, {
        isPackaged: app.isPackaged,
      }),
      env: process.env,
    })
  } catch (error) {
    desktopBootstrapState = {
      ready: false,
      disabled: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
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

async function toggleLocalMode(enabled) {
  const mode = ensureLocalMode()
  if (enabled && desktopBootstrapState?.disabled === true) {
    ensureLocalHostWindow()?.show()
    return {
      ok: false,
      reason: desktopBootstrapState.disabledReason || 'bootstrap-disabled',
      message: desktopBootstrapState.message,
    }
  }
  if (enabled) {
    const result = mode.enableLocal()
    if (!result.ok) {
      ensureAppLogger().info('local_mode_blocked', { reason: result.reason })
      desktopTrayApi?.rebuild()
      return result
    }
    await desktopSettingsStore?.setLocalModeEnabled(true)
    if (!hostSupervisor) installLocalAgentHost()
    ensureLocalHostWindow()?.show()
  } else {
    mode.disableLocal('user')
    await desktopSettingsStore?.setLocalModeEnabled(false)
  }
  desktopTrayApi?.rebuild()
  return { ok: true, mode: mode.mode }
}

function applyHostFallback(reason) {
  const mode = ensureLocalMode()
  if (reason === 'killswitch') mode.noteKillSwitch()
  else if (reason === 'flag_off') mode.noteFlagOff()
  else mode.noteHostUnavailable(reason || 'host_unavailable')
  void desktopSettingsStore?.setLocalModeEnabled(false)
  desktopTrayApi?.rebuild()
  ensureAppLogger().warn('fallback_cloud', { reason })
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
        })
    },
    onAuthError: (parsed) => {
      console.info('[windows] native oauth callback error:', parsed.error, 'profile:', parsed.profileId)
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
  if (isAlive(mainWindow) && mainWindow.isVisible()) mainWindow.hide()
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
  const icon = await loadTrayIcon(nativeImage, {
    app,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    moduleDir: __dirname,
    resourcesPath: process.resourcesPath,
  })
  desktopTrayApi = createDesktopTray({
    Tray,
    Menu,
    icon,
    tooltip: APP_NAME,
    getState: () => ({
      windowVisible: isAlive(mainWindow) && mainWindow.isVisible(),
      closeToTray: desktopSettingsStore?.closeToTray === true,
      tunnelState,
      localModeEnabled: ensureLocalMode().desired === true || desktopSettingsStore?.localModeEnabled === true,
      localMode: ensureLocalMode().mode,
    }),
    onShow: showMainWindow,
    onHide: hideMainWindow,
    onToggleCloseToTray: (value) => {
      void desktopSettingsStore?.setCloseToTray(value === true)
    },
    onToggleLocalMode: (enabled) => {
      void toggleLocalMode(enabled === true)
    },
    onQuit: quitApplication,
  })
}

function normalStartUrl() {
  return resolveStartUrl({
    isPackaged: app.isPackaged,
    devUrl: process.env.OPENCLAUDE_DESKTOP_DEV_URL,
  })
}

async function ensureNormalMainWindow() {
  if (isAlive(mainWindow)) return mainWindow
  if (creatingMainWindow) return creatingMainWindow
  const startUrl = pendingDeepLinkTarget || normalStartUrl()
  pendingDeepLinkTarget = null
  creatingMainWindow = createMainWindow({
    startUrl,
    appOrigin: originOf(startUrl) || PINNED_APP_ORIGIN,
  })
    .then(({ window }) => window)
    .finally(() => {
      creatingMainWindow = null
    })
  return creatingMainWindow
}

ipcMain.on(IPC_CHANNELS.command, onShellCommand)
ipcMain.handle(IPC_CHANNELS.localHost, (event, payload) => {
  if (!localHostIpcHandler) {
    return { ok: false, error: 'forbidden' }
  }
  return localHostIpcHandler(event, payload)
})
ipcMain.handle('openclaude:native-oauth-begin', (event, payload) => {
  const shellWebContents = shellView?.webContents
  if (!shellWebContents || !isTrustedShellEvent(event, shellWebContents, SHELL_ORIGIN)) {
    return { ok: false, error: 'forbidden' }
  }
  const input = payload && typeof payload === 'object' ? payload : {}
  return beginNativeOAuthLogin({
    profileId: typeof input.profileId === 'string' ? input.profileId : profileOriginRegistry.activeProfileId,
    provider: input.provider === 'github' ? 'github' : 'linuxdo',
    accessToken: typeof input.accessToken === 'string' ? input.accessToken : undefined,
    openBrowser: true,
  })
})

const hasSingleInstanceLock = smokeTest || app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    const deepLink = findOpenClaudeUrlInArgv(argv)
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
        const exitCode = await runSmokeTest()
        app.exit(exitCode)
        return
      }
      await installDesktopTray()
      await loadDesktopBootstrap()
      installEnrollment()
      ensureLocalMode()
      powerBridge = createPowerEventBridge({
        onSuspend: () => hostSupervisor?.sendPower('suspend'),
        onResume: () => hostSupervisor?.sendPower('resume'),
        onNetworkChange: () => hostSupervisor?.sendPower('network_change'),
      })
      powerBridge.attachElectron({ powerMonitor, net })
      if (desktopSettingsStore?.localModeEnabled === true) {
        ensureLocalMode().enableLocal({ force: true })
        installLocalAgentHost()
      } else {
        installLocalAgentHost()
      }
      const launchDeepLink = findOpenClaudeUrlInArgv(process.argv)
      if (launchDeepLink) applyDeepLink(launchDeepLink)
      openUrlQueue.markReady()
      await ensureNormalMainWindow()
    })
    .catch(async (error) => {
      console.error('[windows] startup failed:', error instanceof Error ? error.stack : error)
      await writeSmokeFailureReport('startup', error)
      app.exit(1)
    })
}

app.on('activate', () => {
  if (!smokeTest && !isAlive(mainWindow)) void ensureNormalMainWindow()
})

function installLocalAgentHost() {
  if (smokeTest || hostSupervisor) return hostSupervisor
  hostSupervisor = createHostSupervisor({
    utilityProcess,
    env: process.env,
    identityLoader: async () => {
      try {
        return (await appIdentityStore?.load()) ?? null
      } catch {
        return null
      }
    },
    config: desktopHostConfig(),
    onState: (state) => {
      tunnelState = state
      if (state === 'offline' && ensureLocalMode().mode === LocalMode.LOCAL) {
        applyHostFallback('tunnel_offline')
      }
      desktopTrayApi?.rebuild()
    },
    onError: (err) => {
      ensureAppLogger().warn('host_error', { errCode: err?.code, message: err?.message || String(err) })
    },
    onFallback: (info) => applyHostFallback(info?.reason || 'host_unavailable'),
    onApprovalRequest: (info) => {
      const payload = pendingApprovals.add(info)
      const win = ensureLocalHostWindow()
      if (payload && isAlive(win) && !win.webContents.isDestroyed?.()) {
        win.webContents.send(APPROVAL_PENDING_CHANNEL, {
          opId: payload.opId,
          summary: payload.summary,
          deadlineAt: payload.deadlineAt,
        })
        win.show()
      }
      ensureAppLogger().info('approval_request', { id: info?.id, kind: info?.kind })
    },
  })
  void (async () => {
    try {
      const publicOrigin = publicOriginFromProductUrl(process.env.OPENCLAUDE_DESKTOP_DEV_URL, {
        isPackaged: app.isPackaged,
      })
      const productSession = session.fromPartition(activeProductPartition())
      const tokenResult = await refreshProductAccessToken({
        publicOrigin,
        fetchImpl: createSessionCookieFetch(productSession),
      })
      hostSupervisor.setConfig({
        publicOrigin,
        masterHttps: desktopBootstrapState?.masterHttps || '',
        runtimeManifestUrl: desktopHostConfig().runtimeManifestUrl || '',
        runtimeManifestToken: tokenResult.ok ? tokenResult.accessToken : undefined,
      })
    } catch {
      /* JWT is optional; bake remains the fallback */
    }
    await hostSupervisor.start()
  })().catch((error) => {
    console.warn('[windows] host start failed:', error instanceof Error ? error.message : error)
  })
  return hostSupervisor
}

app.on('before-quit', (event) => {
  isQuitting = true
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
