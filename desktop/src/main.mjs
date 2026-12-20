import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, readFileSync } from 'node:fs'
import { access, mkdir, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'

import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, safeStorage, screen, shell } from 'electron'

import {
  APP_HOST,
  APP_ORIGIN,
  APP_SCHEME,
  APP_SCHEME_PRIVILEGES,
  createAppProtocolHandler,
  HostProcessController,
} from './runtime.mjs'
import { createLaunchdHostLaunch } from './host-launch.mjs'
import {
  CHAT_FILE_PICKER_CHANNEL,
  createChatFilePickerHandler,
  createProjectFolderPickerHandler,
  PROJECT_FOLDER_PICKER_CHANNEL,
} from './project-picker.mjs'
import { createRendererCrashRecovery } from './crash-recovery.mjs'
import {
  createWorkspaceSnapshotIpcHandlers,
  createWorkspaceSnapshotStore,
  WORKSPACE_SNAPSHOT_ARCHIVE_CHANNEL,
  WORKSPACE_SNAPSHOT_LIST_CHANNEL,
  WORKSPACE_SNAPSHOT_READ_CHANNEL,
  WORKSPACE_SNAPSHOT_WRITE_CHANNEL,
  WORKSPACE_SNAPSHOTS_DIRECTORY,
} from './workspace-snapshots.mjs'
import { createResolvePathsHandler, WORKSPACE_RESOLVE_PATHS_CHANNEL } from './bare-path-resolution.mjs'
import {
  createNativeIpcAuthorizer,
  createNativeTitleBarAppearanceHandler,
  createNativeWindowMenuTemplate,
  createNativeWindowRegistry,
  nativeWindowFrameOptions,
  TITLEBAR_APPEARANCE_CHANNEL,
} from './native-windows.mjs'
import {
  ACTIVE_RUN_CLAIM_CHANNEL,
  ACTIVE_RUN_CLAIM_FINALIZE_CHANNEL,
  ACTIVE_RUN_CLAIM_RELEASE_CHANNEL,
  ACTIVE_RUN_MATCH_CHANNEL,
  ACTIVE_RUNS_PUBLISH_CHANNEL,
  createActiveRunClaimHandler,
  createActiveRunClaimFinalizeHandler,
  createActiveRunClaimReleaseHandler,
  createActiveRunMatchHandler,
  createActiveRunRoster,
  createNativeWorkspaceStore,
  createQueuedMessageHandoffHandlers,
  createWorkspaceFocusHandler,
  createWorkspaceIdentityIpcManager,
  createWorkspaceOpenProjectHandler,
  isNativeWorkspaceIdentity,
  nativeWorkspaceRestorationOrder,
  NATIVE_WORKSPACE_STATE_FILENAME,
  QUEUED_MESSAGE_HANDOFF_ACK_CHANNEL,
  QUEUED_MESSAGE_HANDOFF_CHANNEL,
  shouldRetainNativeWorkspaceOnClose,
  WORKSPACE_FOCUS_CHANNEL,
  WORKSPACE_OPEN_PROJECT_CHANNEL,
  WORKSPACE_PROJECT_FOCUS_CHANNEL,
} from './native-workspaces.mjs'
import {
  createWorkspaceRecoveryHandler,
  WORKSPACE_RECOVERY_CHANNEL,
} from './workspace-recovery.mjs'
import {
  CODEX_CONVERSATION_IMPORT_CHANNEL,
  createCodexConversationImportHandler,
} from './codex-conversation-import.mjs'
import {
  createRecentProjectHandlers,
  createRecentProjectStore,
  RECENT_PROJECTS_CHANGED_CHANNEL,
  RECENT_PROJECTS_FILENAME,
  RECENT_PROJECTS_GET_CHANNEL,
  RECENT_PROJECTS_MIGRATE_CHANNEL,
  RECENT_PROJECTS_REMEMBER_CHANNEL,
} from './recent-projects.mjs'
import {
  COMPLETION_NOTIFICATION_PREFERENCES_SET_CHANNEL,
  createDevicePreferencesHandlers,
  createDevicePreferencesStore,
  DEVICE_PREFERENCES_FILENAME,
  DEVICE_PREFERENCES_GET_CHANNEL,
  SYNC_SERVICE_URL_SET_CHANNEL,
} from './device-preferences.mjs'
import {
  createLocalFileOpenHandler,
  LOCAL_FILE_OPEN_CHANNEL,
} from './local-file-open.mjs'
import {
  createWindowStateStore,
  MINIMUM_WINDOW_BOUNDS,
  NATIVE_WINDOW_STATE_FILENAME,
  readNativeWindowState,
  resolveWindowPlacement,
} from './window-state.mjs'
import { createUpdateManager } from './update/update-manager.mjs'
import {
  createAuthorizedUpdateHandler,
  updateIpcActions,
  UPDATE_APPLY_CHANNEL,
  UPDATE_CANCEL_CHANNEL,
  UPDATE_CHECK_CHANNEL,
  UPDATE_DOWNLOAD_CHANNEL,
  UPDATE_GET_STATE_CHANNEL,
  UPDATE_QUIT_AND_INSTALL_CHANNEL,
  UPDATE_SET_CHANNEL_CHANNEL,
  UPDATE_SET_MODE_CHANNEL,
  UPDATE_STATE_CHANNEL,
} from './update/update-ipc.mjs'
import { readBuildInfoFile } from './build-info.mjs'
import { startLocalSyncService } from './local-sync-service.mjs'
import { CloudflareTunnelManager } from './cloudflare-tunnel-manager.mjs'
import {
  CLOUDFLARE_TUNNEL_STORE_FILENAME,
  createCloudflareTunnelStore,
} from './cloudflare-tunnel-store.mjs'

