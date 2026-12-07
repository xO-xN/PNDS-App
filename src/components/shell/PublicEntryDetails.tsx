import { useEffect, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { ChevronDown, Copy } from 'lucide-react'
import { commands } from '@/lib/tauri-bindings'
import { useHostEntryStore } from '@/store/host-entry-store'
import { useSessionStore } from '@/store/session-store'
import { useProjectionStore } from '@/store/projection-store'
import { clientProjectionSource } from '@/lib/projection-participation'
import { participationErrorText } from '@/lib/participation-errors'
import { performerQrUrl } from '@/lib/performer-qr'
import { notifications } from '@/lib/notifications'
import { logger } from '@/lib/logger'
import { useCreationTestEntry } from '@/hooks/use-creation-test-entry'
import { useCreationStore } from '@/store/creation-store'
import { isCreationWorkspacePath } from '@/store/creation-files-store'
import { SettingsGroup } from '@/components/settings/SettingsGroup'
import { ProjectionQrButton } from './ProjectionQrButton'
import {
  selectClientInvitationStatus,
  useClientParticipationStore,
} from '@/store/client-participation-store'

function EntryQr({ url, generation }: { url: string; generation: string }) {
  const { t } = useTranslation()
  const [shown, setShown] = useState(false)
  return (
    <>
      <button
        type="button"
        className="host-client-copy pnds-focus-ring"
        aria-expanded={shown}
        onClick={() => setShown(!shown)}
      >
        {t(
          shown
            ? 'participation.publicEntry.hideQr'
            : 'participation.publicEntry.showQr'
        )}
      </button>
      {shown && <EntryQrImage url={url} generation={generation} role="host" />}
    </>
  )
}

type EntryQrSource =
  | { role: 'host' | 'creation'; address?: never; hostId?: never }
  | { role: 'client'; address: string; hostId: string }

export function EntryQrImage({
  url,
  generation,
  role,
  address,
  hostId,
  projection = false,
}: EntryQrSource & { url: string; generation: string; projection?: boolean }) {
  const { t } = useTranslation()
  const projectedImage = useProjectionStore(state =>
    projection && state.invitation?.url === url
      ? state.invitation.dataUrl
      : null
  )
  const [image, setImage] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    const request =
      role === 'creation'
        ? commands.getCreationPerformerQr(url, generation)
        : role === 'client'
          ? commands.getClientEntryQr(address, hostId, generation, url)
          : commands.getHostEntryQr(url, generation)
    void request
      .then(result => {
        if (result.status === 'error') {
          logger.warn('Failed to generate public entry QR', {
            error: result.error,
          })
          if (active) setFailed(true)
        } else if (active) setImage(result.data)
      })
      .catch(error => {
        logger.warn('Failed to request public entry QR', { error })
        if (active) setFailed(true)
      })
    return () => {
      active = false
    }
  }, [url, generation, role, address, hostId, attempt])
  const visibleImage = image ?? projectedImage
  return (
    <div className="public-entry-qr-slot">
      {visibleImage ? (
        <>
          <img
            className="public-entry-qr"
            src={visibleImage}
            alt={t('qr.imageAlt')}
          />
          {projection && (
            <ProjectionQrButton url={url} dataUrl={visibleImage} />
          )}
        </>
      ) : failed ? (
        <>
          <p role="alert">{t('participation.publicEntry.qrFailed')}</p>
          <button
            type="button"
            className="host-client-copy pnds-focus-ring"
            onClick={() => {
              setFailed(false)
              setAttempt(attempt + 1)
            }}
          >
            {t('participation.publicEntry.qrRetry')}
          </button>
        </>
      ) : (
        <p role="status">{t('participation.publicEntry.qrPreparing')}</p>
      )}
    </div>
  )
}

function SettingsEntryCard({
  title,
  status,
  tone,
  url,
  available,
  onCopy,
  children,
}: {
  title: string
  status: string
  tone: 'neutral' | 'success' | 'danger'
  url: string | null
  available: boolean
  onCopy: () => void
  children?: ReactNode
}) {
  const { t } = useTranslation()
  return (
    <SettingsGroup
      title={title}
      className="settings-published-entry"
      status={
        <span
          className="settings-entry-status"
          data-tone={tone}
          role={tone === 'danger' ? 'alert' : 'status'}
        >
          {status}
        </span>
      }
    >
      <div className="settings-entry-address-row">
        {url ? (
          <bdi dir="ltr" tabIndex={0} className="settings-entry-address">
            {url}
          </bdi>
        ) : (
          <span className="settings-entry-address">—</span>
        )}
        <button
          type="button"
          className="settings-entry-copy pnds-focus-ring"
          disabled={!url || !available}
          aria-label={t('participation.copyEntry')}
          title={t('participation.copyEntry')}
          onClick={onCopy}
        >
          <Copy aria-hidden="true" />
        </button>
      </div>
      {children && <div className="settings-entry-notices">{children}</div>}
    </SettingsGroup>
  )
}

