import { setupCreationConsoleWindowBridge } from '@/lib/creation-console-window'
import { useHostEntry } from '@/hooks/use-host-entry'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useEffect, useState } from 'react'
import { onProjectionZoom } from '@/lib/events'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { attachProjectionPresence } from '@/lib/projection-presence'
import { attachProjectionParticipation } from '@/lib/projection-participation'
import {
  buildAppMenu,
  setupMenuLanguageListener,
  setupMenuStateListener,
} from './lib/menu'
import { setupHelpWindowBridge } from './lib/help-window'
import { setupProjectionWindowBridge } from './lib/projection-window'
import { setupPerformerWindowBridge } from './lib/performer-window'
import { startBootUpdateCheck } from './lib/updater'
import { runWebKitBaselineCheck } from './lib/webkit-baseline'
import { bootCheckRenderer } from './store/updater-store'
import {
  initializeLanguage,
  languageSettingFromPrefs,
} from './i18n/language-init'
import { hostname } from '@tauri-apps/plugin-os'
import { logger } from './lib/logger'
import { commands } from './lib/tauri-bindings'
import {
  DEFAULT_SAMPLE_RATE,
  normalizeNodeName,
  updatePreferences,
} from './lib/preferences'
import {
  colorThemeFromPrefs,
  setColorThemeAttribute,
  syncWindowCorners,
} from './lib/color-theme'
import { handleFileDrag } from './lib/drag-drop'
import {
  initWindowState,
  markQuitting,
  fadeInWindow,
} from './store/window-store'
import { useSettingsStore } from './store/settings-store'
import { useWebKitBaselineStore } from './store/webkit-baseline-store'
import './App.css'
import {
  AppShell,
  CloseConfirmDialog,
  QuitConfirmDialog,
  UpdaterFailureDialog,
  HttpsCompatDialog,
  WebKitBaselineDialog,
} from './components/shell'
import { SettingsPanel } from './components/settings'
import { NodeNameSetupDialog } from './components/shell/HostNodeSetup'
import { ThemeProvider } from './components/ThemeProvider'
import { ErrorBoundary } from './components/ErrorBoundary'