const CLOUDFLARE_TUNNEL_STATUS_CHANNEL = 'ensync:tunnel:status'
const CLOUDFLARE_TUNNEL_SETUP_CHANNEL = 'ensync:tunnel:setup'
const CLOUDFLARE_TUNNEL_START_CHANNEL = 'ensync:tunnel:start'
const CLOUDFLARE_TUNNEL_STOP_CHANNEL = 'ensync:tunnel:stop'
const CLOUDFLARE_TUNNEL_CLEAR_CHANNEL = 'ensync:tunnel:clear'
const CLOUDFLARE_TUNNEL_QUICK_START_CHANNEL = 'ensync:tunnel:quick-start'
const CLOUDFLARE_TUNNEL_QUICK_STOP_CHANNEL = 'ensync:tunnel:quick-stop'

const desktopRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const HOST_DAEMON_STATE_FILENAME = 'ensync-host-daemon-v1.json'
const HOST_JOB_JOURNAL_FILENAME = 'ensync-host-jobs-v1.json'
const HOST_SYNC_CONFIG_FILENAME = 'ensync-host-sync-config-v1.json'
const HOST_PROJECT_ISOLATION_DIRECTORY = 'agent-workspaces-v1'
// A drag emits a resize event per frame. Waiting out the gesture keeps the
// window-state file from being rewritten hundreds of times per drag.
const WINDOW_STATE_PERSIST_DELAY_MS = 400
protocol.registerSchemesAsPrivileged([{
  scheme: APP_SCHEME,
  privileges: APP_SCHEME_PRIVILEGES,
}])
const singleInstance = app.requestSingleInstanceLock()

/**
 * The retained Host watches this tiny file so a changed account-sync URL makes
 * it retire (only when idle) instead of being reused with stale environment.
 */
async function writeHostSyncConfig(syncServiceUrl) {
  const filePath = join(app.getPath('userData'), HOST_SYNC_CONFIG_FILENAME)
  const staging = `${filePath}.${process.pid}.staging`
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  await writeFile(staging, JSON.stringify({ syncServiceUrl }), { encoding: 'utf8', mode: 0o600 })
  await rename(staging, filePath)
}

let hostController = null
let appProtocolRegistered = false
let runtimeStart = null
let quitting = false
let nativeBridgeRegistered = false
let updateManager = null
let nativeWorkspaceStore = null
let recentProjectStore = null
let devicePreferencesStore = null
let windowStateStore = null
let cloudflareTunnelManager = null
const nativeWindows = createNativeWindowRegistry()
const projectLaunchByWorkspace = new Map()
const isAuthorizedNativeEvent = createNativeIpcAuthorizer({ nativeWindows, isAppUrl })
const activeRunRoster = createActiveRunRoster({
  isAuthorized: isAuthorizedNativeEvent,
  identityForWebContents: (webContents) => nativeWindows.workspaceForWebContents(webContents),
})
const queuedMessageHandoffs = createQueuedMessageHandoffHandlers({
  isAuthorized: isAuthorizedNativeEvent,
  identityForWebContents: (webContents) => nativeWindows.workspaceForWebContents(webContents),
  activeRuns: activeRunRoster,
  windowForWorkspace: (workspaceId) => nativeWindows.windowForWorkspace(workspaceId),
})
let workspaceSnapshotStore = null
// Durable per-window workspace snapshots (synchronous IPC; see workspace-snapshots.mjs).
const workspaceSnapshotIpc = createWorkspaceSnapshotIpcHandlers({
  isAuthorized: isAuthorizedNativeEvent,
  identityForWebContents: (webContents) => nativeWindows.workspaceForWebContents(webContents),
  store: () => {
    workspaceSnapshotStore ??= createWorkspaceSnapshotStore({
      directory: join(app.getPath('userData'), WORKSPACE_SNAPSHOTS_DIRECTORY),
    })
    return workspaceSnapshotStore
  },
})
const workspaceIdentityIpc = createWorkspaceIdentityIpcManager({
  ipcMain,
  isAuthorized: isAuthorizedNativeEvent,
  identityForWebContents: (webContents) => nativeWindows.workspaceForWebContents(webContents),
  retainedIdentities: () => nativeWorkspaceStore?.list() ?? [],
  projectLaunchForIdentity: (identity) => projectLaunchByWorkspace.get(identity?.id) ?? null,
  hasRegisteredWindows: () => nativeWindows.size > 0,
})

function configuredUpdateManifestUrls() {
  try {
    const manifest = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8'))
    const configured = manifest.ensync?.updateManifestUrls
    if (configured && typeof configured === 'object') {
      return {
        stable: typeof configured.stable === 'string' ? configured.stable : null,
        beta: typeof configured.beta === 'string' ? configured.beta : null,
      }
    }
    return {
      stable: typeof manifest.ensync?.updateManifestUrl === 'string'
        ? manifest.ensync.updateManifestUrl
        : null,
      beta: null,
    }
  } catch {
    return { stable: null, beta: null }
  }
}

function runtimePaths() {
  if (app.isPackaged) {
    return {
      bootstrapPath: join(process.resourcesPath, 'desktop-host-bootstrap.mjs'),
      hostEntryPath: join(process.resourcesPath, 'host', 'server.mjs'),
      uiRoot: join(process.resourcesPath, 'ui'),
    }
  }
  const repositoryRoot = resolve(desktopRoot, '..')
  return {
    bootstrapPath: join(desktopRoot, 'src', 'host-bootstrap.mjs'),
    hostEntryPath: join(repositoryRoot, 'host', 'server.mjs'),
    uiRoot: join(repositoryRoot, 'dist'),
  }
}

function preferredWindow() {
  return nativeWindows.preferred(BrowserWindow.getFocusedWindow())
}

