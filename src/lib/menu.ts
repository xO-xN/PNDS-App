import { CREATION_CONSOLE_LABEL } from '@/lib/creation-console-protocol'
import { closeCreationConsole } from '@/lib/creation-console-window'
import { usePerformanceRoleStore } from '@/store/performance-role-store'
import {
  canRefreshClientScore,
  useClientParticipationStore,
} from '@/store/client-participation-store'
/**
 * Application menu builder using Tauri's JavaScript API.
 *
 * PNDS keeps the macOS menu bar available in every state (§10.1): the app
 * menu, plus standard File/Edit/Window submenus for text editing
 * shortcuts. ⌘W and ⌘Q are custom items (their flows confirm with a live
 * session first); the remaining standard items stay predefined.
 *
 * v1.2.0 (issue #13): Settings… ⌘, toggles the in-app settings panel,
 * File > Add Project… ⌘O opens the project folder picker, About routes to
 * the panel's About section (the native dialog is retired), and the dead
 * Window > Zoom item is gone.
 *
 * v1.3.0 (issue #52): the Window menu carries a permanent address segment
 * (Performer / Conductor) — see setupMenuStateListener for its rebuild
 * triggers beyond language changes.
 *
 * v1.3.0 (issue #56): the Help menu (macOS's last submenu) — ⌘? (the
 * physical chord ⇧⌘/) opens the help center on its search box, the
 * three document entries open it on the matching corpus page. ⌘W now
 * dispatches on the FOCUSED window: with the help center front it
 * closes that window, not the main flow behind it.
 */
import { refreshMonitorFromDisk } from '@/lib/creation-runtime-updates'
import { setPerformerWindowVisible } from '@/lib/performer-window'
import { isPerformerWindow } from '@/lib/performer-protocol'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'
import {
  Menu,
  MenuItem,
  Submenu,
  PredefinedMenuItem,
} from '@tauri-apps/api/menu'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import i18n from '@/i18n/config'
import { logger } from '@/lib/logger'
import { buildMonitorUrl, effectiveHostAddress } from '@/lib/monitor-url'
import { notifications } from '@/lib/notifications'
import { promptOpenProject } from '@/lib/open-project'
import { checkForUpdates } from '@/lib/updater'
import { manualCheckRenderer } from '@/store/updater-store'
import {
  closeHelpWindow,
  HELP_WINDOW_LABEL,
  openHelpWindow,
} from '@/lib/help-window'
import {
  closeProjectionWindow,
  PROJECTION_WINDOW_LABEL,
  toggleProjectionFullscreen,
  toggleProjectionGate,
} from '@/lib/projection-window'
import { emitProjectionAction } from '@/lib/events'
import {
  canStartClientProjection,
  restartHostProjectionVenue,
} from '@/lib/projection-participation'
import { projectionActionLabel } from '@/lib/projection-state'
import { commands } from '@/lib/tauri-bindings'
import { useWindowStore } from '@/store/window-store'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { useCreationTestStore } from '@/store/creation-test-store'
import { useProjectStore } from '@/store/project-store'
import { useCreationStore } from '@/store/creation-store'
import { useProjectionStore } from '@/store/projection-store'
import { useSettingsStore } from '@/store/settings-store'
import { isSessionBusy, useSessionStore } from '@/store/session-store'
import {
  requestClose,
  requestQuit,
  toggleFullscreen,
} from '@/store/window-store'
import { startRename } from '@/lib/project-rename'
import {
  canRestoreCreationWorkspace,
  hasOpenOverlay,
  hasOpenOverlayBesidesSettings,
  isEditableTarget,
} from '@/hooks/use-command-keyboard'
import { toggleMasterMute } from '@/lib/volume-control'
import {
  canLoadFocusedPerformanceProject,
  loadPerformanceProject,
  canSelectFocusedPerformanceProject,
  requestPerformanceClose,
  selectPerformanceProject,
} from '@/lib/performance-selection'

