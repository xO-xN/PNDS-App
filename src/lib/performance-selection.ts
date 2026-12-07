import { isTauri } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { usePerformanceRoleStore } from '@/store/performance-role-store'
import { hasOpenOverlay, isEditableTarget } from '@/hooks/use-command-keyboard'
import { useCreationStore } from '@/store/creation-store'
import {
  getCommandReleaseRevision,
  useKeyboardStore,
} from '@/store/keyboard-store'
import { useProjectStore } from '@/store/project-store'
import { useSettingsStore } from '@/store/settings-store'
import { isSessionBusy, useSessionStore } from '@/store/session-store'
import { useWindowStore } from '@/store/window-store'
import { commands } from '@/lib/tauri-bindings'
import { logger } from '@/lib/logger'
import { moveProjectSelection } from '@/lib/project-select'
import { canLoadSelectedProject } from '@/lib/session-flow'

const LOAD_SELECTED_PROJECT = 'pnds:load-selected-project'
const CLOSE_RUNNING_PROJECT = 'pnds:close-running-project'
let selectionRequests = 0

/** The main shell's mounted session button owns its replacement confirmation. */
export function onPerformanceLoadRequest(submit: () => void): () => void {
  window.addEventListener(LOAD_SELECTED_PROJECT, submit)
  return () => window.removeEventListener(LOAD_SELECTED_PROJECT, submit)
}

export function requestPerformanceClose(): void {
  window.dispatchEvent(new Event(CLOSE_RUNNING_PROJECT))
}

export function onPerformanceCloseRequest({
  request,
  isArmed,
  confirm,
}: {
  request: () => void
  isArmed: () => boolean
  confirm: () => void
}): () => void {
  const close = () => {
    request()
    // The native score is a sibling WebView. Return reaches the App only
    // after the shell takes keyboard focus from it.
    if (isArmed() && isTauri() && !document.hasFocus()) {
      void getCurrentWebview()
        .setFocus()
        .catch(error =>
          logger.warn('Failed to focus close confirmation', { error })
        )
    }
  }
  const enter = (event: KeyboardEvent) => {
    if (
      event.key !== 'Enter' ||
      event.defaultPrevented ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      event.isComposing ||
      event.keyCode === 229 ||
      !isArmed() ||
      isEditableTarget(event.target) ||
      hasOpenOverlay()
    )
      return
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) confirm()
  }
  window.addEventListener(CLOSE_RUNNING_PROJECT, close)
  window.addEventListener('keydown', enter, true)
  return () => {
    window.removeEventListener(CLOSE_RUNNING_PROJECT, close)
    window.removeEventListener('keydown', enter, true)
  }
}

export function onPerformanceConfirmationCancel(
  root: { readonly current: HTMLElement | null },
  cancel: () => void
): () => void {
  const escape = (event: KeyboardEvent) => {
    if (event.key === 'Escape') cancel()
  }
  const outside = (event: PointerEvent) => {
    if (
      !(event.target instanceof Node) ||
      !root.current?.contains(event.target)
    )
      cancel()
  }
  window.addEventListener('keydown', escape)
  window.addEventListener('pointerdown', outside)
  window.addEventListener('blur', cancel)
  return () => {
    window.removeEventListener('keydown', escape)
    window.removeEventListener('pointerdown', outside)
    window.removeEventListener('blur', cancel)
  }
}

function canLoadPerformanceProject(): boolean {
  return canSelectPerformanceProject() && canLoadSelectedProject()
}

export async function canLoadFocusedPerformanceProject(): Promise<boolean> {
  return (
    canLoadPerformanceProject() &&
    (await canSelectFocusedPerformanceProject()) &&
    canLoadPerformanceProject()
  )
}

/** Native delivery requests the existing UI flow, including its confirmation. */
export async function loadPerformanceProject(
  expectedPath?: string
): Promise<void> {
  // Pending native focus replies block this submission only. Menu availability
  // follows subscribed store gates: boundary moves can settle without publishing
  // a store change, so an unnotified counter must not leave an installed item off.
  if (selectionRequests !== 0 || !canLoadPerformanceProject()) return
  const epoch = useCreationStore.getState().epoch
  const selected = useProjectStore.getState().currentProject
  if (expectedPath !== undefined && selected?.path !== expectedPath) return
  if (
    !(await canLoadFocusedPerformanceProject()) ||
    selectionRequests !== 0 ||
    useCreationStore.getState().epoch !== epoch ||
    useProjectStore.getState().currentProject !== selected
  )
    return
  window.dispatchEvent(new Event(LOAD_SELECTED_PROJECT))
}

/** Native menu selection is allowed only in the available performance shell. */
function canSelectPerformanceProject(): boolean {
  const creation = useCreationStore.getState()
  const session = useSessionStore.getState()
  const windowState = useWindowStore.getState()
  return (
    usePerformanceRoleStore.getState().role === 'host' &&
    !creation.active &&
    !creation.opening &&
    creation.modePhase === 'idle' &&
    !session.commandPending &&
    !isSessionBusy(session.sessionStatus) &&
    !windowState.confirmCloseOpen &&
    !windowState.quitConfirmOpen &&
    !useSettingsStore.getState().settingsOpen &&
    !hasOpenOverlay()
  )
}

/** Menu availability fails closed if the focused App window cannot be resolved. */
export async function canSelectFocusedPerformanceProject(): Promise<boolean> {
  if (!canSelectPerformanceProject()) return false
  try {
    const focused = await commands.focusedWindowLabel()
    return (
      focused.status === 'ok' &&
      focused.data === 'main' &&
      canSelectPerformanceProject()
    )
  } catch (error) {
    logger.warn('Failed to query window focus for performance selection', {
      error,
    })
    return false
  }
}

/** The app menu owns these accelerators even when the monitor has focus. */
export async function selectPerformanceProject(
  direction: 1 | -1
): Promise<void> {
  if (!canSelectPerformanceProject()) return
  const epoch = useCreationStore.getState().epoch
  const releaseRevision = getCommandReleaseRevision()
  selectionRequests++
  try {
    if (
      !(await canSelectFocusedPerformanceProject()) ||
      useCreationStore.getState().epoch !== epoch
    )
      return
    if (releaseRevision === getCommandReleaseRevision())
      useKeyboardStore.getState().setProjectSelectionRevealed(true)
    moveProjectSelection(direction)
  } finally {
    selectionRequests--
  }
}