function showWindow(window = preferredWindow()) {
  if (!window) return false
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
  nativeWindows.focus(window)
  return true
}

function closePreferredWindow() {
  preferredWindow()?.close()
}

function openNewWindow() {
  const identity = nativeWorkspaceStore?.createIsolated()
  if (!identity) return handleWindowCreationFailure(new Error('Native workspace state is unavailable.'))
  void createWindow(identity).catch((error) => {
    nativeWorkspaceStore?.remove(identity.id)
    handleWindowCreationFailure(error)
  })
}

async function openProjectWindow(project, sourceWorkspace) {
  const identity = nativeWorkspaceStore?.createIsolated()
  if (!identity) return false
  projectLaunchByWorkspace.set(identity.id, {
    projectId: project.projectId,
    projectPath: project.projectPath,
    sourceWorkspace: { id: sourceWorkspace.id, kind: sourceWorkspace.kind },
  })
  try {
    await createWindow(identity)
    return true
  } catch (error) {
    projectLaunchByWorkspace.delete(identity.id)
    nativeWorkspaceStore?.remove(identity.id)
    handleWindowCreationFailure(error)
    return false
  }
}

function installApplicationMenu() {
  const template = createNativeWindowMenuTemplate({
    appName: app.name,
    platform: process.platform,
    onNewWindow: openNewWindow,
    onCloseWindow: closePreferredWindow,
  })
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

const WORKSPACE_OPEN_PATH_CHANNEL = 'ensync:workspace:open-path'
const WORKSPACE_REVEAL_PATH_CHANNEL = 'ensync:workspace:reveal-path'

// Resolves a message file reference to something that exists on disk: the raw
// text first, then with a trailing :line[:column] stripped; ~ expands to the
// home directory and relative paths resolve against the chat's project.
function resolveOpenablePath(request) {
  const raw = typeof request?.path === 'string' ? request.path.trim() : ''
  if (!raw) return null
  const withoutLine = raw.replace(/:\d+(?::\d+)?$/, '')
  const candidates = withoutLine === raw ? [raw] : [raw, withoutLine]
  const projectPath = typeof request?.projectPath === 'string' && isAbsolute(request.projectPath)
    ? request.projectPath
    : null
  for (const candidate of candidates) {
    const expanded = candidate === '~'
      ? homedir()
      : candidate.startsWith('~/') ? join(homedir(), candidate.slice(2)) : candidate
    const absolute = isAbsolute(expanded)
      ? expanded
      : projectPath ? join(projectPath, expanded) : null
    if (absolute && existsSync(absolute)) return absolute
  }
  return null
}

function registerNativeBridge() {
  // Identity is the renderer bootstrap prerequisite. Keep it independent from
  // the rest of the bridge so a later native feature cannot leave it missing.
  workspaceIdentityIpc.register()
  if (nativeBridgeRegistered) return
  ipcMain.on(WORKSPACE_SNAPSHOT_LIST_CHANNEL, workspaceSnapshotIpc.list)
  ipcMain.on(WORKSPACE_SNAPSHOT_READ_CHANNEL, workspaceSnapshotIpc.read)
  ipcMain.on(WORKSPACE_SNAPSHOT_WRITE_CHANNEL, workspaceSnapshotIpc.write)
  ipcMain.on(WORKSPACE_SNAPSHOT_ARCHIVE_CHANNEL, workspaceSnapshotIpc.archive)
  ipcMain.handle(ACTIVE_RUNS_PUBLISH_CHANNEL, (event, entries) => activeRunRoster.publish(event, entries))
  ipcMain.handle(ACTIVE_RUN_MATCH_CHANNEL, createActiveRunMatchHandler({
    isAuthorized: isAuthorizedNativeEvent,
    activeRuns: activeRunRoster,
  }))
  ipcMain.handle(ACTIVE_RUN_CLAIM_CHANNEL, createActiveRunClaimHandler({
    isAuthorized: isAuthorizedNativeEvent,
    identityForWebContents: (webContents) => nativeWindows.workspaceForWebContents(webContents),
    activeRuns: activeRunRoster,
    windowForWorkspace: (workspaceId) => nativeWindows.windowForWorkspace(workspaceId),
  }))
  ipcMain.handle(ACTIVE_RUN_CLAIM_FINALIZE_CHANNEL, createActiveRunClaimFinalizeHandler({
    isAuthorized: isAuthorizedNativeEvent,
    identityForWebContents: (webContents) => nativeWindows.workspaceForWebContents(webContents),
    activeRuns: activeRunRoster,
    windowForWorkspace: (workspaceId) => nativeWindows.windowForWorkspace(workspaceId),
  }))
  ipcMain.handle(ACTIVE_RUN_CLAIM_RELEASE_CHANNEL, createActiveRunClaimReleaseHandler({
    isAuthorized: isAuthorizedNativeEvent,
    identityForWebContents: (webContents) => nativeWindows.workspaceForWebContents(webContents),
    activeRuns: activeRunRoster,
  }))
  ipcMain.handle(WORKSPACE_FOCUS_CHANNEL, createWorkspaceFocusHandler({
    isAuthorized: isAuthorizedNativeEvent,
    identityForWebContents: (webContents) => nativeWindows.workspaceForWebContents(webContents),
    retainedIdentities: () => nativeWorkspaceStore?.list() ?? [],
    windowForWorkspace: (workspaceId) => nativeWindows.windowForWorkspace(workspaceId),
    focusWindow: (window) => showWindow(window),
    notifyProjectFocus: (window, project) => {
      window.webContents.send(WORKSPACE_PROJECT_FOCUS_CHANNEL, project)
    },
    activeRuns: activeRunRoster,
  }))
  ipcMain.handle(QUEUED_MESSAGE_HANDOFF_CHANNEL, queuedMessageHandoffs.handoff)
  ipcMain.on(QUEUED_MESSAGE_HANDOFF_ACK_CHANNEL, queuedMessageHandoffs.ack)
  ipcMain.handle(WORKSPACE_OPEN_PROJECT_CHANNEL, createWorkspaceOpenProjectHandler({
    isAuthorized: isAuthorizedNativeEvent,
    identityForWebContents: (webContents) => nativeWindows.workspaceForWebContents(webContents),
    openProjectWindow,
  }))
  ipcMain.handle(WORKSPACE_OPEN_PATH_CHANNEL, async (event, request) => {
    if (!isAuthorizedNativeEvent(event)) return { ok: false, error: 'unauthorized' }
    const target = resolveOpenablePath(request)
    if (!target) return { ok: false, error: 'not-found' }
    const failure = await shell.openPath(target)
    return failure ? { ok: false, error: failure } : { ok: true }
  })
  // File links in chats show the item in Finder rather than opening it.
  ipcMain.handle(WORKSPACE_REVEAL_PATH_CHANNEL, async (event, request) => {
    if (!isAuthorizedNativeEvent(event)) return { ok: false, error: 'unauthorized' }
    const target = resolveOpenablePath(request)
    if (!target) return { ok: false, error: 'not-found' }
    shell.showItemInFolder(target)
    return { ok: true }
  })
  ipcMain.handle(WORKSPACE_RESOLVE_PATHS_CHANNEL, createResolvePathsHandler({
    isAuthorized: isAuthorizedNativeEvent,
    exists: (path) => access(path).then(() => true, () => false),
    home: homedir(),
  }))
  ipcMain.handle(WORKSPACE_RECOVERY_CHANNEL, createWorkspaceRecoveryHandler({
    isAuthorized: isAuthorizedNativeEvent,
    identityForWebContents: (webContents) => nativeWindows.workspaceForWebContents(webContents),
    recoveryFilePath: process.env.ENSYNC_WORKSPACE_RECOVERY_FILE ?? null,
  }))
  ipcMain.handle(CODEX_CONVERSATION_IMPORT_CHANNEL, createCodexConversationImportHandler({
    isAuthorized: isAuthorizedNativeEvent,
    identityForWebContents: (webContents) => nativeWindows.workspaceForWebContents(webContents),
    transcriptPath: process.env.ENSYNC_CODEX_IMPORT_TRANSCRIPT ?? null,
    historyPath: process.env.ENSYNC_CODEX_IMPORT_HISTORY ?? null,
    projectPath: process.env.ENSYNC_CODEX_IMPORT_PROJECT ?? null,
    targetWorkspaceId: process.env.ENSYNC_CODEX_IMPORT_TARGET ?? null,
    confirmation: process.env.ENSYNC_CODEX_IMPORT_CONFIRM ?? null,
  }))
  ipcMain.handle(CHAT_FILE_PICKER_CHANNEL, createChatFilePickerHandler({
    isAuthorized: isAuthorizedNativeEvent,
    openDialog: async (event, options) => {
      const parent = BrowserWindow.fromWebContents(event.sender)
      return parent
        ? dialog.showOpenDialog(parent, options)
        : dialog.showOpenDialog(options)
    },
    onError: (error) => console.error('[ensync-file-picker]', error),
  }))
  ipcMain.handle(TITLEBAR_APPEARANCE_CHANNEL, createNativeTitleBarAppearanceHandler({
    isAuthorized: isAuthorizedNativeEvent,
    platform: process.platform,
    windowForWebContents: (webContents) => BrowserWindow.fromWebContents(webContents),
  }))
  ipcMain.handle(PROJECT_FOLDER_PICKER_CHANNEL, createProjectFolderPickerHandler({
    isAuthorized: isAuthorizedNativeEvent,
    openDialog: async (event, options) => {
      const parent = BrowserWindow.fromWebContents(event.sender)
      return parent
        ? dialog.showOpenDialog(parent, options)
        : dialog.showOpenDialog(options)
    },
    onError: (error) => console.error('[ensync-folder-picker]', error),
  }))
  ipcMain.handle(LOCAL_FILE_OPEN_CHANNEL, createLocalFileOpenHandler({
    isAuthorized: isAuthorizedNativeEvent,
    describePath: async (path) => {
      try {
        const stats = await stat(path)
        return { exists: true, directory: stats.isDirectory() }
      } catch {
        return { exists: false, directory: false }
      }
    },
    openPath: (path) => shell.openPath(path),
    revealPath: (path) => shell.showItemInFolder(path),
    onError: (error) => console.error('[ensync-open-local-file]', error),
  }))
  const recentProjectHandlers = createRecentProjectHandlers({
    isAuthorized: isAuthorizedNativeEvent,
    store: recentProjectStore,
    onChanged: (state) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (window.isDestroyed() || !nativeWindows.ownsWebContents(window.webContents)
          || !isAppUrl(window.webContents.getURL())) continue
        window.webContents.send(RECENT_PROJECTS_CHANGED_CHANNEL, state)
      }
    },
  })
  ipcMain.handle(RECENT_PROJECTS_GET_CHANNEL, recentProjectHandlers.get)
  ipcMain.handle(RECENT_PROJECTS_MIGRATE_CHANNEL, recentProjectHandlers.migrate)
  ipcMain.handle(RECENT_PROJECTS_REMEMBER_CHANNEL, recentProjectHandlers.remember)
  const devicePreferencesHandlers = createDevicePreferencesHandlers({
    isAuthorized: isAuthorizedNativeEvent,
    store: devicePreferencesStore,
  })
  ipcMain.handle(DEVICE_PREFERENCES_GET_CHANNEL, devicePreferencesHandlers.get)
  ipcMain.handle(
    COMPLETION_NOTIFICATION_PREFERENCES_SET_CHANNEL,
    devicePreferencesHandlers.setCompletionNotifications,
  )
  ipcMain.handle(SYNC_SERVICE_URL_SET_CHANNEL, async (event, value) => {
    const updated = devicePreferencesHandlers.setSyncServiceUrl(event, value)
    if (updated) await writeHostSyncConfig(updated.syncServiceUrl)
    return updated
  })

  const tunnelGuarded = async (event, action) => {
    if (!isAuthorizedNativeEvent(event)) return null
    try {
      return { ok: true, ...(await action()) }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'The phone connection setup failed.',
      }
    }
  }
  ipcMain.handle(CLOUDFLARE_TUNNEL_STATUS_CHANNEL, (event) => (
    isAuthorizedNativeEvent(event) ? cloudflareTunnelManager?.status() ?? null : null
  ))
  ipcMain.handle(CLOUDFLARE_TUNNEL_SETUP_CHANNEL, (event, input) => tunnelGuarded(event, async () => {
    return { status: await cloudflareTunnelManager.setup(input ?? {}) }
  }))
  ipcMain.handle(CLOUDFLARE_TUNNEL_START_CHANNEL, (event) => tunnelGuarded(event, async () => {
    return { status: cloudflareTunnelManager.status(), started: await cloudflareTunnelManager.start() }
  }))
  ipcMain.handle(CLOUDFLARE_TUNNEL_STOP_CHANNEL, (event) => tunnelGuarded(event, async () => {
    cloudflareTunnelManager.stop()
    return { status: cloudflareTunnelManager.status() }
  }))
  ipcMain.handle(CLOUDFLARE_TUNNEL_CLEAR_CHANNEL, (event) => tunnelGuarded(event, async () => {
    await cloudflareTunnelManager.clear()
    return { status: cloudflareTunnelManager.status() }
  }))
  ipcMain.handle(CLOUDFLARE_TUNNEL_QUICK_START_CHANNEL, (event) => tunnelGuarded(event, async () => {
    const quick = await cloudflareTunnelManager.startQuick()
    return { status: cloudflareTunnelManager.status(), quick }
  }))
  ipcMain.handle(CLOUDFLARE_TUNNEL_QUICK_STOP_CHANNEL, (event) => tunnelGuarded(event, async () => {
    cloudflareTunnelManager.stopQuick({ disable: true })
    return { status: cloudflareTunnelManager.status() }
  }))

  for (const [channel, action] of updateIpcActions({
    getSnapshot: () => updateManager.getSnapshot(),
    checkForUpdates: (explicit) => updateManager.checkForUpdates(explicit),
    downloadUpdate: (explicit) => updateManager.downloadUpdate(explicit),
    cancelDownload: () => updateManager.cancelDownload(),
    applyUpdate: () => updateManager.applyUpdate(),
    quitAndInstall: () => updateManager.quitAndInstall(),
    setChannel: (value) => updateManager.setChannel(value),
    setMode: (value) => updateManager.setMode(value),
  })) {
    ipcMain.handle(channel, createAuthorizedUpdateHandler({
      isAuthorized: isAuthorizedNativeEvent,
      action,
    }))
  }
  nativeBridgeRegistered = true
}

