/**
 * v1.5.0 (#129): the projection window's lifecycle — everything the
 * sidebar button and the ⌘W dispatch need, outside React. The venue
 * screen is a single-instance SECOND webview window of the same app
 * (ADR-0006: same engine as the main window, not a bare browser), built
 * on the help center's window pattern (#56): fixed label, HIDDEN create
 * (the #51 anti-flash pattern — the page reveals itself via fade-in
 * once its theme and first session snapshot have landed), reuse by
 * focus, and a re-reveal for a window stuck hidden.
 *
 * Unlike the help window it is created POSITIONED on the App's current
 * monitor (the operator plugs the venue screen and clicks — the window
 * must not land on an unexpected display), and it is deliberately NOT
 * tracked by the window-state plugin (Rust side denylist): cross-launch
 * position/fullscreen persistence is out of scope (spec #128), and a
 * restored stale geometry would fight the current-monitor placement.
 * Within a run the window is never recreated, so switching projects
 * keeps its position and fullscreen by construction.
 */

import {
  PROJECTION_WINDOW_LABEL,
  emitProjectionLocale,
  emitProjectionTheme,
  emitProjectionWindowExists,
} from '@/lib/events'

export { PROJECTION_WINDOW_LABEL } from '@/lib/events'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'
import { currentMonitor } from '@tauri-apps/api/window'
// The JS API ships this one as a TYPE-ONLY enum (`export type` in
// window.d.ts — no runtime export); the wire value is the plain
// string, so the option is written as a cast literal.
import type { BackgroundThrottlingPolicy } from '@tauri-apps/api/window'
import i18n, { currentResolvedLanguage } from '@/i18n/config'
import { logger } from '@/lib/logger'
import { notifications } from '@/lib/notifications'
import { isSessionRunning, useSessionStore } from '@/store/session-store'
import { useSettingsStore } from '@/store/settings-store'
import { useCreationStore } from '@/store/creation-store'
import { commands } from '@/lib/tauri-bindings'
import { usePerformanceRoleStore } from '@/store/performance-role-store'
import {
  restartHostProjectionVenue,
  toggleClientProjection,
} from '@/lib/projection-participation'
import { useProjectionStore } from '@/store/projection-store'

/** Create-time geometry: a venue-screen-shaped default. */
const PROJECTION_WIDTH = 1280
const PROJECTION_HEIGHT = 800
const PROJECTION_MIN_WIDTH = 960
const PROJECTION_MIN_HEIGHT = 600
// The constructor returns before native creation. Mode handoff must close
// after either native outcome, while ordinary cancellation leaves it alone.
let pendingProjectionCreation: Promise<void> | null = null

/**
 * Where the projection window should be created: centered on the
 * monitor the MAIN window (the caller) currently occupies — the venue
 * screen is where the operator is looking. Physical pixels both sides
 * (monitor geometry and window x/y options), so no DPI math. A failed
 * monitor query falls back to the system-centered create.
 */
async function centeredOnCurrentMonitor(): Promise<{
  x: number
  y: number
}> {
  const monitor = await currentMonitor()
  if (!monitor) throw new Error('no current monitor')
  return {
    x:
      monitor.position.x +
      Math.round((monitor.size.width - PROJECTION_WIDTH) / 2),
    y:
      monitor.position.y +
      Math.round((monitor.size.height - PROJECTION_HEIGHT) / 2),
  }
}

/**
 * The projection window's native title at create time — the running
 * session's project name while one runs, plain otherwise. The page
 * itself keeps the title current (snapshot + language) once booted;
 * this only pins the first frame (the window is hidden then anyway).
 */
function projectionWindowTitle(): string {
  const { sessionStatus, projectName } = useSessionStore.getState()
  return isSessionRunning(sessionStatus) && projectName
    ? i18n.t('projection.windowTitle', { name: projectName })
    : i18n.t('projection.windowTitleIdle')
}

/**
 * Opens (or reuses) the projection window — the sidebar button's
 * action. Already open → focus (single instance: the venue screen must
 * never hold two stacked windows); open but stuck hidden → re-run the
 * reveal (the #56 rule: never focus an invisible window); otherwise
 * create it hidden on the App's current monitor.
 */