function App() {
  const [nodeNameRestored, setNodeNameRestored] = useState(false)
  const nodeNamed = useSettingsStore(state => Boolean(state.nodeNameSetting))
  const belowWebKitBaseline = useWebKitBaselineStore(
    state => state.belowBaselineVersion !== null
  )
  useHostEntry()
  // Initialize menu, language, updater, and window state on startup
  useEffect(() => {
    let disposed = false
    logger.info('🚀 PNDS starting up')

    initWindowState()
    const disposePerformers = setupPerformerWindowBridge()
    const disposeConsole = setupCreationConsoleWindowBridge()

    // v1.4.2 (#110): the WebKit baseline gate — the system Safari (and
    // with it the WebKit this UI renders on) must reach the 16.4
    // baseline; below it, the App-styled dialog states the problem and
    // the update path. Met or unknown both stay silent.
    void runWebKitBaselineCheck()

    // §7.4: ⌘Q must not wait for the fade animation — mark the manager
    // as quitting so in-flight ramps cancel and close hides immediately.
    const onBeforeUnload = () => {
      void markQuitting()
    }
    window.addEventListener('beforeunload', onBeforeUnload)

    // v1.5.0 (#130): the projection window's existence (opener-announced
    // creation, Rust-observed destruction) feeds the ▶ gate button's
    // visibility and the ⌘⏎ menu entry — one listener, one store. The
    // App never unmounts, so the subscription stays for the run (same
    // posture as the menu listeners above). The boot probe heals the one
    // gap in the announcement scheme: a main-window reload (dev or
    // crash) would otherwise leave a LIVE venue screen unaccounted for.
    const disposeProjectionPresence = attachProjectionPresence()
    const disposeProjectionParticipation = attachProjectionParticipation()

    // v1.5.0 (zoom memory): the projection window reports its live zoom;
    // THIS window is the sole preferences writer, so the value persists
    // through the serialized queue — a second webview whole-file-writing
    // preferences would race the queue and clobber fields.
    onProjectionZoom(zoom => {
      void updatePreferences({ projectionZoom: zoom })
    })

    const initLanguageAndMenu = async () => {
      try {
        const result = await commands.loadPreferences()
        const savedLanguage =
          result.status === 'ok' ? result.data.language : null

        await initializeLanguage(savedLanguage)
        // Seed the settings panel's General-section selection from the same
        // preferences read (v1.2.0 issue #13); afterwards the store is the
        // single source for that control.
        useSettingsStore
          .getState()
          .setLanguageSetting(languageSettingFromPrefs(savedLanguage))
        // v1.2.3 (issue #38): apply the saved color theme to the root node
        // and seed the Appearance-section selection from the same read.
        // Unknown or not-yet-shipped values fall back to Pond, so an
        // error read also lands on the default rather than no attribute.
        const colorTheme = colorThemeFromPrefs(
          result.status === 'ok' ? result.data.colorTheme : null
        )
        // #41: Brutal squares the native window corners — set the mask
        // before the attribute so the native edge never lags the CSS.
        await syncWindowCorners(colorTheme)
        if (disposed) return
        setColorThemeAttribute(colorTheme)
        useSettingsStore.getState().setColorThemeSetting(colorTheme)
        useSettingsStore
          .getState()
          .setHideBottomBarText(
            result.status === 'ok' && result.data.hideBottomBarText === true
          )
        useSettingsStore
          .getState()
          .setHiddenBottomBarItems(
            result.status === 'ok'
              ? (result.data.hiddenBottomBarItems ?? [])
              : []
          )
        // Issue #21: seed the Audio-section rate from the same read — the
        // effective rate (preference ?? 48000) the select shows on open.
        if (result.status === 'ok') {
          useSettingsStore
            .getState()
            .setSampleRateSetting(result.data.sampleRate ?? DEFAULT_SAMPLE_RATE)
          useSettingsStore
            .getState()
            .setInputDeviceUid(result.data.inputDeviceUid ?? null)
          useSettingsStore
            .getState()
            .setOutputDeviceUid(result.data.outputDeviceUid ?? null)
          // #58: seed the Node section's config from the same read — the
          // 「设置节点」gate reads completeness from these, so the gate is
          // armed as soon as the app comes up. The generated binding type
          // is Partial, so drop undefined room entries on the way in.
          useSettingsStore
            .getState()
            .setNodeNameSetting(normalizeNodeName(result.data.nodeName) ?? '')
          useSettingsStore.getState().setHubUrlSetting(result.data.hubUrl ?? '')
          useSettingsStore
            .getState()
            .setHubTokenSetting(result.data.hubToken ?? '')
          const hubRooms: Record<string, number> = {}
          for (const [projectId, group] of Object.entries(
            result.data.hubRooms ?? {}
          )) {
            if (group) hubRooms[projectId] = group
          }
          useSettingsStore.getState().setHubRooms(hubRooms)
          // #139: seed the trusted-HTTPS section's plain config from the
          // same read — the certificate material is backend-held and is
          // fetched by the section itself on open.
          useSettingsStore
            .getState()
            .setHttpsDomainSetting(result.data.httpsDomain ?? '')
          useSettingsStore
            .getState()
            .setHttpsPortSetting(
              result.data.httpsPort != null ? String(result.data.httpsPort) : ''
            )
          // #140: the entry switch seeds with the same read — starts of
          // declared projects open the gateway only when this is on.
          useSettingsStore
            .getState()
            .setHttpsEnabledSetting(result.data.httpsEnabled === true)
          // #174: the DNS-service switch seeds with the same read; the
          // section itself drives the real service calls and reports
          // the daemon's authoritative state.
          useSettingsStore
            .getState()
            .setDnsEnabledSetting(result.data.dnsEnabled === true)
          // #174: a daemon kept alive from a previous run must not keep
          // a stale upstream list — re-push the App's defaults (null)
          // once at launch. A down daemon answers with an error, which
          // is fine here: the next enable applies the same config
          // anyway. The listen address is not pushed (the session LAN
          // choice may still be unresolved this early); the daemon
          // keeps its persisted one.
          void commands.dnsServiceApplyConfig(null, null).catch(() => undefined)
        }
        // #58: the node-name input's placeholder hints this machine's
        // hostname — operators name nodes after machines. Best-effort.
        try {
          useSettingsStore.getState().setHostnameHint((await hostname()) ?? '')
        } catch (error) {
          logger.warn('Failed to read hostname for the node hint', { error })
        }
        await buildAppMenu()
        logger.debug('Application menu built')
        setupMenuLanguageListener()
        // v1.3.0 (#52): the Window menu's address segment follows the
        // selected project and the LAN choice — same whole-menu rebuild.
        setupMenuStateListener()
        // v1.3.0 (#56): an open help center live-follows the app —
        // language switches and Appearance theme changes are pushed to
        // it, and its boot handshake replays the last navigate target.
        setupHelpWindowBridge()
        // v1.5.0 (#129): an open projection window live-follows the
        // app's language and theme the same way.
        setupProjectionWindowBridge()
      } catch (error) {
        logger.warn('Failed to initialize language or menu', { error })
      } finally {
        // v1.3.0 (#51): cold-start reveal. The window is created hidden
        // (tauri.conf.json visible:false) so its first visible frame is
        // already themed — dark users never see the Pond default
        // first. The reveal is gated on the theme having landed above;
        // it runs even when initialization failed (the DOM then keeps
        // its Pond default, still a themed paint, and the Rust-side
        // backstop would force-show anyway — just far later).
        if (!disposed) {
          setNodeNameRestored(true)
          await fadeInWindow()
        }
      }
    }

    void initLanguageAndMenu()

    logger.info('App environment', {
      isDev: import.meta.env.DEV,
      mode: import.meta.env.MODE,
    })

    // v1.3.2 (#74): the boot auto-check lives in the updater module — App
    // only schedules it and cancels on unmount. v1.4.3 (#121): check-only
    // and completely silent — a found update persists into the updater
    // store for the starting page's notice; failures and offline render
    // nothing (a venue that cannot reach GitHub is the norm).
    const cancelBootUpdateCheck = startBootUpdateCheck(bootCheckRenderer)
    return () => {
      disposed = true
      disposeProjectionPresence()
      disposeProjectionParticipation()
      cancelBootUpdateCheck()
      disposePerformers()
      disposeConsole()
      window.removeEventListener('beforeunload', onBeforeUnload)
    }
  }, [])

  // Route Finder drops to the creation inbox or the normal project picker flow.
  useEffect(() => {
    const unlisten = getCurrentWebviewWindow().onDragDropEvent(event => {
      void handleFileDrag(event.payload)
    })
    return () => {
      void unlisten.then(unlistenFn => unlistenFn())
    }
  }, [])

  return (
    <ErrorBoundary>
      <ThemeProvider>
        <TooltipProvider>
          <AppShell />
          {nodeNameRestored && !nodeNamed && !belowWebKitBaseline && (
            <NodeNameSetupDialog />
          )}
          {/* §v1.1.1: close-confirm is app-styled, mounted outside AppShell
            so it's reachable in every window state (welcome/loading/monitor). */}
          <CloseConfirmDialog />
          {/* v1.1.2 T7: quit-confirm (⌘Q with a live session) — same rule. */}
          <QuitConfirmDialog />
          {/* v1.4.0 (#60): manual update-check failures land on the
            App-styled dialog — same rule (boot failures are silent,
            #121). */}
          <UpdaterFailureDialog />
          {/* v1.4.2 (#110): system WebKit below the Safari 16.4 baseline —
            same rule, mounted outside AppShell. */}
          <WebKitBaselineDialog />
          {/* #140: the explicit legacy-HTTP choice (entry switch on ×
            undeclared project) — same rule, reachable in every state. */}
          <HttpsCompatDialog />
          {/* v1.2.0 (issue #13): the settings panel — reachable in every
            window state, like the confirm dialogs above. */}
          <SettingsPanel />
        </TooltipProvider>
      </ThemeProvider>
    </ErrorBoundary>
  )
}

export default App