function unregisterNativeBridge() {
  // Do not create a live-renderer gap during quit/recovery. The process can
  // release its handlers only after the last registered window is gone.
  if (nativeWindows.size > 0) return false
  workspaceIdentityIpc.dispose()
  if (!nativeBridgeRegistered) return true
  ipcMain.removeListener(WORKSPACE_SNAPSHOT_LIST_CHANNEL, workspaceSnapshotIpc.list)
  ipcMain.removeListener(WORKSPACE_SNAPSHOT_READ_CHANNEL, workspaceSnapshotIpc.read)
  ipcMain.removeListener(WORKSPACE_SNAPSHOT_WRITE_CHANNEL, workspaceSnapshotIpc.write)
  ipcMain.removeListener(WORKSPACE_SNAPSHOT_ARCHIVE_CHANNEL, workspaceSnapshotIpc.archive)
  ipcMain.removeHandler(CHAT_FILE_PICKER_CHANNEL)
  ipcMain.removeHandler(PROJECT_FOLDER_PICKER_CHANNEL)
  ipcMain.removeHandler(TITLEBAR_APPEARANCE_CHANNEL)
  ipcMain.removeHandler(ACTIVE_RUNS_PUBLISH_CHANNEL)
  ipcMain.removeHandler(ACTIVE_RUN_MATCH_CHANNEL)
  ipcMain.removeHandler(ACTIVE_RUN_CLAIM_CHANNEL)
  ipcMain.removeHandler(ACTIVE_RUN_CLAIM_FINALIZE_CHANNEL)
  ipcMain.removeHandler(ACTIVE_RUN_CLAIM_RELEASE_CHANNEL)
  ipcMain.removeHandler(WORKSPACE_FOCUS_CHANNEL)
  ipcMain.removeHandler(QUEUED_MESSAGE_HANDOFF_CHANNEL)
  ipcMain.removeListener(QUEUED_MESSAGE_HANDOFF_ACK_CHANNEL, queuedMessageHandoffs.ack)
  ipcMain.removeHandler(WORKSPACE_OPEN_PROJECT_CHANNEL)
  ipcMain.removeHandler(WORKSPACE_OPEN_PATH_CHANNEL)
  ipcMain.removeHandler(WORKSPACE_REVEAL_PATH_CHANNEL)
  ipcMain.removeHandler(WORKSPACE_RESOLVE_PATHS_CHANNEL)
  ipcMain.removeHandler(WORKSPACE_RECOVERY_CHANNEL)
  ipcMain.removeHandler(CODEX_CONVERSATION_IMPORT_CHANNEL)
  ipcMain.removeHandler(LOCAL_FILE_OPEN_CHANNEL)
  ipcMain.removeHandler(RECENT_PROJECTS_GET_CHANNEL)
  ipcMain.removeHandler(RECENT_PROJECTS_MIGRATE_CHANNEL)
  ipcMain.removeHandler(RECENT_PROJECTS_REMEMBER_CHANNEL)
  ipcMain.removeHandler(DEVICE_PREFERENCES_GET_CHANNEL)
  ipcMain.removeHandler(COMPLETION_NOTIFICATION_PREFERENCES_SET_CHANNEL)
  ipcMain.removeHandler(SYNC_SERVICE_URL_SET_CHANNEL)
  ipcMain.removeHandler(CLOUDFLARE_TUNNEL_STATUS_CHANNEL)
  ipcMain.removeHandler(CLOUDFLARE_TUNNEL_SETUP_CHANNEL)
  ipcMain.removeHandler(CLOUDFLARE_TUNNEL_START_CHANNEL)
  ipcMain.removeHandler(CLOUDFLARE_TUNNEL_STOP_CHANNEL)
  ipcMain.removeHandler(CLOUDFLARE_TUNNEL_CLEAR_CHANNEL)
  ipcMain.removeHandler(CLOUDFLARE_TUNNEL_QUICK_START_CHANNEL)
  ipcMain.removeHandler(CLOUDFLARE_TUNNEL_QUICK_STOP_CHANNEL)
  ipcMain.removeHandler(UPDATE_GET_STATE_CHANNEL)
  ipcMain.removeHandler(UPDATE_CHECK_CHANNEL)
  ipcMain.removeHandler(UPDATE_DOWNLOAD_CHANNEL)
  ipcMain.removeHandler(UPDATE_CANCEL_CHANNEL)
  ipcMain.removeHandler(UPDATE_APPLY_CHANNEL)
  ipcMain.removeHandler(UPDATE_QUIT_AND_INSTALL_CHANNEL)
  ipcMain.removeHandler(UPDATE_SET_CHANNEL_CHANNEL)
  ipcMain.removeHandler(UPDATE_SET_MODE_CHANNEL)
  nativeBridgeRegistered = false
  return true
}