export async function openProjectionWindow(): Promise<void> {
  const epoch = useCreationStore.getState().epoch
  const owns = () => {
    const mode = useCreationStore.getState()
    return !mode.active && mode.modePhase === 'idle' && mode.epoch === epoch
  }
  if (!owns() || pendingProjectionCreation) return
  const existing = await WebviewWindow.getByLabel(PROJECTION_WINDOW_LABEL)
  if (!owns()) return
  if (existing) {
    try {
      const visible = await existing.isVisible()
      if (!owns()) return
      if (!visible) {
        await commands.fadeInWindow(PROJECTION_WINDOW_LABEL)
      } else {
        await existing.setFocus()
      }
    } catch (error) {
      logger.warn('Failed to focus the projection window', { error })
    }
    return
  }

  // The current-monitor placement is best-effort: a failed query must
  // not eat the open — fall back to the system-centered create.
  let position: { x: number; y: number } | null = null
  try {
    position = await centeredOnCurrentMonitor()
  } catch (error) {
    logger.warn('Failed to place the projection window; centering instead', {
      error,
    })
  }

  if (!owns() || pendingProjectionCreation) return
  const projectionWindow = new WebviewWindow(PROJECTION_WINDOW_LABEL, {
    url: 'projection.html',
    title: projectionWindowTitle(),
    width: PROJECTION_WIDTH,
    height: PROJECTION_HEIGHT,
    minWidth: PROJECTION_MIN_WIDTH,
    minHeight: PROJECTION_MIN_HEIGHT,
    ...(position ?? { center: true }),
    resizable: true,
    // #51 hidden-create: the page calls the reveal itself once ready.
    visible: false,
    // #135 follow-up (venue lag report): WebKit throttles a webview in
    // an INACTIVE window (macOS 14+ WKPreferences.inactiveSchedulingPolicy
    // — rAF withheld), so the venue copy — a rAF-driven renderer —
    // crawled whenever the conductor held the MAIN window's focus,
    // which is the normal performance posture. wry maps Disabled to
    // inactiveSchedulingPolicy=None: the venue screen renders full-rate
    // unfocused. macOS 14+ only — older systems keep the system default
    // (the option is silently dropped there, no regression). Scoped to
    // the projection window; main has the same policy in tauri.conf.json
    // (#34), while the help window keeps the default.
    backgroundThrottling: 'disabled' as BackgroundThrottlingPolicy,
  })
  let resolveCreation!: () => void
  const pending = new Promise<void>(resolve => {
    resolveCreation = resolve
  })
  pendingProjectionCreation = pending
  const finishCreation = () => {
    if (pendingProjectionCreation === pending) pendingProjectionCreation = null
    resolveCreation()
  }
  projectionWindow.once('tauri://error', error => {
    finishCreation()
    logger.error('Failed to create the projection window', { error })
    notifications.error(i18n.t('toast.error.generic'))
  })
  // #130: announce the window's EXISTENCE — the main window's projection
  // control switches to gate mode while a venue screen is alive. Creation is
  // announced here (Tauri 2 has no run-level window-created event);
  // destruction is Rust-observed (lib.rs Destroyed), so every close
  // path is covered. A failed create never announces — no ghost button.
  projectionWindow.once('tauri://created', () => {
    finishCreation()
    const mode = useCreationStore.getState()
    if (mode.active || mode.modePhase === 'settling') return
    void emitProjectionWindowExists(true).catch(() => {
      // Broadcast failed — the Destroyed twin still retires a stale
      // button if the window dies right away.
    })
  })
}

/**
 * Closes the projection window (the ⌘W dispatch when it is the focused
 * window — the running session and the main window are untouched). No-op
 * when none exists.
 */
export async function closeProjectionWindow(options?: {
  requireCompletion: boolean
}): Promise<void> {
  if (options?.requireCompletion) {
    await pendingProjectionCreation
    const result = await commands.closeCreationProjection()
    if (result.status === 'error') throw new Error(result.error.detail)
    return
  }
  const existing = await WebviewWindow.getByLabel(PROJECTION_WINDOW_LABEL)
  if (!existing) return
  try {
    await existing.close()
  } catch (error) {
    logger.warn('Failed to close the projection window', { error })
  }
}

/**
 * v1.5.0 (#131): ⌃⌘F for the projection window — the focused-window
 * fullscreen dispatch. The projection window keeps its native titlebar,
 * so its fullscreen is plain window state (no traffic-light sync, no
 * WindowStateEvent bookkeeping — the main window's chrome machinery
 * stays main-only). No-op when no window exists.
 */
export async function toggleProjectionFullscreen(): Promise<void> {
  const existing = await WebviewWindow.getByLabel(PROJECTION_WINDOW_LABEL)
  if (!existing) return
  try {
    const fullscreen = await existing.isFullscreen()
    await existing.setFullscreen(!fullscreen)
  } catch (error) {
    logger.warn('Failed to toggle the projection fullscreen', { error })
  }
}

/**
 * v1.5.0 (#130): 投影开演 ⇄ 撤回 — THE gate action. Every entry (the ▶
 * button in the performance sidebar, the ⌘⏎ menu accelerator) calls this
 * one helper, which calls the Rust authority; the new state arrives for
 * every window with the next session snapshot. A failed toggle (e.g. a
 * session stopping mid-click) logs — the UI entries are already gated on
 * a ready session, so an error here is a race, never a user path.
 */
export function toggleProjectionGate(): void {
  if (useCreationStore.getState().active) return
  if (usePerformanceRoleStore.getState().role === 'client') {
    toggleClientProjection()
    return
  }
  if (useProjectionStore.getState().venue?.phase === 'failed') {
    restartHostProjectionVenue()
    return
  }
  void commands.toggleProjectionStart().then(result => {
    if (result.status === 'error') {
      logger.warn('Failed to toggle the projection gate', {
        error: result.error,
      })
    }
  })
}

/**
 * v1.5.0 (#129): the main-window side of the projection bridge — an
 * OPEN projection window live-follows the app's language and Appearance
 * theme (same best-effort pushes as the help center; no window, no
 * delivery, never a throw).
 *
 * Returns an unsubscribe for the caller's cleanup.
 */
export function setupProjectionWindowBridge(): () => void {
  const onLanguage = () => {
    void emitProjectionLocale(currentResolvedLanguage()).catch(() => {
      // No live window to receive it — nothing to do.
    })
  }
  i18n.on('languageChanged', onLanguage)

  let previousTheme = useSettingsStore.getState().colorThemeSetting
  const unsubTheme = useSettingsStore.subscribe(state => {
    if (state.colorThemeSetting === previousTheme) return
    previousTheme = state.colorThemeSetting
    void emitProjectionTheme(previousTheme).catch(() => {
      // No live window to receive it — nothing to do.
    })
  })

  return () => {
    i18n.off('languageChanged', onLanguage)
    unsubTheme()
  }
}
