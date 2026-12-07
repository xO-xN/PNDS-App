import { create } from 'zustand'
import i18n from '@/i18n/config'
import {
  commands,
  expectOk,
  type TerminalQuitOwner,
} from '@/lib/tauri-bindings'
import { useCreationStore } from '@/store/creation-store'
import { useCreationMergeStore } from '@/store/creation-merge-store'
import { useCreationReadingStore } from '@/store/creation-reading-store'
import { projectTerminalPaths } from '@/lib/project-terminal-paths'
import { projectTerminalFileLinks } from '@/lib/project-terminal-links'
import { openCreationFileAtLine } from '@/lib/creation-editor-navigation'
import type { TerminalActivity } from '@/lib/project-terminal-activity'
import type { TerminalSearchResult } from '@/lib/project-terminal-search'
import type * as TerminalSurfaceModule from '@/lib/project-terminal-surface'

type Phase =
  | 'idle'
  | 'opening'
  | 'running'
  | 'eof'
  | 'exited'
  | 'error'
  | 'closing'
  | 'ended'
interface CreationTerminalState {
  generation: number
  identity: string | null
  sessionId: string | null
  phase: Phase
  error: string | null
  exitCode: number | null
  /** Includes an unconfirmed startup/cleanup owner, not just a live shell. */
  hasSession: boolean
  activity: TerminalActivity
  leavePending: boolean
}
export const useCreationTerminalStore = create<CreationTerminalState>()(() => ({
  generation: 0,
  identity: null,
  sessionId: null,
  phase: 'idle',
  error: null,
  exitCode: null,
  hasSession: false,
  activity: 'unknown',
  leavePending: false,
}))

export function reportedCreationTerminalActivity(
  state: CreationTerminalState,
  identity: string
) {
  return state.identity === identity &&
    state.hasSession &&
    state.phase === 'running' &&
    (state.activity === 'working' || state.activity === 'blocked')
    ? state.activity
    : null
}
let surface: TerminalSurfaceModule.ProjectTerminalSurface | null = null
let parent: HTMLElement | null = null
let viewVisible = false
let opening: Promise<void> | null = null
let closing: Promise<boolean> | null = null
let failedEnd = false
let openIntent: { identity: string; revision: number } | null = null
const leaveRequests = new Set<object>()

export function pendingCreationTerminalOpen(): Promise<void> | null {
  return opening
}

/** The main document can reload while Rust still owns a terminal session. */
export function adoptRetainedCreationTerminal(
  owner: TerminalQuitOwner
): boolean {
  const terminal = useCreationTerminalStore.getState()
  if (terminal.hasSession)
    return (
      terminal.identity === owner.identity &&
      (terminal.sessionId === null || terminal.sessionId === owner.sessionId)
    )
  useCreationTerminalStore.setState({
    generation: terminal.generation + 1,
    identity: owner.identity,
    sessionId: owner.sessionId,
    hasSession: true,
    phase: 'error',
    error: i18n.t('creation.terminal.retainedOwner'),
    exitCode: null,
    activity: 'unknown',
  })
  return true
}

/** A delayed lookup must not restore a session that was already ended. */
export async function syncRetainedCreationTerminal(
  isCurrent: () => boolean
): Promise<boolean> {
  const before = useCreationTerminalStore.getState()
  if (before.hasSession) return isCurrent()
  const owner = expectOk(await commands.getProjectTerminalQuitOwner())
  if (!isCurrent()) return false
  const current = useCreationTerminalStore.getState()
  if (before.generation !== current.generation)
    return (
      !!owner &&
      current.hasSession &&
      current.identity === owner.identity &&
      current.sessionId === owner.sessionId
    )
  return !owner || adoptRetainedCreationTerminal(owner)
}

/** Hold admission through the whole context change, including later I/O. */
export function blockCreationTerminalOpen(): () => void {
  const owner = {}
  leaveRequests.add(owner)
  useCreationTerminalStore.setState({ leavePending: true })
  return () => {
    leaveRequests.delete(owner)
    useCreationTerminalStore.setState({ leavePending: leaveRequests.size > 0 })
  }
}

export function canUseCreationTerminal(identity: string): boolean {
  const creation = useCreationStore.getState()
  const merge = useCreationMergeStore.getState()
  return (
    !useCreationTerminalStore.getState().leavePending &&
    creation.active &&
    !creation.opening &&
    creation.modePhase === 'idle' &&
    creation.workspace?.project.identity === identity &&
    creation.workspace.project.source === 'folder' &&
    !(
      merge.identity === identity &&
      (merge.candidate || merge.loading || merge.busy)
    ) &&
    !(
      creation.workspace.mergePending &&
      (merge.identity !== identity || merge.error)
    )
  )
}