function broadcastUpdateSnapshot(snapshot) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (
      window.isDestroyed()
      || !nativeWindows.ownsWebContents(window.webContents)
      || !isAppUrl(window.webContents.getURL())
    ) continue
    window.webContents.send(UPDATE_STATE_CHANNEL, snapshot)
  }
}

async function stopRuntime() {
  unregisterNativeBridge()
  if (appProtocolRegistered) {
    protocol.unhandle(APP_SCHEME)
    appProtocolRegistered = false
  }
  // Closing Ensync releases only this shell's lease. The detached Host keeps
  // active provider jobs and their output buffer alive for the next launch.
  const stoppingHost = hostController?.release()
  hostController = null
  // The loopback Sync service and the quick tunnel are detached daemons that
  // deliberately outlive this shell: the next launch reattaches them, so the
  // phone/Mac URL stays stable across an app rebuild or relaunch instead of
  // rotating. Only an explicit "disable phone access" stops the quick tunnel
  // and its URL.
  await Promise.allSettled([stoppingHost])
}

async function ensureRuntime() {
  if (runtimeStart) return runtimeStart
  if (hostController && appProtocolRegistered) return

  const paths = runtimePaths()
  runtimeStart = (async () => {
    const configuredSyncServiceUrl = devicePreferencesStore?.get().syncServiceUrl ?? null
    await writeHostSyncConfig(configuredSyncServiceUrl)
    const localSync = await startLocalSyncService({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      repositoryRoot: resolve(desktopRoot, '..'),
      userDataPath: app.getPath('userData'),
      env: {
        ...process.env,
        ...(configuredSyncServiceUrl ? { ENSYNC_SYNC_SERVICE_URL: configuredSyncServiceUrl } : {}),
      },
    })
    const effectiveSyncServiceUrl = configuredSyncServiceUrl || localSync.url || null
    const controller = new HostProcessController({
      bootstrapPath: paths.bootstrapPath,
      hostEntryPath: paths.hostEntryPath,
      executable: process.execPath,
      // The Host runs outside any project so a deleted or moved folder can
      // never strand it, but its working directory is not a project: passing
      // the home directory as the default only stranded the first run in "A
      // home directory is too broad to become one Ensync project repository."
      // The Host resolves its own default from the shell's recent projects.
      cwd: app.getPath('home'),
      env: {
        ENSYNC_HOST_PROJECT_ISOLATION_ROOT: join(app.getPath('userData'), HOST_PROJECT_ISOLATION_DIRECTORY),
        ENSYNC_HOST_SYNC_CONFIG_FILE: join(app.getPath('userData'), HOST_SYNC_CONFIG_FILENAME),
        ...(effectiveSyncServiceUrl ? { ENSYNC_SYNC_SERVICE_URL: effectiveSyncServiceUrl } : {}),
      },
      stateFilePath: join(app.getPath('userData'), HOST_DAEMON_STATE_FILENAME),
      journalFilePath: join(app.getPath('userData'), HOST_JOB_JOURNAL_FILENAME),
      // Packaged macOS hands the Host to launchd so TCC treats it as Ensync.app
      // itself rather than as a child of whichever window happened to start it.
      ...(app.isPackaged && process.platform === 'darwin'
        ? { launchStrategy: createLaunchdHostLaunch() }
        : {}),
    })
    await controller.start()
    try {
      const handler = await createAppProtocolHandler({
        uiRoot: paths.uiRoot,
        // Resolve the endpoint for every API request. Healthy traffic reuses
        // the cached lease; if the detached Host actually ended, the controller
        // starts exactly one journal-aware replacement before proxying.
        resolveHostConnection: (options) => controller.ensureConnected(options),
      })
      protocol.handle(APP_SCHEME, handler)
      hostController = controller
      appProtocolRegistered = true
    } catch (error) {
      await controller.stop()
      throw error
    }
  })()

  try {
    await runtimeStart
  } finally {
    runtimeStart = null
  }
}

function isAppUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === `${APP_SCHEME}:` && url.hostname === APP_HOST
  } catch {
    return false
  }
}

async function createWindow(workspaceIdentity) {
  if (!isNativeWorkspaceIdentity(workspaceIdentity)) {
    throw new Error('A verified native workspace identity is required to create a window.')
  }
  const existingWindow = nativeWindows.windowForWorkspace(workspaceIdentity.id)
  if (existingWindow) {
    showWindow(existingWindow)
    return existingWindow
  }

  // This synchronous assertion must precede BrowserWindow construction: the
  // preload can invoke identity IPC as soon as navigation starts.
  workspaceIdentityIpc.register()
  await ensureRuntime()
  const existingWindowAfterRuntimeStart = nativeWindows.windowForWorkspace(workspaceIdentity.id)
  if (existingWindowAfterRuntimeStart) {
    showWindow(existingWindowAfterRuntimeStart)
    return existingWindowAfterRuntimeStart
  }

  const placement = resolveWindowPlacement({
    state: windowStateStore?.get(workspaceIdentity.id) ?? null,
    displays: screen.getAllDisplays(),
  })
  const window = new BrowserWindow({
    ...placement.bounds,
    ...nativeWindowFrameOptions(process.platform),
    minWidth: MINIMUM_WINDOW_BOUNDS.width,
    minHeight: MINIMUM_WINDOW_BOUNDS.height,
    fullscreen: placement.fullScreen,
    show: false,
    backgroundColor: '#17181c',
    title: 'Ensync',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: join(desktopRoot, 'src', 'preload.cjs'),
      sandbox: true,
      spellcheck: true,
    },
  })
  // Maximize before the window is shown so restoration never flashes at the
  // restored size first. Full screen is already applied by the constructor.
  if (placement.maximized && !placement.fullScreen) window.maximize()
  nativeWindows.add(window, workspaceIdentity)
  const recovery = createRendererCrashRecovery()
  let recoveryBlockedNoticeShown = false
  let preserveWorkspaceRecord = false

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return
    event.preventDefault()
    if (url.startsWith('https://')) void shell.openExternal(url)
  })
  window.webContents.on('did-finish-load', () => {
    recovery.rendererLoaded()
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    if (quitting || window.isDestroyed()) return
    if (!recovery.requestReload(details)) {
      if (!recoveryBlockedNoticeShown) {
        recoveryBlockedNoticeShown = true
        dialog.showErrorBox(
          'Ensync stopped reloading',
          'The workspace renderer ended repeatedly. Ensync kept the last committed workspace snapshot and stopped automatic reloads to avoid a crash loop. Close and reopen the app after checking the installation.',
        )
      }
      return
    }

    void ensureRuntime()
      .then(() => {
        if (!quitting && !window.isDestroyed()) {
          return window.loadURL(`${APP_ORIGIN}/`)
        }
        return undefined
      })
      .catch((error) => {
        console.error('[ensync-renderer-recovery]', error)
        if (!recoveryBlockedNoticeShown) {
          recoveryBlockedNoticeShown = true
          dialog.showErrorBox(
            'Ensync could not recover the workspace',
            error instanceof Error ? error.message : 'The renderer could not be reloaded.',
          )
        }
      })
  })
  let windowStateTimer = null
  const persistWindowState = () => {
    if (windowStateTimer) {
      clearTimeout(windowStateTimer)
      windowStateTimer = null
    }
    const state = readNativeWindowState(window)
    if (state) windowStateStore?.save(workspaceIdentity.id, state)
  }
  const scheduleWindowStatePersist = () => {
    if (windowStateTimer) clearTimeout(windowStateTimer)
    windowStateTimer = setTimeout(persistWindowState, WINDOW_STATE_PERSIST_DELAY_MS)
  }
  for (const event of ['resize', 'move']) window.on(event, scheduleWindowStatePersist)
  for (const event of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
    window.on(event, persistWindowState)
  }
  // 'close' still has live geometry; 'closed' does not.
  window.on('close', persistWindowState)

  window.on('focus', () => {
    nativeWindows.focus(window)
    nativeWorkspaceStore?.touch(workspaceIdentity.id)
  })
  window.once('ready-to-show', () => showWindow(window))
  window.on('closed', () => {
    if (windowStateTimer) {
      clearTimeout(windowStateTimer)
      windowStateTimer = null
    }
    recovery.dispose()
    queuedMessageHandoffs.removeWorkspace(workspaceIdentity.id)
    projectLaunchByWorkspace.delete(workspaceIdentity.id)
    const retainWorkspace = shouldRetainNativeWorkspaceOnClose({
      identity: workspaceIdentity,
      quitting: quitting || preserveWorkspaceRecord,
      platform: process.platform,
      openWindowCount: nativeWindows.size,
    })
    if (!retainWorkspace) {
      nativeWorkspaceStore?.remove(workspaceIdentity.id)
      // A workspace that will never reopen must not leave its geometry behind as
      // the shape the next new window inherits.
      windowStateStore?.remove(workspaceIdentity.id)
    }
    nativeWindows.remove(window)
  })
  try {
    await window.loadURL(`${APP_ORIGIN}/`)
    return window
  } catch (error) {
    preserveWorkspaceRecord = true
    if (!window.isDestroyed()) window.destroy()
    throw error
  }
}