function CreationSettingsEntry() {
  const { t } = useTranslation()
  const { url, generation, status } = useCreationTestEntry()
  const identity = useCreationStore(state => state.workspace?.project.identity)
  return (
    <SettingsEntryCard
      title={t('creation.testEntry.title')}
      status={t(
        url
          ? 'creation.testStatus.ready'
          : status === 'ready'
            ? 'creation.testEntry.unavailable'
            : `creation.testStatus.${status}`
      )}
      tone={
        url
          ? 'success'
          : status === 'error' || status === 'ready'
            ? 'danger'
            : 'neutral'
      }
      url={url}
      available={!!url}
      onCopy={() => {
        const creation = useCreationStore.getState()
        const current = useSessionStore.getState()
        if (
          !url ||
          !creation.active ||
          creation.opening ||
          creation.modePhase !== 'idle' ||
          creation.workspace?.project.identity !== identity ||
          !isCreationWorkspacePath(current.sessionProjectPath) ||
          current.commandPending ||
          current.sessionStatus !== 'ready' ||
          current.latestSnapshot?.runtimeGeneration !== generation ||
          performerQrUrl(current.latestSnapshot) !== url
        )
          return
        void writeText(url)
          .then(() => notifications.success(t('menu.addressCopied')))
          .catch(error => {
            logger.warn('Failed to copy test performer address', { error })
            notifications.error(t('participation.copyFailed'))
          })
      }}
    />
  )
}

/** Display only facts from the held native listener; opening this is read-only. */
function copyInvite(url: string, t: ReturnType<typeof useTranslation>['t']) {
  void writeText(url)
    .then(() => notifications.success(t('menu.addressCopied')))
    .catch(error => {
      logger.warn('Failed to copy the performer address', { error })
      notifications.error(t('participation.copyFailed'))
    })
}

export function ClientEntryDetails() {
  const { t } = useTranslation()
  const host = useClientParticipationStore(state => state.selectedHost)
  const address = useClientParticipationStore(state => state.selectedAddress)
  const advertisedName = useClientParticipationStore(
    state =>
      state.peers.find(peer => peer.nodeId === state.selectedHostId)?.nodeName
  )
  const status = useClientParticipationStore(selectClientInvitationStatus)
  const name = host?.nodeName ?? advertisedName
  const url = host?.performance?.performerUrl
  const generation = host?.performance?.performanceId
  const sourceKey = useClientParticipationStore(
    state => clientProjectionSource(state)?.key
  )
  const projectedInvitation = useProjectionStore(state =>
    state.venue?.connected &&
    state.invitation?.sourceKey === sourceKey &&
    state.invitation?.url === url
      ? state.invitation
      : null
  )
  return (
    <section
      className="public-entry-details public-entry-compact"
      aria-label={t('participation.publicEntry.title')}
    >
      {name && <p className="public-entry-caption">{name}</p>}
      {status !== 'ready' && (
        <p role={status === 'unverified' ? 'alert' : 'status'}>
          {t(`participation.invitation.${status}`)}
        </p>
      )}
      {status === 'unverified' && projectedInvitation && (
        <ProjectionQrButton
          url={projectedInvitation.url}
          dataUrl={projectedInvitation.dataUrl}
        />
      )}
      {status === 'ready' && host && url && generation && address && (
        <>
          <CompactAddress
            url={url}
            onCopy={() => {
              const current = useClientParticipationStore.getState()
              if (
                current.selectedAddress === address &&
                current.selectedHost?.hostId === host.hostId &&
                current.selectedHost.performance?.performanceId ===
                  generation &&
                current.selectedHost.performance.performerUrl === url &&
                !current.selectionError
              ) {
                copyInvite(url, t)
              }
            }}
          />
          <EntryQrImage
            key={JSON.stringify([host.hostId, generation, address, url])}
            role="client"
            address={address}
            hostId={host.hostId}
            url={url}
            generation={generation}
            projection
          />
        </>
      )}
    </section>
  )
}

function CompactAddress({ url, onCopy }: { url: string; onCopy: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="public-entry-address">
      <bdi dir="ltr" title={url}>
        {url}
      </bdi>
      <button
        type="button"
        className="public-entry-copy pnds-focus-ring"
        aria-label={t('participation.copyEntry')}
        onClick={onCopy}
      >
        <Copy aria-hidden="true" />
      </button>
    </div>
  )
}

