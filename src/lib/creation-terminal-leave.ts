import { confirm, message } from '@tauri-apps/plugin-dialog'
import i18n from '@/i18n/config'
import type { TerminalActivity } from '@/lib/project-terminal-activity'
import { useCreationReadingStore } from '@/store/creation-reading-store'
import { useCreationStore } from '@/store/creation-store'
import {
  blockCreationTerminalOpen,
  endCreationTerminal,
  pendingCreationTerminalOpen,
  syncRetainedCreationTerminal,
  useCreationTerminalStore,
} from '@/store/creation-terminal-store'
import { useCreationTestStore } from '@/store/creation-test-store'

export type TerminalEndReview = Pick<
  ReturnType<typeof useCreationTerminalStore.getState>,
  'hasSession' | 'identity' | 'sessionId' | 'activity' | 'generation'
>
type TerminalEndResult =
  | { status: 'ended' | 'stale' | 'reconfirm' }
  | { status: 'failed'; detail: string }

export function terminalActivityWarning(activity: TerminalActivity) {
  switch (activity) {
    case 'working':
      return 'creation.terminal.activityWorking'
    case 'blocked':
      return 'creation.terminal.activityBlocked'
    default:
      return null
  }
}

function sameTerminalOwner(
  shown: TerminalEndReview,
  current: TerminalEndReview
): boolean {
  return (
    current.hasSession &&
    shown.hasSession &&
    shown.generation === current.generation &&
    shown.identity === current.identity &&
    (shown.sessionId === null || shown.sessionId === current.sessionId)
  )
}

function terminalEndReviewChange(
  shown: TerminalEndReview,
  current: TerminalEndReview
): 'stale' | 'reconfirm' | null {
  if (!current.hasSession) return null
  if (!sameTerminalOwner(shown, current)) return 'stale'
  if (
    shown.activity !== current.activity &&
    (terminalActivityWarning(current.activity) !== null ||
      (shown.activity === 'idle' && current.activity === 'unknown'))
  )
    return 'reconfirm'
  return null
}

export function isTerminalEndReviewCurrent(shown: TerminalEndReview): boolean {
  return !terminalEndReviewChange(shown, useCreationTerminalStore.getState())
}

/** Restore the existing terminal even while an abandoned leave is unwinding. */
export function returnToCreationTerminal(shown: TerminalEndReview): boolean {
  const creation = useCreationStore.getState()
  const terminal = useCreationTerminalStore.getState()
  if (
    !creation.active ||
    creation.workspace?.project.identity !== shown.identity ||
    terminal.phase !== 'running' ||
    !sameTerminalOwner(shown, terminal)
  )
    return false
  const monitor = useCreationTestStore.getState()
  if (monitor.expanded) monitor.setExpanded(false)
  useCreationReadingStore.getState().showTerminal()
  return true
}

/** Revalidate what was shown after any pending open or caller validation. */
export async function endReviewedCreationTerminal(
  shown: TerminalEndReview,
  validate: () => boolean | Promise<boolean>
): Promise<TerminalEndResult> {
  const opening = pendingCreationTerminalOpen()
  if (opening) await opening
  const valid = validate()
  if (!(typeof valid === 'boolean' ? valid : await valid))
    return { status: 'stale' }
  const current = useCreationTerminalStore.getState()
  const change = terminalEndReviewChange(shown, current)
  if (change) return { status: change }
  if (
    current.hasSession &&
    !(await endCreationTerminal(current.identity ?? ''))
  )
    return {
      status: 'failed',
      detail:
        useCreationTerminalStore.getState().error ??
        i18n.t('creation.terminal.endFailed'),
    }
  return { status: 'ended' }
}

type ApplyCreationLeave = <T>(operation: {
  isCurrent: () => boolean
  recheckRuntime?: () => Promise<void>
  apply: () => Promise<T>
}) => Promise<T | false>

/** Keep terminal admission closed through preparation, commit and cleanup. */
export async function withCreationTerminalLeave<T>(
  operation: (applyLeave: ApplyCreationLeave) => Promise<T>
): Promise<T> {
  const { active, workspace } = useCreationStore.getState()
  const workspaceIdentity = workspace?.project.identity ?? ''
  const sameWorkspace = () => {
    const creation = useCreationStore.getState()
    return (
      creation.active === active &&
      (creation.workspace?.project.identity ?? '') === workspaceIdentity
    )
  }
  const applyLeave: ApplyCreationLeave = async ({
    isCurrent,
    recheckRuntime,
    apply,
  }) => {
    const current = () => sameWorkspace() && isCurrent()
    if (!current() || !(await syncRetainedCreationTerminal(sameWorkspace)))
      return false
    while (current()) {
      const shown = useCreationTerminalStore.getState()
      if (shown.hasSession && !(await confirmLeave(shown, workspaceIdentity)))
        return false
      const result = await endReviewedCreationTerminal(shown, () => {
        if (!current()) return false
        return recheckRuntime ? recheckRuntime().then(current) : true
      })
      if (result.status === 'failed') throw new Error(result.detail)
      if (result.status === 'reconfirm') continue
      if (result.status !== 'ended' || !current()) return false
      // Native close can outlive the runtime that was checked before it.
      if (shown.hasSession && recheckRuntime) {
        await recheckRuntime()
        if (!current()) return false
      }
      return apply()
    }
    return false
  }

  const release = blockCreationTerminalOpen()
  try {
    return await operation(applyLeave)
  } finally {
    release()
  }
}

async function confirmLeave(
  shown: TerminalEndReview,
  workspaceIdentity: string
) {
  const previous = shown.identity !== workspaceIdentity
  const idle = !previous && shown.activity === 'idle'
  const warning = terminalActivityWarning(shown.activity)
  const consequence = i18n.t(
    previous
      ? 'creation.terminal.leaveRetained'
      : idle
        ? 'creation.terminal.leaveIdle'
        : 'creation.terminal.leaveMessage'
  )
  const prompt = warning ? `${i18n.t(warning)}\n\n${consequence}` : consequence
  const end = i18n.t('creation.terminal.endContinue')
  const cancel = i18n.t('close.cancel')
  if (warning && !previous) {
    const back = i18n.t('creation.terminal.return')
    const choice = await message(prompt, {
      title: i18n.t('creation.terminal.title'),
      kind: 'warning',
      buttons: { yes: back, no: end, cancel },
    })
    if (choice === back) returnToCreationTerminal(shown)
    return choice === end
  }
  return confirm(prompt, {
    title: i18n.t('creation.terminal.title'),
    kind: idle ? 'info' : 'warning',
    okLabel: end,
    cancelLabel: cancel,
  })
}
