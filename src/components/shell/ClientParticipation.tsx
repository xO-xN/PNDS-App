import { useEffect, useEffectEvent, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import { notifications } from '@/lib/notifications'
import { ArrowRight, Monitor, Server } from 'lucide-react'
import type {
  ClientHostInfo,
  ClientLanNode,
  ClientSnapshot,
} from '@/lib/tauri-bindings'
import { usePerformanceRoleStore } from '@/store/performance-role-store'
import { useCreationStore } from '@/store/creation-store'
import { useSettingsStore } from '@/store/settings-store'
import { useWindowStore } from '@/store/window-store'
import {
  selectClientCandidate,
  useClientParticipationStore,
} from '@/store/client-participation-store'
import { useClientSidebarStore } from '@/store/client-sidebar-store'
import { HelpMarkdown } from '@/components/help/HelpMarkdown'
import { ProjectCoverPage } from '@/components/readme/ProjectCoverPage'
import { sameProjectReadme } from '@/components/readme/project-readme-preview'
import { ReadingTransition } from '@/components/readme/ReadingTransition'
import { WelcomeScreen } from '@/components/welcome'
import { parseReadmeCoverPage } from '@/lib/readme-cover-page'
import {
  clientProjectionUrl,
  selectedProjectionPerformance,
} from '@/lib/projection-participation'
import {
  isSessionLive,
  isSessionBusy,
  useSessionStore,
} from '@/store/session-store'
import { SidebarTrafficLights } from './TrafficLights'
import { PerformanceRoleButton } from './PerformanceRoleButton'
import { ClientScoreView } from './ClientScoreView'
import { DesktopActionGlass } from './DesktopActionGlass'
import { CardSelectionPill } from './CardSelectionPill'
import { useIndicatorPill } from '@/hooks/use-indicator-pill'
import { applyCardSelectionPill } from '@/lib/selection-pills'
import {
  onPerformanceCloseRequest,
  onPerformanceConfirmationCancel,
} from '@/lib/performance-selection'
import { hasOpenOverlay } from '@/hooks/use-command-keyboard'

const HOST_UNAVAILABLE = 'participation.errors.unavailable'

function confirmedPerformanceEnded(snapshot: ClientSnapshot): boolean {
  const { pageUrl, phase, activeHost, host } = snapshot
  return (
    phase === 'ended' &&
    !!pageUrl &&
    !!activeHost?.performance &&
    host?.hostId === activeHost.hostId &&
    host.performance === null
  )
}

type ClientNotice =
  | 'hostChanged'
  | 'changed'
  | 'ended'
  | 'projectIncompatible'
  | 'incompatible'
  | 'invalidMetadata'
  | 'unreachable'
  | 'cleanupFailed'
  | 'failed'

function selectClientFeedback(
  state: ReturnType<typeof useClientParticipationStore.getState>
) {
  const { snapshot, selectedAddress, selectedHostId, selectedHost, error } =
    state
  const { phase, host, activeHost, expectedHostId, pageUrl } = snapshot
  if (
    state.inspectPending ||
    phase === 'inspecting' ||
    (phase === 'connecting' && !error) ||
    (phase === 'leaving' && !error)
  )
    return null
  const candidate = selectClientCandidate(state)
  // An explicit successful address check supersedes earlier entry errors.
  const failure = error ?? (pageUrl || !selectedHost ? snapshot.error : null)
  const replacement =
    (phase === 'confirm' || phase === 'changed') &&
    host &&
    expectedHostId &&
    host.hostId !== expectedHostId
      ? host.nodeName
      : null
  const addressReused =
    error?.code === 'participation.errors.changed' &&
    !!selectedAddress &&
    !!selectedHostId &&
    !selectedHost
  let notice: ClientNotice
  if (phase === 'cleanupFailed' || (phase === 'leaving' && error))
    notice = 'cleanupFailed'
  else if (
    confirmedPerformanceEnded(snapshot) ||
    (!pageUrl && !selectedHost && phase === 'ended')
  )
    notice = 'ended'
  else if (replacement || addressReused) notice = 'hostChanged'
  else if (
    failure?.code === HOST_UNAVAILABLE ||
    (!failure && phase === 'disconnected')
  )
    notice = 'unreachable'
  else if (failure?.code === 'participation.errors.incompatible')
    notice = 'incompatible'
  else if (failure?.code === 'participation.errors.invalidMetadata')
    notice = 'invalidMetadata'
  else if (
    failure?.code === 'participation.errors.adaptation' ||
    candidate?.performance?.supportsPerformerUrl === false
  )
    notice = 'projectIncompatible'
  else if (failure?.code === 'participation.errors.changed') notice = 'changed'
  else if (failure || (phase === 'error' && !selectedHost)) notice = 'failed'
  else return null

  const useSelection =
    !!selectedAddress && (notice !== 'unreachable' || !!error)
  const address = useSelection ? selectedAddress : snapshot.address
  const hostId = useSelection
    ? addressReused
      ? null
      : selectedHostId
    : (expectedHostId ??
      host?.hostId ??
      (pageUrl ? activeHost?.hostId : null) ??
      null)
  let retry: 'leave' | 'join' | 'inspect' | null = null
  if (notice === 'cleanupFailed') retry = 'leave'
  else if (notice === 'failed' && candidate?.performance?.supportsPerformerUrl)
    retry = 'join'
  else if (
    address &&
    (addressReused ||
      (notice === 'ended' && !pageUrl) ||
      (notice === 'changed' && !candidate?.performance?.supportsPerformerUrl) ||
      !['hostChanged', 'changed', 'ended'].includes(notice))
  )
    retry = 'inspect'
  const detail = notice === 'ended' ? null : (failure?.detail ?? null)
  return {
    notice,
    replacement,
    detail,
    code: failure?.code ?? null,
    retry,
    address,
    hostId,
    owner: JSON.stringify([
      notice,
      pageUrl,
      candidateKey(notice === 'ended' ? activeHost : candidate),
      address,
      hostId,
      failure?.code,
      detail,
    ]),
  }
}

export function ClientConnectionToast() {
  const { t } = useTranslation()
  const feedback = useClientParticipationStore(useShallow(selectClientFeedback))
  const activeKey = useClientParticipationStore(state =>
    state.snapshot.pageUrl && state.snapshot.activeHost?.performance
      ? candidateKey(state.snapshot.activeHost)
      : null
  )
  const ended = useRef<string | null>(null)
  const showingEnd = useRef(false)
  const toastId = useRef<string | number | null>(null)
  const dismiss = useEffectEvent(() => {
    const id = toastId.current
    toastId.current = null
    if (id !== null) toast.dismiss(id)
  })
  useEffect(
    () => () => {
      dismiss()
    },
    []
  )
  useEffect(() => {
    if (ended.current !== activeKey) ended.current = null
    if (!feedback) {
      showingEnd.current = false
      dismiss()
      return
    }

    const { notice, replacement, detail, code, retry, owner } = feedback
    const title = t(`participation.ui.${notice}Title`)
    const help =
      notice === 'hostChanged' && replacement
        ? t('participation.ui.hostChangedNamed', { name: replacement })
        : notice === 'failed' && code
          ? t(code)
          : t(`participation.ui.${notice}Help`)
    // Sonner publishes dismissals on the next frame. A toast opened after
    // recovery or retry needs a new ID so an earlier dismissal cannot hit it.
    const forget = ({ id }: { id: string | number }) => {
      if (toastId.current === id) toastId.current = null
    }
    const options = {
      id: toastId.current ?? undefined,
      className: 'client-connection-toast',
      onDismiss: forget,
      onAutoClose: forget,
      description: detail ? (
        <>
          <div>{help}</div>
          <details key={owner} className="client-toast-details">
            <summary className="pnds-focus-ring">
              {t('participation.errorDetails')}
            </summary>
            <pre>{detail}</pre>
          </details>
        </>
      ) : (
        help
      ),
    }
    if (notice === 'ended' && activeKey) {
      if (ended.current === activeKey) {
        if (!showingEnd.current) dismiss()
        return
      }
      ended.current = activeKey
      showingEnd.current = true
      toastId.current = toast.info(title, {
        ...options,
        duration: 4000,
        dismissible: true,
        closeButton: true,
        action: undefined,
      })
      return
    }
    showingEnd.current = false
    const persistent = !!retry || !!detail
    const show =
      notice === 'hostChanged' || notice === 'changed' || notice === 'ended'
        ? toast.warning
        : toast.error
    toastId.current = show(title, {
      ...options,
      duration: persistent ? Infinity : 4000,
      dismissible: !persistent,
      closeButton: !persistent,
      action: retry
        ? {
            label: t(
              retry === 'leave'
                ? 'participation.ui.retryLeave'
                : notice === 'ended'
                  ? 'participation.ui.checkAgain'
                  : 'participation.ui.retry'
            ),
            onClick: event => {
              event.preventDefault()
              const client = useClientParticipationStore.getState()
              const current = selectClientFeedback(client)
              if (
                usePerformanceRoleStore.getState().role !== 'client' ||
                current?.owner !== owner
              )
                return
              if (retry === 'leave') void client.leave()
              else if (retry === 'join') {
                const candidate = selectClientCandidate(client)
                if (candidate) void client.join(candidate)
              } else if (current.address) {
                void client.inspect(
                  current.hostId ?? undefined,
                  current.address
                )
              }
            },
          }
        : undefined,
    })
  }, [activeKey, feedback, t])
  return null
}

function candidateKey(host: ClientHostInfo | null): string {
  return JSON.stringify([
    host?.hostId,
    host?.performance?.projectId,
    host?.performance?.performanceId,
  ])
}

function useClientCandidate() {
  return useClientParticipationStore(selectClientCandidate)
}

function ClientAddressForm({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation()
  const address = useClientParticipationStore(state => state.address)
  const hasAddress = address.trim() !== ''
  return (
    <form
      className="participation-address-form"
      data-filled={hasAddress ? '' : undefined}
      onSubmit={event => {
        event.preventDefault()
        if (hasAddress && !disabled)
          void useClientParticipationStore.getState().inspect()
      }}
    >
      <div className="participation-address-field" dir="ltr">
        <input
          inputMode="url"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          required
          value={address}
          disabled={disabled}
          placeholder={t('participation.ui.addressPlaceholder')}
          className="participation-address"
          aria-label={t('participation.address')}
          onChange={event =>
            useClientParticipationStore
              .getState()
              .setAddress(event.target.value)
          }
        />
        <span className="participation-address-hint" aria-hidden="true">
          {t('participation.address')}
        </span>
        <button
          type="submit"
          disabled={!hasAddress || disabled}
          className="participation-address-submit pnds-focus-ring"
          aria-label={t('participation.ui.checkAddress')}
          title={t('participation.ui.checkAddress')}
        >
          <ArrowRight aria-hidden="true" />
        </button>
      </div>
    </form>
  )
}

function ClientNodeList({
  snapshot,
  candidate,
  busy,
  inspecting,
}: {
  snapshot: ClientSnapshot
  candidate: ClientHostInfo | null
  busy: boolean
  inspecting: boolean
}) {
  const { t } = useTranslation()
  const peers = useClientParticipationStore(state => state.peers)
  const offlinePeers = useClientParticipationStore(state => state.offlinePeers)
  const selectedHostId = useClientParticipationStore(
    state => state.selectedHostId
  )
  const selectedAddress = useClientParticipationStore(
    state => state.selectedAddress
  )
  const active = snapshot.pageUrl ? snapshot.activeHost : null
  const selected = selectedHostId ?? candidate?.hostId ?? active?.hostId
  const listRef = useRef<HTMLDivElement>(null)
  const pillRef = useRef<HTMLDivElement>(null)
  useIndicatorPill({
    apply: () =>
      applyCardSelectionPill(
        pillRef.current,
        listRef.current,
        selected ?? null,
        false,
        'peerId'
      ),
  })
  const online = new Set(peers.map(peer => peer.nodeId))
  const knownOffline = new Set(offlinePeers.map(peer => peer.nodeId))
  const current: ClientLanNode[] = [...peers]
  for (const host of [candidate, active]) {
    if (host && !online.has(host.hostId) && !knownOffline.has(host.hostId)) {
      current.push({
        nodeId: host.hostId,
        nodeName: host.nodeName,
        role: host.role ?? 'host',
        address:
          host.hostId === candidate?.hostId
            ? (selectedAddress ?? snapshot.address)
            : snapshot.address,
        projectName: host.performance?.projectName ?? null,
        loading: false,
      })
      online.add(host.hostId)
    }
  }
  const roleOrder = { host: 0, creation: 1, client: 2 }
  const rows = current
    .sort((left, right) => roleOrder[left.role] - roleOrder[right.role])
    .concat(offlinePeers.filter(peer => !online.has(peer.nodeId)))
  const roleLabel = (peer: ClientLanNode) =>
    t(
      peer.role === 'creation'
        ? 'participation.ui.creationNode'
        : `participation.${peer.role}`
    )
  return (
    <section aria-labelledby="client-lan-heading">
      <h2
        id="client-lan-heading"
        className="participation-section-label participation-peer-heading"
      >
        {t('participation.ui.lanNodes')}
      </h2>
      {rows.length === 0 ? (
        <p className="participation-peer-empty">
          {t('participation.ui.lanEmpty')}
        </p>
      ) : (
        <div
          ref={listRef}
          className="participation-peers"
          onKeyDown={event => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            const cards = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>(
                '.participation-peer-card:not(:disabled)'
              )
            )
            const index = cards.findIndex(card => card === event.target)
            if (index < 0) return
            const next = cards[index + (event.key === 'ArrowDown' ? 1 : -1)]
            if (!next) return
            event.preventDefault()
            next.focus()
            next.click()
          }}
        >
          <CardSelectionPill
            pillRef={pillRef}
            testId="client-card-selection-pill"
          />
          {rows.map((peer, index) => {
            const offline = !online.has(peer.nodeId)
            const disabled =
              busy ||
              peer.role === 'client' ||
              (offline && selectedHostId !== peer.nodeId) ||
              (inspecting && selected !== peer.nodeId)
            const projectName =
              candidate?.hostId === peer.nodeId
                ? candidate.performance?.projectName
                : peer.projectName
            const status = offline
              ? t('participation.ui.nodeOffline')
              : peer.loading
                ? t('participation.ui.nodeLoading', { role: roleLabel(peer) })
                : projectName
                  ? t('participation.ui.nodeProject', {
                      role: roleLabel(peer),
                      project: projectName,
                    })
                  : peer.role === 'host'
                    ? t('participation.ui.hostWaiting')
                    : roleLabel(peer)
            return (
              <div
                key={peer.nodeId}
                className="participation-peer-row pnds-project-card"
                data-peer-id={peer.nodeId}
                data-selected-card={selected === peer.nodeId ? '' : undefined}
                data-peer-disabled={disabled ? '' : undefined}
              >
                {active?.hostId === peer.nodeId && (
                  <span
                    className="pnds-project-marker pointer-events-none absolute inset-y-3.5 w-[3px] rounded-[2px]"
                    aria-hidden="true"
                  />
                )}
                <button
                  type="button"
                  className="participation-peer-card pnds-focus-ring"
                  aria-pressed={selected === peer.nodeId}
                  disabled={disabled}
                  onClick={() =>
                    void useClientParticipationStore.getState().selectPeer(peer)
                  }
                >
                  <span
                    className="desktop-project-index"
                    dir="ltr"
                    aria-hidden="true"
                  >
                    {String(index + 1).padStart(2, '0')}
                  </span>
                  <span className="participation-peer-copy">
                    <bdi className="desktop-project-title">{peer.nodeName}</bdi>
                    <span className="participation-peer-status">{status}</span>
                  </span>
                </button>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

function readClientExitTarget(): string | null {
  const client = useClientParticipationStore.getState()
  const creation = useCreationStore.getState()
  const windowState = useWindowStore.getState()
  const { snapshot } = client
  if (
    !snapshot.pageUrl ||
    ['connecting', 'leaving', 'cleanupFailed'].includes(snapshot.phase) ||
    usePerformanceRoleStore.getState().role !== 'client' ||
    creation.active ||
    creation.opening ||
    creation.modePhase !== 'idle' ||
    useSettingsStore.getState().settingsOpen ||
    windowState.confirmCloseOpen ||
    windowState.quitConfirmOpen ||
    hasOpenOverlay()
  )
    return null
  // Health and directory polling can update a snapshot without replacing its
  // retained page. Confirm against the actual document and explicit selection.
  return JSON.stringify([
    snapshot.pageUrl,
    candidateKey(snapshot.activeHost),
    client.selectedHostId,
    client.selectedAddress,
    candidateKey(client.selectedHost),
    client.selectionCleared,
    client.inspectPending,
  ])
}

export function ClientPerformanceAction() {
  const { t } = useTranslation()
  const snapshot = useClientParticipationStore(state => state.snapshot)
  const selectedHostId = useClientParticipationStore(
    state => state.selectedHostId
  )
  const selectedAddress = useClientParticipationStore(
    state => state.selectedAddress
  )
  const inspecting = useClientParticipationStore(state => state.inspectPending)
  const buttonRoot = useRef<HTMLDivElement>(null)
  const confirmation = useRef<string | null>(null)
  const [exitArmed, setExitArmed] = useState(false)
  const cancelExit = () => {
    confirmation.current = null
    setExitArmed(false)
  }
  const confirmExit = (target = readClientExitTarget()) => {
    const matches = target !== null && confirmation.current === target
    cancelExit()
    if (matches) void useClientParticipationStore.getState().leave()
  }
  const requestExit = useEffectEvent(() => {
    const target = readClientExitTarget()
    if (target !== null && confirmation.current === target) confirmExit(target)
    else {
      confirmation.current = target
      setExitArmed(target !== null)
    }
  })
  const confirmExitFromKeyboard = useEffectEvent(() => confirmExit())
  useEffect(() => {
    const validate = () => {
      if (
        confirmation.current !== null &&
        confirmation.current !== readClientExitTarget()
      )
        cancelExit()
    }
    const unsubscribe = [
      onPerformanceCloseRequest({
        request: () => requestExit(),
        isArmed: () => confirmation.current !== null,
        confirm: () => confirmExitFromKeyboard(),
      }),
      onPerformanceConfirmationCancel(buttonRoot, cancelExit),
      useClientParticipationStore.subscribe(validate),
      usePerformanceRoleStore.subscribe(validate),
      useCreationStore.subscribe(validate),
      useSettingsStore.subscribe(validate),
      useWindowStore.subscribe(validate),
    ]
    window.addEventListener('focusin', validate)
    return () => {
      unsubscribe.forEach(off => off())
      window.removeEventListener('focusin', validate)
    }
  }, [])
  const candidate = useClientCandidate()
  const active = snapshot.pageUrl ? snapshot.activeHost : null
  const cleanupFailed = useClientParticipationStore(
    state =>
      state.snapshot.phase === 'cleanupFailed' ||
      (state.snapshot.phase === 'leaving' && state.error !== null)
  )
  const selectedId = selectedHostId ?? candidate?.hostId
  const otherHost =
    !!active &&
    (selectedId
      ? selectedId !== active.hostId
      : !!selectedAddress && selectedAddress !== snapshot.address)
  const switching =
    !!active &&
    !!candidate?.performance &&
    candidateKey(candidate) !== candidateKey(active)
  const exit = !!active && !otherHost && !switching && !inspecting
  const busy =
    !cleanupFailed &&
    (inspecting ||
      ['inspecting', 'connecting', 'leaving'].includes(snapshot.phase))
  const enabled =
    !busy &&
    !cleanupFailed &&
    (exit || candidate?.performance?.supportsPerformerUrl === true)
  const endedExit =
    !exitArmed && enabled && exit && confirmedPerformanceEnded(snapshot)
  const leaveAction = exitArmed || exit || cleanupFailed
  const label = t(
    exitArmed
      ? 'participation.ui.confirmExit'
      : inspecting || snapshot.phase === 'inspecting'
        ? 'participation.phase.inspecting'
        : snapshot.phase === 'connecting'
          ? 'participation.ui.preparingAction'
          : cleanupFailed
            ? 'participation.ui.cleanupFailedAction'
            : snapshot.phase === 'leaving'
              ? 'participation.ui.exitingAction'
              : exit
                ? 'participation.ui.exitPerformance'
                : otherHost
                  ? 'participation.ui.switchHost'
                  : active
                    ? 'participation.ui.switchPerformance'
                    : 'participation.join'
  )
  return (
    <div ref={buttonRoot} className="desktop-session-action-root">
      <button
        key={candidateKey(candidate)}
        type="button"
        className="desktop-session-action desktop-performance-action pnds-focus-ring"
        data-performance-action={leaveAction ? 'close' : 'load'}
        data-close-armed={exitArmed || undefined}
        data-client-performance-ended={endedExit || undefined}
        data-desktop-tone={
          leaveAction ? 'danger' : enabled ? 'primary' : 'neutral'
        }
        data-busy={busy && !exitArmed}
        aria-busy={busy && !exitArmed}
        aria-keyshortcuts={exitArmed ? 'Meta+W Enter' : undefined}
        disabled={!enabled && !exitArmed}
        onClick={() => {
          const client = useClientParticipationStore.getState()
          if (exitArmed || confirmation.current !== null) confirmExit()
          else if (exit) void client.leave()
          else if (candidate) {
            const sidebar = useClientSidebarStore.getState()
            if (active && !sidebar.visible) sidebar.setOpen(true)
            else void client.join(candidate)
          }
        }}
      >
        <DesktopActionGlass ambient={endedExit || !leaveAction} />
        {label}
      </button>
      <span aria-live="polite" className="sr-only">
        {exitArmed ? t('participation.ui.exitShortcutAnnouncement') : ''}
      </span>
    </div>
  )
}

export function ParticipationSidebar() {
  const { t } = useTranslation()
  const hostBusy = useSessionStore(
    state =>
      isSessionLive(state.sessionStatus) ||
      isSessionBusy(state.sessionStatus) ||
      state.commandPending
  )
  const role = usePerformanceRoleStore(state => state.role)
  const snapshot = useClientParticipationStore(state => state.snapshot)
  const candidate = useClientCandidate()
  const inspecting = useClientParticipationStore(state => state.inspectPending)
  const changing = [
    'inspecting',
    'connecting',
    'leaving',
    'cleanupFailed',
  ].includes(snapshot.phase)
  return (
    <aside
      data-testid="participation-sidebar"
      data-sidebar-surface=""
      className="participation-sidebar"
      aria-label={t('participation.ui.sidebarLabel')}
    >
      <SidebarTrafficLights />
      {role && (
        <div className="performance-sidebar-identity">
          <PerformanceRoleButton />
        </div>
      )}
      <div className="participation-sidebar-content">
        {!role && (
          <>
            <div className="participation-side-heading">
              <h2>{t('participation.ui.chooseHeading')}</h2>
              <p>{t('participation.ui.chooseHelp')}</p>
            </div>
            <div className="participation-role-choices">
              {(['host', 'client'] as const).map(choice => {
                const Icon = choice === 'host' ? Server : Monitor
                return (
                  <button
                    key={choice}
                    type="button"
                    className="participation-role-card pnds-focus-ring"
                    aria-label={t(`participation.${choice}`)}
                    aria-describedby={`participation-${choice}-description`}
                    disabled={choice === 'client' && hostBusy}
                    onClick={() => {
                      void usePerformanceRoleStore
                        .getState()
                        .commitRole(choice)
                        .then(saved => {
                          if (!saved)
                            notifications.error(
                              t('participation.roleMemorySaveFailed')
                            )
                        })
                    }}
                  >
                    <Icon aria-hidden="true" />
                    <span>
                      <span className="participation-role-title">
                        {t(`participation.${choice}`)}
                      </span>
                      <span
                        id={`participation-${choice}-description`}
                        className="participation-role-description"
                      >
                        {t(`participation.ui.${choice}Description`)}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          </>
        )}
        {role === 'client' && (
          <>
            <ClientNodeList
              snapshot={snapshot}
              candidate={candidate}
              busy={changing}
              inspecting={inspecting}
            />
            <ClientAddressForm disabled={changing || inspecting} />
          </>
        )}
      </div>
      {!role && (
        <div className="participation-sidebar-foot">
          {t('participation.ui.role')}
        </div>
      )}
    </aside>
  )
}

interface ClientReading {
  kind: 'host' | 'creation'
  nodeId: string
  nodeName: string
  projectName: string | null
  caption: string
  markdown: string | null
  coverImage: string | null
}

type ClientReadingPage = 'welcome' | ClientReading

function sameClientPage(left: ClientReadingPage, right: ClientReadingPage) {
  if (left === right) return true
  if (left === 'welcome' || right === 'welcome') return false
  if (left.kind !== right.kind) return false
  const leftCover = left.markdown ? parseReadmeCoverPage(left.markdown) : null
  const rightCover = right.markdown
    ? parseReadmeCoverPage(right.markdown)
    : null
  if (leftCover && rightCover)
    return sameProjectReadme(
      {
        readme: left.markdown,
        cover: left.coverImage,
        coverPage: leftCover,
        error: null,
      },
      {
        readme: right.markdown,
        cover: right.coverImage,
        coverPage: rightCover,
        error: null,
      }
    )
  return (
    left.markdown === right.markdown &&
    left.nodeName === right.nodeName &&
    left.projectName === right.projectName &&
    left.caption === right.caption
  )
}

function sameReading(left: ClientReading | null, right: ClientReading | null) {
  if (!left || !right) return left === right
  return (
    left.kind === right.kind &&
    left.nodeId === right.nodeId &&
    left.nodeName === right.nodeName &&
    left.projectName === right.projectName &&
    left.caption === right.caption &&
    left.markdown === right.markdown &&
    left.coverImage === right.coverImage
  )
}

function ClientReadingView({ reading }: { reading: ClientReading }) {
  const { t } = useTranslation()
  const titleId = useId()
  const { kind, nodeName, projectName, caption, markdown, coverImage } = reading
  if (kind === 'host') {
    return (
      <WelcomeScreen
        role="client"
        selectedNode={{
          name: nodeName,
          status: t(`participation.ui.${caption}`, { name: projectName }),
        }}
      />
    )
  }
  const cover = markdown ? parseReadmeCoverPage(markdown) : null
  if (cover) return <ProjectCoverPage page={cover} cover={coverImage} />
  return (
    <section className="participation-readme" aria-labelledby={titleId}>
      <header>
        <p>{t(`participation.ui.${caption}`)}</p>
        <h1 id={titleId}>{projectName ?? nodeName}</h1>
        {projectName && (
          <p>
            <bdi>{nodeName}</bdi>
          </p>
        )}
      </header>
      {markdown ? (
        <HelpMarkdown markdown={markdown} staticContent />
      ) : projectName ? (
        <p>{t('participation.ui.readmeUnavailable')}</p>
      ) : null}
    </section>
  )
}

export function ClientParticipationView() {
  const { t } = useTranslation()
  const pageUrl = useClientParticipationStore(state => state.snapshot.pageUrl)
  const selectedHostId = useClientParticipationStore(
    state => state.selectedHostId
  )
  const candidate = useClientCandidate()
  const projectionNotice = useClientParticipationStore(state => {
    const performance = selectedProjectionPerformance(state)
    if (!performance) return null
    if (state.selectionError) return 'participation.invitation.unverified'
    return clientProjectionUrl(state) ? null : 'projection.clientAdaptation'
  })
  const onlinePeer = useClientParticipationStore(state =>
    state.peers.find(peer => peer.nodeId === state.selectedHostId)
  )
  const offlinePeer = useClientParticipationStore(state =>
    state.offlinePeers.find(peer => peer.nodeId === state.selectedHostId)
  )
  const selectedPeer = onlinePeer ?? offlinePeer
  const inspecting = useClientParticipationStore(
    state => state.inspectPending || state.snapshot.phase === 'inspecting'
  )
  const inspectionFailed = useClientParticipationStore(
    state => state.error !== null
  )
  const markdown = useClientParticipationStore(state => state.preview)
  const coverImage = useClientParticipationStore(state => state.previewCover)
  const [reading, setReading] = useState<ClientReading | null>(null)
  const nodeId = candidate?.hostId ?? selectedPeer?.nodeId
  const nodeName = candidate?.nodeName ?? selectedPeer?.nodeName
  const projectName = candidate?.performance?.projectName ?? null
  const role = candidate?.role ?? selectedPeer?.role
  const creation = role === 'creation'
  let caption = creation ? 'testWaiting' : 'waitingForHostProject'
  if (offlinePeer && !onlinePeer) caption = 'nodeOffline'
  else if (projectName && creation) caption = 'testProject'
  else if (projectName && !candidate?.performance?.supportsPerformerUrl)
    caption = 'projectIncompatibleTitle'
  else if (projectName) caption = 'openProjectFromFooter'
  else if (selectedPeer?.loading) caption = 'projectLoading'
  else if (
    !creation &&
    !candidate &&
    (inspectionFailed || selectedPeer?.projectName)
  )
    caption = 'hostProjectUnverified'
  // Keep the last complete view during inspection. A saved Creation preview
  // remains readable when a failed poll temporarily disables joining.
  const keepReading =
    !pageUrl &&
    (inspecting ||
      (!candidate &&
        reading?.kind === 'creation' &&
        reading.nodeId === selectedHostId &&
        reading.projectName !== null))
  const nextReading: ClientReading | null =
    !pageUrl && nodeId && nodeName && role !== 'client'
      ? {
          kind: creation ? 'creation' : 'host',
          nodeId,
          nodeName,
          projectName,
          caption,
          markdown: creation ? markdown : null,
          coverImage: creation ? coverImage : null,
        }
      : null
  if (!keepReading && !sameReading(reading, nextReading))
    setReading(nextReading)
  return (
    <main
      className={
        pageUrl
          ? 'participation-main participation-main--live'
          : 'desktop-performance-main'
      }
    >
      {projectionNotice && (
        <p
          className="client-projection-notice"
          role="status"
          data-native-page-cover=""
        >
          {t(projectionNotice)}
        </p>
      )}
      {pageUrl ? (
        <ClientScoreView key={pageUrl} pageUrl={pageUrl} />
      ) : (
        <ReadingTransition<ClientReadingPage>
          content={reading ?? 'welcome'}
          initialContent="welcome"
          sameContent={sameClientPage}
        >
          {content =>
            content === 'welcome' ? (
              <WelcomeScreen role="client" />
            ) : (
              <ClientReadingView reading={content} />
            )
          }
        </ReadingTransition>
      )}
    </main>
  )
}