export function PublicEntryDetails({
  compact = false,
  variant,
}: {
  compact?: boolean
  variant?: 'settings'
}) {
  const { t } = useTranslation()
  const entry = useHostEntryStore(state => state.snapshot)
  const snapshot = useSessionStore(state => state.latestSnapshot)
  const sessionStatus = useSessionStore(state => state.sessionStatus)
  const creationActive = useCreationStore(state => state.active)
  const ports =
    sessionStatus === 'ready' && snapshot?.status === 'ready'
      ? (snapshot.appliedPorts ?? snapshot.health?.scoreServer)
      : null
  const available = entry.status === 'ready'
  const copyCurrent = () => {
    const current = useHostEntryStore.getState().snapshot
    const runtime = useSessionStore.getState()
    const latest = runtime.latestSnapshot
    if (
      latest?.runtimeGeneration &&
      (runtime.sessionStatus !== 'ready' ||
        latest.runtimeGeneration !== current.generation ||
        performerQrUrl(latest) !== current.url)
    )
      return
    if (
      current.status === 'ready' &&
      current.url &&
      current.url === entry.url &&
      current.generation === entry.generation
    )
      copyInvite(current.url, t)
  }
  const control = entry.controlUrl
  const diagnostics = (
    <>
      {control && (
        <div className="public-entry-legacy">
          <h4>{t('participation.invitation.nativeControl')}</h4>
          <p>
            <bdi dir="ltr">{control}</bdi>
          </p>
          <button
            type="button"
            className="host-client-copy pnds-focus-ring"
            onClick={() => {
              if (useHostEntryStore.getState().snapshot.controlUrl === control)
                copyInvite(control, t)
            }}
          >
            {t('participation.copyAddress')}
          </button>
          {entry.portChanged && (
            <p role="status">{t('participation.publicEntry.portChanged')}</p>
          )}
        </div>
      )}
      {entry.error && <p role="alert">{participationErrorText(entry.error)}</p>}
      {entry.controlError && (
        <p role="alert">{participationErrorText(entry.controlError)}</p>
      )}
      {entry.projectName && !entry.nativePerformerUrl && (
        <p role="status">{t('participation.errors.adaptation')}</p>
      )}
      {(entry.error ||
        entry.controlError ||
        (ports && variant !== 'settings')) && (
        <details className="host-client-port-details">
          <summary className="pnds-focus-ring">
            {t('participation.hostPortDetails')}
            <ChevronDown aria-hidden="true" />
          </summary>
          <dl>
            {(entry.error || entry.controlError) && (
              <>
                <dt>{t('participation.hostEntryFailureDetails')}</dt>
                <dd>{entry.error ?? entry.controlError}</dd>
              </>
            )}
            {control && (
              <>
                <dt>{t('participation.hostEntry')}</dt>
                <dd>
                  <bdi dir="ltr">{new URL(control).port}</bdi>
                </dd>
              </>
            )}
            {ports?.performerPort != null && (
              <>
                <dt>{t('participation.performerService')}</dt>
                <dd>
                  <bdi dir="ltr">{ports.performerPort}</bdi>
                </dd>
              </>
            )}
            {ports?.monitorPort != null && (
              <>
                <dt>{t('participation.monitorService')}</dt>
                <dd>
                  <bdi dir="ltr">{ports.monitorPort}</bdi>
                </dd>
              </>
            )}
          </dl>
        </details>
      )}
    </>
  )
  if (variant === 'settings') {
    if (creationActive) return <CreationSettingsEntry />
    return (
      <SettingsEntryCard
        title={t('participation.publicEntry.title')}
        status={t(`participation.publicEntry.${entry.status}`)}
        tone={
          entry.status === 'error'
            ? 'danger'
            : available
              ? 'success'
              : 'neutral'
        }
        url={available ? entry.url : null}
        available={available}
        onCopy={copyCurrent}
      >
        {diagnostics}
      </SettingsEntryCard>
    )
  }
  const { url, generation } = entry
  const statusText = t(`participation.publicEntry.${entry.status}`)
  if (compact)
    return (
      <section
        className="public-entry-details public-entry-compact"
        aria-label={t('participation.publicEntry.title')}
      >
        <p className="public-entry-caption">
          {t('participation.publicEntry.performerEntry')}
        </p>
        {url && available ? (
          <CompactAddress url={url} onCopy={copyCurrent} />
        ) : (
          <p role={entry.status === 'error' ? 'alert' : 'status'}>
            {statusText}
          </p>
        )}
        {url && available && generation && (
          <EntryQrImage
            key={`${generation}:${url}`}
            url={url}
            generation={generation}
            role="host"
            projection
          />
        )}
      </section>
    )
  return (
    <section
      className="public-entry-details"
      aria-label={t('participation.publicEntry.title')}
    >
      <h3>{t('participation.publicEntry.title')}</h3>
      <p role={entry.status === 'error' ? 'alert' : 'status'}>{statusText}</p>
      {entry.projectName && <p>{entry.projectName}</p>}
      {url && available && <CompactAddress url={url} onCopy={copyCurrent} />}
      {url && available && generation && (
        <EntryQr
          key={`${generation}:${url}`}
          url={url}
          generation={generation}
        />
      )}
      {diagnostics}
    </section>
  )
}
