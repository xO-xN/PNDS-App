import i18n from '@/i18n/config'
import { onTerminalQuitRequested } from '@/lib/events'
import {
  commands,
  expectOk,
  type TerminalQuitRequestedEvent,
} from '@/lib/tauri-bindings'
import { notifications } from '@/lib/notifications'
import { useCreationStore } from '@/store/creation-store'
import {
  adoptRetainedCreationTerminal,
  useCreationTerminalStore,
} from '@/store/creation-terminal-store'
import {
  releaseUnclaimedTerminalQuit,
  requestQuit,
  useWindowStore,
} from '@/store/window-store'

/** Native Dock Quit shares the same creator confirmation as the App menu. */
export function attachTerminalQuitRequests(): () => void {
  let active = true
  const pending = new Set<number>()
  const receive = async ({
    identity,
    sessionId,
    token,
  }: TerminalQuitRequestedEvent) => {
    if (pending.has(token)) return
    pending.add(token)
    const creation = useCreationStore.getState()
    const terminalAtStart = useCreationTerminalStore.getState()
    const confirming = useWindowStore.getState().quitConfirmOpen
    const relevant = () => {
      const current = useCreationStore.getState()
      const terminal = useCreationTerminalStore.getState()
      const dialogOpen = useWindowStore.getState().quitConfirmOpen
      return (
        active &&
        creation.active === current.active &&
        creation.workspace?.project === current.workspace?.project &&
        (!confirming || dialogOpen) &&
        (!terminal.leavePending || dialogOpen) &&
        (!terminal.hasSession || terminal.identity === identity) &&
        (!terminal.sessionId || terminal.sessionId === sessionId)
      )
    }
    try {
      if (!relevant()) return
      const owner = expectOk(await commands.getProjectTerminalQuitOwner())
      if (
        !relevant() ||
        owner?.identity !== identity ||
        owner.sessionId !== sessionId ||
        (terminalAtStart.hasSession &&
          !useCreationTerminalStore.getState().hasSession) ||
        !adoptRetainedCreationTerminal(owner)
      )
        return
      await requestQuit(relevant)
    } catch (error) {
      if (relevant())
        notifications.error(
          i18n.t('creation.terminal.endFailed'),
          String(error)
        )
    } finally {
      await releaseUnclaimedTerminalQuit(token)
      pending.delete(token)
    }
  }
  const off = onTerminalQuitRequested(request => {
    void receive(request)
  })
  return () => {
    active = false
    off()
  }
}