const APP_NAME = 'PNDS'

/** v1.3.0 (#52): click-to-copy for the Window menu address items. The
 * toast names the copied URL — two look-alike items must never leave the
 * operator guessing which one landed in the clipboard. */
async function copyAddress(url: string): Promise<void> {
  try {
    await writeText(url)
    notifications.success(i18n.t('menu.addressCopied'), url)
  } catch (error) {
    logger.warn('Failed to copy address to clipboard', { error, url })
    notifications.error(i18n.t('toast.error.generic'))
  }
}

/**
 * The focused window's label — "main" on an unfocused moment or a failed
 * query. Every focused-window dispatch below (and ⌘W's) reads through
 * this one helper, so the fallback posture is one decision, not four.
 */
async function focusedLabel(): Promise<string> {
  const focused = await commands.focusedWindowLabel()
  return focused.status === 'ok' ? focused.data : 'main'
}

/**
 * v1.3.0 (#56): ⌘W acts on the FRONT window. The menu's Close Window
 * accelerator fires app-wide, so with a secondary window focused it must
 * close that window — running the main window's close flow instead
 * would hide the app (or pop its session confirm) behind the user's
 * back. v1.5.0 (#129): the projection window joins the dispatch —
 * closing it is a plain destroy: the running session and the main
 * window are untouched (临时撤投影不影响演出).
 */
async function closeFrontWindow(): Promise<void> {
  const focused = await focusedLabel()
  if (isPerformerWindow(focused)) {
    await setPerformerWindowVisible(focused, false)
    return
  }
  if (focused === CREATION_CONSOLE_LABEL) {
    await closeCreationConsole()
    return
  }
  if (focused === HELP_WINDOW_LABEL) {
    await closeHelpWindow()
    return
  }
  if (focused === PROJECTION_WINDOW_LABEL) {
    await closeProjectionWindow()
    return
  }
  const { phase, pageUrl } = useClientParticipationStore.getState().snapshot
  if (phase === 'leaving') return
  if (pageUrl) {
    if (
      focused === 'main' &&
      usePerformanceRoleStore.getState().role === 'client' &&
      !useCreationStore.getState().active
    )
      requestPerformanceClose()
    return
  }
  if (useSessionStore.getState().sessionStatus === 'ready') {
    if (
      focused === 'main' &&
      usePerformanceRoleStore.getState().role === 'host' &&
      !useCreationStore.getState().active
    )
      requestPerformanceClose()
    return
  }
  void requestClose()
}

/**
 * v1.5.0 (#131): ⌘=/⌘-/⌘0 act on the FOCUSED window's monitor zoom —
 * the projection window's value is its own (page-local, alive with the
 * window, never in preferences), the main window's stays the session
 * store's. Main focused (or an unfocused moment) keeps the existing
 * store actions.
 */
async function dispatchMonitorZoom(
  kind: 'zoom-in' | 'zoom-out' | 'zoom-reset'
): Promise<void> {
  const focused = await focusedLabel()
  if (focused === CREATION_CONSOLE_LABEL || isPerformerWindow(focused)) return
  if (focused === PROJECTION_WINDOW_LABEL) {
    void emitProjectionAction({ kind })
    return
  }
  const session = useSessionStore.getState()
  if (kind === 'zoom-in') session.zoomIn()
  else if (kind === 'zoom-out') session.zoomOut()
  else session.resetZoom()
}

/**
 * ⌘⇧R refreshes the loaded Client score or the local saved score pages.
 * Local monitor refresh also reaches the projection window (#131).
 */
function refreshScorePages(): void {
  if (!hostControlsAllowed()) {
    void useClientParticipationStore.getState().refresh()
    return
  }
  if (useCreationStore.getState().active)
    void useCreationTestStore.getState().refresh()
  else
    void refreshMonitorFromDisk().catch(error => {
      logger.warn('Could not refresh monitor', { error })
      void notifications.error(i18n.t('toast.error.generic'))
    })
  if (!restartHostProjectionVenue())
    void emitProjectionAction({ kind: 'reload-monitor' })
}