if (!singleInstance) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!showWindow()) openNewWindow()
  })
  app.on('before-quit', (event) => {
    if (quitting) return
    event.preventDefault()
    quitting = true
    void stopRuntime().finally(() => app.quit())
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
  app.on('activate', () => {
    if (nativeWindows.size > 0) showWindow()
    else {
      const identity = nativeWorkspaceStore?.ensureRestorable()
      if (identity) void createWindow(identity).catch(handleStartupFailure)
    }
  })

  // Do not top-level-await app readiness from an ESM main module. Electron waits
  // for module evaluation before completing parts of startup on some platforms.
  void app.whenReady().then(() => {
    nativeWorkspaceStore = createNativeWorkspaceStore({
      filePath: join(app.getPath('userData'), NATIVE_WORKSPACE_STATE_FILENAME),
    })
    recentProjectStore = createRecentProjectStore({
      filePath: join(app.getPath('userData'), RECENT_PROJECTS_FILENAME),
      // Recent projects are folders to pick up again; the home directory is
      // never one Ensync can run in, so the registry drops it and tells the
      // renderer which path that is.
      homePath: app.getPath('home'),
    })
    devicePreferencesStore = createDevicePreferencesStore({
      filePath: join(app.getPath('userData'), DEVICE_PREFERENCES_FILENAME),
    })
    windowStateStore = createWindowStateStore({
      filePath: join(app.getPath('userData'), NATIVE_WINDOW_STATE_FILENAME),
    })
    cloudflareTunnelManager = new CloudflareTunnelManager({
      store: createCloudflareTunnelStore({
        filePath: join(app.getPath('userData'), CLOUDFLARE_TUNNEL_STORE_FILENAME),
        encrypt: (value) => {
          if (!safeStorage.isEncryptionAvailable()) {
            throw new Error('Secure credential storage is unavailable on this device.')
          }
          return safeStorage.encryptString(value).toString('base64')
        },
        decrypt: (value) => {
          if (!safeStorage.isEncryptionAvailable()) return null
          return safeStorage.decryptString(Buffer.from(value, 'base64'))
        },
      }),
      userDataPath: app.getPath('userData'),
      appBinsDir: join(app.getPath('userData'), 'bin'),
      log: (message) => console.log('[ensync-tunnel]', message),
    })
    // Reconnect an already-configured named tunnel so phone access survives an
    // app relaunch without the user touching anything. Best-effort and
    // non-blocking.
    void cloudflareTunnelManager.start().catch((error) => {
      console.error('[ensync-tunnel] reconnect failed:', error?.message ?? error)
    })
    // A quick tunnel was enabled in a previous session; republish a fresh
    // zero-config URL automatically instead of asking the user to click again.
    if (cloudflareTunnelManager.quickEnabled()) {
      void cloudflareTunnelManager.startQuick().catch((error) => {
        console.error('[ensync-tunnel] quick reconnect failed:', error?.message ?? error)
      })
    }
    const installedBuildInfo = app.isPackaged
      ? readBuildInfoFile(join(process.resourcesPath, 'build-info.json'), { expectedVersion: app.getVersion() })
      : null
    updateManager = createUpdateManager({
      installedVersion: app.getVersion(),
      installedBuildId: installedBuildInfo?.buildId ?? null,
      platform: process.platform,
      storeManaged: process.windowsStore === true,
      isPackaged: app.isPackaged,
      executablePath: process.execPath,
      manifestUrls: configuredUpdateManifestUrls(),
      preferences: devicePreferencesStore,
      tempRoot: app.getPath('temp'),
      openInstaller: (path) => shell.openPath(path),
      onSnapshotChange: broadcastUpdateSnapshot,
    })
    // Register native IPC before awaiting updater initialization. On macOS an
    // activate event may create a window while that async work is in flight.
    registerNativeBridge()
    installApplicationMenu()
    nativeWorkspaceStore.ensureRestorable()
    // Older builds could drop the canonical workspace; reopen it so saved chats stay reachable.
    nativeWorkspaceStore.ensureCanonical()
    // The update service schedules its own checks: 30 seconds after this
    // resolves, then hourly, honouring the user's `update.mode`. A build that is
    // unsupported, unsigned, Store-managed or without a feed lands in Disabled
    // here and never schedules anything.
    return updateManager.initialize()
  }).then(() => {
    const retainedIdentities = nativeWorkspaceStore.list()
    const startupFocusIdentity = retainedIdentities.at(-1)
    const identities = nativeWorkspaceRestorationOrder(retainedIdentities)
    return identities.reduce(
      (previous, identity) => previous.then(() => createWindow(identity)),
      Promise.resolve(),
    ).then(() => {
      // Canonical must hydrate first, but the last-used retained workspace must
      // be visible after restoration. Otherwise a clean secondary window can
      // make the user's saved chats look as if they disappeared.
      if (startupFocusIdentity) {
        showWindow(nativeWindows.windowForWorkspace(startupFocusIdentity.id))
      }
    })
  }).catch(handleStartupFailure)
}

async function handleStartupFailure(error) {
  const message = error instanceof Error ? error.message : 'Unknown desktop startup error.'
  console.error(error)
  await stopRuntime()
  dialog.showErrorBox('Ensync could not start', message)
  app.quit()
}

function handleWindowCreationFailure(error) {
  const message = error instanceof Error ? error.message : 'Unknown window creation error.'
  console.error(error)
  dialog.showErrorBox('Ensync could not open a new window', message)
}