/** Navigate/focus the existing terminal; creation remains lazy until its view mounts. */
export function showCreationTerminal(identity: string): boolean {
  if (!canUseCreationTerminal(identity)) return false
  useCreationReadingStore.getState().showTerminal()
  if (useCreationTerminalStore.getState().identity === identity)
    surface?.focus()
  return true
}

export function canPasteCreationTerminalFiles(
  identity: string,
  host: HTMLElement
): boolean {
  const owned = useCreationTerminalStore.getState()
  return (
    canUseCreationTerminal(identity) &&
    viewVisible &&
    parent === host &&
    host.isConnected &&
    owned.identity === identity &&
    owned.phase === 'running' &&
    !!surface &&
    owned.sessionId === surface.sessionId
  )
}

/** Native file drops use the same bounded, bracketed paste as text input. */
export function pasteCreationTerminalFiles(
  identity: string,
  host: HTMLElement,
  paths: readonly string[]
): boolean {
  if (!canPasteCreationTerminalFiles(identity, host) || !surface) return false
  const text = projectTerminalPaths(paths)
  if (!text) return false
  surface.paste(text)
  surface.focus()
  return true
}

export function watchCreationTerminalSearch(
  identity: string,
  host: HTMLElement,
  query: string,
  onResult: (result: TerminalSearchResult) => void
): (() => void) | undefined {
  if (
    parent !== host ||
    !viewVisible ||
    !host.isConnected ||
    useCreationTerminalStore.getState().identity !== identity ||
    useCreationStore.getState().workspace?.project.identity !== identity
  )
    return
  return surface?.search?.watch(query, onResult)
}

export function moveCreationTerminalSearch(
  identity: string,
  direction: 1 | -1
): void {
  if (viewVisible && useCreationTerminalStore.getState().identity === identity)
    surface?.search?.move(direction)
}

export function focusCreationTerminal(identity: string): void {
  if (viewVisible && useCreationTerminalStore.getState().identity === identity)
    surface?.focus()
}

export async function openCreationTerminal(
  identity: string,
  host: HTMLElement
): Promise<void> {
  if (!canUseCreationTerminal(identity)) return
  const previous = useCreationTerminalStore.getState()
  if (previous.hasSession && previous.identity !== identity) return
  parent = host
  if (opening) return opening
  if (surface || previous.hasSession || closing) return
  failedEnd = false
  const generation = previous.generation + 1
  useCreationTerminalStore.setState({
    generation,
    identity,
    sessionId: null,
    phase: 'opening',
    error: null,
    exitCode: null,
    hasSession: true,
    activity: 'unknown',
  })
  const sameRequest = () =>
    useCreationTerminalStore.getState().generation === generation
  const current = () =>
    sameRequest() &&
    parent === host &&
    host.isConnected &&
    useCreationStore.getState().active &&
    useCreationStore.getState().workspace?.project.identity === identity
  const state = (value: TerminalSurfaceModule.TerminalSurfaceState) => {
    if (
      !sameRequest() ||
      useCreationTerminalStore.getState().identity !== identity
    )
      return
    if (useCreationTerminalStore.getState().phase === 'closing' || failedEnd) {
      if ('exitCode' in value)
        useCreationTerminalStore.setState({ exitCode: value.exitCode })
      return
    }
    useCreationTerminalStore.setState({
      phase: value.status === 'ending' ? 'closing' : value.status,
      sessionId: value.sessionId,
      exitCode: 'exitCode' in value ? value.exitCode : null,
      error: value.status === 'error' ? value.error : null,
      activity: 'unknown',
    })
  }
  opening = (async () => {
    let surfaceModule: typeof TerminalSurfaceModule | undefined
    try {
      surfaceModule = await import('@/lib/project-terminal-surface')
      if (!current()) return
      const created = await surfaceModule.createProjectTerminalSurface(
        host,
        identity,
        undefined,
        state,
        (sessionId, activity) => {
          const owned = useCreationTerminalStore.getState()
          if (
            current() &&
            owned.identity === identity &&
            owned.sessionId === sessionId &&
            owned.phase === 'running'
          )
            useCreationTerminalStore.setState({ activity })
        }
      )
      if (!current()) {
        created.dispose()
        expectOk(
          await commands.closeProjectTerminal(identity, created.sessionId)
        )
        if (sameRequest())
          useCreationTerminalStore.setState({
            phase: 'ended',
            sessionId: null,
            hasSession: false,
          })
        return
      }
      surface = created
      let catalog: { root: string; paths: string[] } | null = null
      let inventory: unknown
      created.terminal.registerLinkProvider(
        projectTerminalFileLinks(
          created.terminal,
          () => {
            const workspace = useCreationStore.getState().workspace
            if (workspace?.project.identity !== identity || !sameRequest())
              return null
            if (
              inventory !== workspace.files ||
              catalog?.root !== workspace.project.root
            ) {
              inventory = workspace.files
              catalog = {
                root: workspace.project.root,
                paths: workspace.files
                  .filter(file => file.kind === 'text')
                  .map(file => file.path),
              }
            }
            return catalog
          },
          (path, line, column) => {
            if (
              sameRequest() &&
              surface === created &&
              viewVisible &&
              canUseCreationTerminal(identity) &&
              useCreationReadingStore.getState().view === 'terminal'
            )
              openCreationFileAtLine(identity, path, line, column)
          }
        )
      )
      created.setVisible(viewVisible)
      if (viewVisible) created.focus()
    } catch (error) {
      if (!sameRequest()) return
      if (
        surfaceModule &&
        error instanceof surfaceModule.ProjectTerminalOpenError &&
        error.reason.code === 'conflict'
      ) {
        // A frontend reload can leave the native PTY under its previous issued
        // identity. Keep the authoritative conflict target for explicit End;
        // querying it with the current project's identity loses that target.
        const owner = error.reason
        useCreationTerminalStore.setState({
          identity: owner.identity,
          sessionId: owner.id,
          phase: 'error',
          error: owner.detail,
          exitCode: owner.exitCode,
          hasSession: true,
        })
        return
      }
      let sessionId = useCreationTerminalStore.getState().sessionId
      let hasSession = true
      try {
        const owned = expectOk(await commands.getProjectTerminal(identity))
        sessionId = owned?.id ?? null
        hasSession = !!owned
      } catch {
        // An unavailable query is not evidence that native ownership ended.
      }
      if (!sameRequest()) return
      useCreationTerminalStore.setState({
        phase: 'error',
        error: String(error),
        sessionId,
        hasSession,
      })
    } finally {
      opening = null
      if (
        sameRequest() &&
        useCreationTerminalStore.getState().phase === 'opening'
      )
        useCreationTerminalStore.setState({ phase: 'ended', hasSession: false })
    }
  })()
  return opening
}