/**
 * v1.5.0 (#131): ⌃⌘F toggles the FOCUSED window's fullscreen — the
 * projection window keeps its native titlebar and toggles its own state
 * (no main-window chrome machinery involved); main keeps the shared
 * fullscreen action (menu, sidebar button, §7.4 single action).
 */
async function dispatchFullscreenToggle(): Promise<void> {
  const focused = await focusedLabel()
  if (focused === CREATION_CONSOLE_LABEL || isPerformerWindow(focused)) {
    const window = await WebviewWindow.getByLabel(focused)
    if (window) await window.setFullscreen(!(await window.isFullscreen()))
    return
  }
  if (focused === PROJECTION_WINDOW_LABEL) {
    await toggleProjectionFullscreen()
    return
  }
  void toggleFullscreen()
}

/**
 * Sequence token for in-flight menu builds. Every buildAppMenu entry
 * bumps it; a build installs itself only if it is still the latest —
 * selection, LAN and language changes can each fire a rebuild in quick
 * succession, and an older build finishing last must not install its
 * stale addresses over a newer one (last write wins).
 */
let menuBuildSeq = 0

/**
 * Build and set the application menu with translated labels.
 */
function hostControlsAllowed(): boolean {
  return (
    useCreationStore.getState().active ||
    usePerformanceRoleStore.getState().role === 'host'
  )
}
export async function buildAppMenu(): Promise<Menu> {
  const seq = ++menuBuildSeq
  const t = i18n.t.bind(i18n)
  const hostControls = hostControlsAllowed()

  try {
    const appSubmenu = await Submenu.new({
      text: APP_NAME,
      items: [
        // v1.2.0 (issue #13): About routes to the settings panel's About
        // section — one version surface, app-styled. The native message
        // dialog is retired.
        await MenuItem.new({
          id: 'about',
          text: t('menu.about', { appName: APP_NAME }),
          action: () => useSettingsStore.getState().openSettings('about'),
        }),
        // v1.2.0 (issue #13): macOS-conventional Settings entry; same
        // toggle as the ⌘, keyboard shortcut.
        await MenuItem.new({
          id: 'settings',
          text: t('menu.settings'),
          accelerator: 'Cmd+Comma',
          // Same overlay guard as the ⌘, keyboard entry: never stack the
          // panel on another modal (close/quit confirms).
          action: () => {
            if (hasOpenOverlayBesidesSettings()) return
            useSettingsStore.getState().toggleSettings()
          },
        }),
        await PredefinedMenuItem.new({ item: 'Separator' }),
        await MenuItem.new({
          id: 'check-updates',
          text: t('menu.checkForUpdates'),
          // v1.4.3 (#121): check-only — the available toast points at
          // Releases; a check failure escalates to the App-styled
          // failure dialog.
          action: () => void checkForUpdates(manualCheckRenderer),
        }),
        await PredefinedMenuItem.new({ item: 'Separator' }),
        await PredefinedMenuItem.new({
          item: 'Hide',
          text: t('menu.hide', { appName: APP_NAME }),
        }),
        await PredefinedMenuItem.new({
          item: 'HideOthers',
          text: t('menu.hideOthers'),
        }),
        await PredefinedMenuItem.new({
          item: 'ShowAll',
          text: t('menu.showAll'),
        }),
        await PredefinedMenuItem.new({ item: 'Separator' }),
        // v1.1.2 T7 (spec issue #11): custom ⌘Q — the predefined Quit item
        // cannot be intercepted, so it is replaced. With a live session an
        // app-styled confirm dialog opens first; otherwise the app exits
        // immediately (no fade — §7.4).
        await MenuItem.new({
          id: 'quit-app',
          text: t('menu.quit', { appName: APP_NAME }),
          accelerator: 'Cmd+Q',
          action: () => void requestQuit(),
        }),
      ],
    })

    const fileSubmenu = await Submenu.new({
      text: t('menu.file'),
      items: [
        // v1.2.0 (issue #13): ⌘O opens the add-project folder picker — the
        // same flow as the sidebar "+" button.
        await MenuItem.new({
          id: 'add-project',
          enabled: hostControls,
          text: t('menu.addProject'),
          accelerator: 'Cmd+O',
          action: () => {
            if (hostControlsAllowed()) void promptOpenProject()
          },
        }),
        // §v1.1.1: custom ⌘W — the predefined Close Window is non-functional
        // on this window. A running performance uses the bottom-left
        // confirmation for closing the project or exiting Client participation.
        // v1.3.0 (#56): the action dispatches on the focused window —
        // see closeFrontWindow.
        await MenuItem.new({
          id: 'close-window',
          text: t('menu.closeWindow'),
          accelerator: 'Cmd+W',
          action: () => {
            void closeFrontWindow()
          },
        }),
      ],
    })

    const editSubmenu = await Submenu.new({
      text: t('menu.edit'),
      items: [
        await PredefinedMenuItem.new({ item: 'Undo', text: t('menu.undo') }),
        await PredefinedMenuItem.new({ item: 'Redo', text: t('menu.redo') }),
        await PredefinedMenuItem.new({ item: 'Separator' }),
        await PredefinedMenuItem.new({ item: 'Cut', text: t('menu.cut') }),
        await PredefinedMenuItem.new({ item: 'Copy', text: t('menu.copy') }),
        await PredefinedMenuItem.new({ item: 'Paste', text: t('menu.paste') }),
        await PredefinedMenuItem.new({
          item: 'SelectAll',
          text: t('menu.selectAll'),
        }),
        await PredefinedMenuItem.new({ item: 'Separator' }),
        // v1.1.2 T6: ⌘R rename — same action and guards as the keyboard
        // entry (spec issue #10: 同加速键、单一触发源). The native
        // accelerator consumes ⌘R before the webview, so the menu path
        // needs the same text-input / open-overlay escapes.
        await MenuItem.new({
          id: 'rename-project',
          enabled: hostControls,
          text: t('menu.renameProject'),
          accelerator: 'Cmd+R',
          action: () => {
            if (
              !hostControlsAllowed() ||
              useCreationStore.getState().active ||
              useCreationStore.getState().modePhase !== 'idle' ||
              hasOpenOverlay() ||
              isEditableTarget(document.activeElement)
            )
              return
            startRename()
          },
        }),
      ],
    })

    // §v1.1.1: browser-style monitor controls. Zoom only acts while the
    // session is ready (the store actions no-op otherwise).
    const selectionEnabled = await canSelectFocusedPerformanceProject()
    const loadEnabled = await canLoadFocusedPerformanceProject()
    const viewSubmenu = await Submenu.new({
      text: t('menu.view'),
      items: [
        await MenuItem.new({
          id: 'select-previous-project',
          text: t('menu.selectPreviousProject'),
          accelerator: 'Cmd+Alt+ArrowUp',
          enabled: selectionEnabled,
          action: () => void selectPerformanceProject(-1),
        }),
        await MenuItem.new({
          id: 'select-next-project',
          text: t('menu.selectNextProject'),
          accelerator: 'Cmd+Alt+ArrowDown',
          enabled: selectionEnabled,
          action: () => void selectPerformanceProject(1),
        }),
        await MenuItem.new({
          id: 'load-selected-project',
          text: t('menu.loadSelectedProject'),
          accelerator: 'Cmd+Alt+Enter',
          enabled: loadEnabled,
          action: () => void loadPerformanceProject(),
        }),
        await PredefinedMenuItem.new({ item: 'Separator' }),
        await MenuItem.new({
          id: 'zoom-in',
          enabled: hostControls,
          text: t('menu.zoomIn'),
          accelerator: 'Cmd+=',
          // v1.5.0 (#131): dispatches on the focused window.
          action: () => {
            if (hostControlsAllowed()) void dispatchMonitorZoom('zoom-in')
          },
        }),
        await MenuItem.new({
          id: 'zoom-out',
          enabled: hostControls,
          text: t('menu.zoomOut'),
          accelerator: 'Cmd+-',
          action: () => {
            if (hostControlsAllowed()) void dispatchMonitorZoom('zoom-out')
          },
        }),
        await MenuItem.new({
          id: 'actual-size',
          enabled: hostControls,
          text: t('menu.actualSize'),
          accelerator: 'Cmd+0',
          action: () => {
            if (hostControlsAllowed()) void dispatchMonitorZoom('zoom-reset')
          },
        }),
        await PredefinedMenuItem.new({ item: 'Separator' }),
        // v1.2.2 (#30 feedback): ⌘M mute. The accelerator exists to CLAIM
        // the key from macOS's native hide/minimize — like ⌘Q, the native
        // path is replaced, not layered on. Unlike ⌘R it carries no
        // text-input/overlay guards: mute is a pure audio mutation (no UI
        // opens), and emergency silence should work under any overlay.
        // No-op unless the volume can act (volumeAdjustable inside).
        await MenuItem.new({
          id: 'mute-toggle',
          enabled: hostControls,
          text: t('menu.mute'),
          accelerator: 'Cmd+M',
          action: () => {
            if (hostControlsAllowed()) toggleMasterMute()
          },
        }),
        await MenuItem.new({
          id: 'restore-creation-workspace',
          text: t('creation.restoreWorkspace'),
          accelerator: 'Escape',
          enabled:
            canRestoreCreationWorkspace() && (await focusedLabel()) === 'main',
          action: () => {
            const identity =
              useCreationStore.getState().workspace?.project.identity
            const revision = useCreationTestStore.getState().expansionRevision
            void focusedLabel().then(label => {
              if (
                label === 'main' &&
                useCreationStore.getState().workspace?.project.identity ===
                  identity &&
                useCreationTestStore.getState().expansionRevision ===
                  revision &&
                canRestoreCreationWorkspace()
              )
                useCreationTestStore.getState().setExpanded(false)
            })
          },
        }),
      ],
    })

    // v1.3.0 (#52): the permanent address segment. Each URL joins the
    // selected project's manifest port with the effective connection
    // address through the monitor URL constructor — the copied text is by
    // construction the same origin the monitor iframe navigates to.
    // v1.4.0 (#62): while the menu describes the RUNNING session's own
    // project, its snapshot `hostAddress` wins (a manifest-declared
    // performer address replaced the IP); a roaming selection keeps its
    // own derivation — the manifest's `performerAddress` declaration over
    // the settings-card LAN choice, mirroring what Rust injects as
    // `PNDS_HOST_IP`. No project or no address yet → the items fall back
    // to bare disabled labels, never a made-up address.
    const {
      lanIp,
      sessionHostAddress,
      sessionProjectPath,
      sessionStatus,
      projectionStarted,
      httpsEntry,
    } = useSessionStore.getState()
    // v1.5.0 (#130): the ⌘⏎ projection-gate entry's label and
    // enablement read the same mirrors the ▶ button renders from.
    const { windowExists: projectionWindowExists, venue } =
      useProjectionStore.getState()
    const clientRole = usePerformanceRoleStore.getState().role === 'client'
    const projectingClient = clientRole && !useCreationStore.getState().active
    const clientProjectionStarted = venue !== null
    const clientSelection = useClientParticipationStore.getState()
    const projectionEnabled = projectingClient
      ? (clientProjectionStarted && venue.phase !== 'failed') ||
        canStartClientProjection(clientSelection)
      : !useCreationStore.getState().active &&
        hostControls &&
        sessionStatus === 'ready'
    const currentProject = useProjectStore.getState().currentProject
    const manifest = currentProject?.manifest
    const scoreServer = manifest?.scoreServer
    const sessionOwnsSelection =
      sessionHostAddress !== null && sessionProjectPath === currentProject?.path
    const address =
      (sessionOwnsSelection ? sessionHostAddress : null) ??
      effectiveHostAddress(manifest?.performerAddress, lanIp)
    // #140: while the running session's own project is described AND
    // its trusted-HTTPS entry is active, the performer address IS the
    // fixed entry URL (what the QR encodes and PNDS_PERFORMER_URL
    // injected). The conductor item stays the internal HTTP monitor
    // origin — the monitor never rides the entry (§15).
    const entryUrl =
      sessionOwnsSelection &&
      httpsEntry.url !== null &&
      httpsEntry.status !== 'off'
        ? httpsEntry.url
        : null
    const addressUrls =
      address !== null && scoreServer
        ? {
            performer:
              entryUrl ?? buildMonitorUrl(address, scoreServer.performerPort),
            conductor: buildMonitorUrl(address, scoreServer.monitorPort),
          }
        : null

    const windowSubmenu = await Submenu.new({
      text: t('menu.window'),
      items: [
        await MenuItem.new({
          id: 'reload-monitor',
          enabled:
            hostControls ||
            (usePerformanceRoleStore.getState().role === 'client' &&
              canRefreshClientScore(
                useClientParticipationStore.getState().snapshot
              )),
          text: t('menu.reloadMonitor'),
          accelerator: 'Cmd+Shift+R',
          action: refreshScorePages,
        }),

        await MenuItem.new({
          id: 'performer-address',
          text: addressUrls
            ? t('menu.performerAddress', { url: addressUrls.performer })
            : t('menu.performer'),
          enabled: hostControls && addressUrls !== null,
          action: () => {
            if (hostControlsAllowed() && addressUrls)
              void copyAddress(addressUrls.performer)
          },
        }),
        await MenuItem.new({
          id: 'conductor-address',
          text: addressUrls
            ? t('menu.conductorAddress', { url: addressUrls.conductor })
            : t('menu.conductor'),
          enabled: hostControls && addressUrls !== null,
          action: () => {
            if (hostControlsAllowed() && addressUrls)
              void copyAddress(addressUrls.conductor)
          },
        }),
        await PredefinedMenuItem.new({ item: 'Separator' }),
        // v1.2.0 (issue #13): the predefined Maximize ("Zoom") item is
        // dropped — it does nothing on this undecorated window.
        // §7.4: the single fullscreen action — same handler as ⌃⌘F and
        // the sidebar button. v1.5.0 (#131): ⌃⌘F dispatches on the
        // FOCUSED window (the projection window toggles its own).
        await MenuItem.new({
          id: 'toggle-fullscreen',
          text: t('menu.enterFullScreen'),
          accelerator: 'Ctrl+Cmd+F',
          action: () => void dispatchFullscreenToggle(),
        }),
        // v1.5.0 (#130): ⌘⏎ — the projection start gate's menu
        // accelerator. The label follows the gate (开演 ⇄ 撤回) and the
        // item is enabled only while a venue screen exists AND a
        // session is ready (the Rust command's guard is the twin of
        // this enablement); the action goes straight to the Rust
        // authority, so the main window, the projection window and the
        // button all move on the snapshot it publishes.
        await MenuItem.new({
          id: 'projection-start',
          text: t(
            projectionActionLabel(
              projectingClient ? clientProjectionStarted : projectionStarted,
              venue?.phase
            )
          ),
          accelerator: 'Cmd+Return',
          enabled: projectionWindowExists && projectionEnabled,
          action: () => {
            const role = usePerformanceRoleStore.getState().role
            const { windowExists, venue } = useProjectionStore.getState()
            if (!windowExists || useCreationStore.getState().active) return
            if (role === 'client') {
              const selection = useClientParticipationStore.getState()
              if (
                (!venue || venue.phase === 'failed') &&
                !canStartClientProjection(selection)
              )
                return
            } else if (
              role !== 'host' ||
              useSessionStore.getState().sessionStatus !== 'ready'
            )
              return
            toggleProjectionGate()
          },
        }),
      ],
    })

    // v1.3.0 (#56): the Help menu — macOS's last submenu. ⌘? is the
    // physical chord ⇧⌘/ (one accelerator claims both spellings); the
    // three document entries open the help center on the matching corpus
    // page, the reference manual landing on its own README index. The
    // window is created hidden and reveals itself once themed (#51's
    // anti-flash pattern), so dark users never see a light first frame.
    const helpSubmenu = await Submenu.new({
      text: t('menu.help'),
      items: [
        await MenuItem.new({
          id: 'help-search',
          text: t('menu.helpSearch'),
          accelerator: 'Cmd+Shift+Slash',
          action: () => void openHelpWindow({ kind: 'search' }),
        }),
        await PredefinedMenuItem.new({ item: 'Separator' }),
        await MenuItem.new({
          id: 'help-tutorial',
          text: t('menu.helpTutorial'),
          action: () =>
            void openHelpWindow({ kind: 'doc', docId: 'app-tutorial' }),
        }),
        await MenuItem.new({
          id: 'help-creator-guide',
          text: t('menu.helpCreatorGuide'),
          action: () =>
            void openHelpWindow({ kind: 'doc', docId: 'template-guide' }),
        }),
        await MenuItem.new({
          id: 'help-reference',
          text: t('menu.helpReference'),
          action: () =>
            void openHelpWindow({ kind: 'doc', docId: 'reference-readme' }),
        }),
      ],
    })

    const menu = await Menu.new({
      items: [
        appSubmenu,
        fileSubmenu,
        editSubmenu,
        viewSubmenu,
        windowSubmenu,
        helpSubmenu,
      ],
    })

    // Superseded mid-build (a newer rebuild is in flight): install
    // nothing — the newer build owns the menu bar from here.
    if (seq !== menuBuildSeq) return menu
    await menu.setAsAppMenu()
    logger.info('Application menu built successfully')
    return menu
  } catch (error) {
    logger.error('Failed to build application menu', { error })
    throw error
  }
}

/**
 * Set up a listener to rebuild the menu when the language changes.
 * Returns an unsubscribe function for cleanup.
 */
export function setupMenuLanguageListener(): () => void {
  const handler = async () => {
    logger.info('Language changed, rebuilding menu')
    try {
      await buildAppMenu()
    } catch (error) {
      logger.error('Failed to rebuild menu on language change', { error })
    }
  }
  i18n.on('languageChanged', handler)
  return () => i18n.off('languageChanged', handler)
}

/**
 * v1.3.0 (#52): the Window menu's address segment mirrors two store
 * slices — the selected project (its manifest ports) and the settings-card
 * LAN choice — so both drive the same whole-menu rebuild as the language
 * listener. The stores are plain Zustand creates (no
 * subscribeWithSelector), so the slice filtering is done here: a rebuild
 * fires only when a watched value actually changed, never on the session
 * store's unrelated churn (volume drags, health snapshots).
 */
export function setupMenuStateListener(): () => void {
  const rebuild = async () => {
    try {
      await buildAppMenu()
    } catch (error) {
      logger.error('Failed to rebuild menu on state change', { error })
    }
  }
  const unsubRole = subscribeIfChanged(
    usePerformanceRoleStore,
    state => state.role,
    rebuild
  )
  const unsubClientRefresh = subscribeIfChanged(
    useClientParticipationStore,
    state => canRefreshClientScore(state.snapshot),
    rebuild
  )
  const unsubProject = subscribeIfChanged(
    useProjectStore,
    state => state.currentProject,
    rebuild
  )
  const unsubLoadGate = subscribeIfChanged(
    useProjectStore,
    state =>
      JSON.stringify([state.preflightStatus, state.pendingPreflightPath]),
    rebuild
  )
  const unsubLoadSession = subscribeIfChanged(
    useSessionStore,
    state =>
      JSON.stringify([
        state.sessionStatus,
        state.sessionProjectPath,
        state.pendingChanges,
        state.audioMode,
        state.oscTargetInput,
      ]),
    rebuild
  )
  const unsubLoadNode = subscribeIfChanged(
    useSettingsStore,
    state =>
      JSON.stringify([
        state.nodeNameSetting,
        state.hubUrlSetting,
        state.hubTokenSetting,
      ]),
    rebuild
  )
  const unsubCreation = subscribeIfChanged(
    useCreationStore,
    state => state.active,
    rebuild
  )
  const unsubModePhase = subscribeIfChanged(
    useCreationStore,
    state => state.modePhase,
    rebuild
  )
  const unsubOpening = subscribeIfChanged(
    useCreationStore,
    state => state.opening,
    rebuild
  )
  const unsubBusy = subscribeIfChanged(
    useSessionStore,
    state => isSessionBusy(state.sessionStatus),
    rebuild
  )
  const unsubExpanded = subscribeIfChanged(
    useCreationTestStore,
    state => state.expanded,
    rebuild
  )
  const unsubCommand = subscribeIfChanged(
    useSessionStore,
    state => state.commandPending,
    rebuild
  )
  const unsubWindowDialogs = subscribeIfChanged(
    useWindowStore,
    state => state.confirmCloseOpen || state.quitConfirmOpen,
    rebuild
  )
  const unsubSettings = subscribeIfChanged(
    useSettingsStore,
    state => state.settingsOpen,
    rebuild
  )
  let disposed = false
  let offFocus: (() => void) | undefined
  void getCurrentWindow()
    .onFocusChanged(() => {
      void rebuild()
    })
    .then(off => {
      if (disposed) off()
      else offFocus = off
    })
    .catch(error => logger.warn('Failed to watch menu focus', { error }))
  const unsubSession = subscribeIfChanged(
    useSessionStore,
    state => state.lanIp,
    rebuild
  )
  // v1.4.0 (#62): a session start can replace the address mid-menu-life
  // (manifest-declared performer address overrides the LAN choice).
  const unsubHostAddress = subscribeIfChanged(
    useSessionStore,
    state => state.sessionHostAddress,
    rebuild
  )
  // v1.5.0 (#130): the ⌘⏎ entry follows the projection gate (its label
  // flips on 开演/撤回) and the projection window's existence (its
  // enablement) — both plain-value slices of their stores.
  const unsubProjectionGate = subscribeIfChanged(
    useSessionStore,
    state => state.projectionStarted,
    rebuild
  )
  const unsubProjectionWindow = subscribeIfChanged(
    useProjectionStore,
    state => `${state.windowExists}:${state.venue?.phase ?? ''}`,
    rebuild
  )
  const unsubProjectionSource = subscribeIfChanged(
    useClientParticipationStore,
    canStartClientProjection,
    rebuild
  )
  return () => {
    disposed = true
    offFocus?.()
    unsubRole()
    unsubClientRefresh()
    unsubLoadGate()
    unsubLoadSession()
    unsubLoadNode()
    unsubCommand()
    unsubWindowDialogs()
    unsubCreation()
    unsubModePhase()
    unsubOpening()
    unsubBusy()
    unsubExpanded()
    unsubSettings()
    unsubProject()
    unsubSession()
    unsubHostAddress()
    unsubProjectionGate()
    unsubProjectionWindow()
    unsubProjectionSource()
  }
}

/** Plain-store subscription that fires only when `select`'s value changes
 * between sets (reference equality — both watched slices are references). */
function subscribeIfChanged<T, U>(
  store: { getState(): T; subscribe(listener: (state: T) => void): () => void },
  select: (state: T) => U,
  onChange: () => void
): () => void {
  let previous = select(store.getState())
  return store.subscribe(state => {
    const next = select(state)
    if (next === previous) return
    previous = next
    onChange()
  })
}