/** A remount reuses the visit intent; only a new explicit visit may open. */
export function visitCreationTerminal(
  identity: string,
  host: HTMLElement,
  revision: number
): void {
  if (openIntent?.identity === identity && openIntent.revision >= revision)
    return
  if (revision < 1) return
  openIntent = { identity, revision }
  void openCreationTerminal(identity, host)
}

/** View retirement never claims that native jobs have ended. */
export function releaseCreationTerminalView(
  identity: string,
  host: HTMLElement
): void {
  queueMicrotask(() => {
    // StrictMode's setup/cleanup replay leaves the same host connected.
    if (
      parent !== host ||
      host.isConnected ||
      useCreationTerminalStore.getState().identity !== identity
    )
      return
    surface?.dispose()
    surface = null
    parent = null
    useCreationTerminalStore.setState({ activity: 'unknown' })
  })
}

export function setCreationTerminalVisible(
  identity: string,
  visible: boolean
): void {
  if (useCreationStore.getState().workspace?.project.identity === identity)
    viewVisible = visible
  if (useCreationTerminalStore.getState().identity !== identity) return
  surface?.setVisible(visible)
  if (visible) surface?.focus()
  else surface?.terminal.blur()
}

/** Success means the native owner and all managed jobs were actually retired. */
export async function endCreationTerminal(identity: string): Promise<boolean> {
  if (
    useCreationTerminalStore.getState().hasSession &&
    useCreationTerminalStore.getState().identity !== identity
  )
    return false
  if (closing) return closing
  if (opening) await opening
  if (closing) return closing
  const owned = useCreationTerminalStore.getState()
  if (!owned.hasSession) return true
  if (owned.identity !== identity) return false
  failedEnd = false
  useCreationTerminalStore.setState({
    phase: 'closing',
    error: null,
    activity: 'unknown',
  })
  const retire = () => {
    surface?.dispose()
    surface = null
    failedEnd = false
    useCreationTerminalStore.setState(state => ({
      generation: state.generation + 1,
      phase: 'ended',
      sessionId: null,
      error: null,
      hasSession: false,
    }))
  }
  closing = (async () => {
    try {
      let sessionId = owned.sessionId
      if (!sessionId)
        sessionId =
          expectOk(await commands.getProjectTerminal(identity))?.id ?? null
      if (surface) await surface.close()
      else if (sessionId)
        expectOk(await commands.closeProjectTerminal(identity, sessionId))
      retire()
      return true
    } catch (error) {
      // A stale view can outlive an externally revoked native owner. Only an
      // authoritative None permits retiring it; query failure or another ID
      // never grants permission to signal that replacement session.
      try {
        if (expectOk(await commands.getProjectTerminal(identity)) === null) {
          retire()
          return true
        }
      } catch {
        // Preserve the cleanup failure without proof of native absence.
      }
      failedEnd = true
      useCreationTerminalStore.setState({
        phase: 'error',
        error: String(error),
        hasSession: true,
      })
      return false
    } finally {
      closing = null
    }
  })()
  return closing
}
