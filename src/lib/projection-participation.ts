import {
  emitProjectionState,
  onProjectionStateRequest,
  onProjectionVenueUpdate,
} from '@/lib/events'
import { performerQrUrl } from '@/lib/performer-qr'
import type {
  ClientProjectionSource,
  ProjectionInvitation,
  ProjectionWindowState,
} from '@/lib/projection-state'
import { useClientParticipationStore } from '@/store/client-participation-store'
import { useCreationStore } from '@/store/creation-store'
import { useHostEntryStore } from '@/store/host-entry-store'
import { usePerformanceRoleStore } from '@/store/performance-role-store'
import { useProjectionStore } from '@/store/projection-store'
import { useSessionStore } from '@/store/session-store'

type Selection = ReturnType<typeof useClientParticipationStore.getState>

export function selectedProjectionPerformance(selection: Selection) {
  return selection.selectedHostId &&
    selection.selectedHostId === selection.selectedHost?.hostId
    ? selection.selectedHost.performance
    : null
}

export function clientProjectionUrl(selection: Selection): string | null {
  return selectedProjectionPerformance(selection)?.venueUrl ?? null
}

export function canStartClientProjection(selection: Selection): boolean {
  return (
    !!clientProjectionUrl(selection) && !clientProjectionUnverified(selection)
  )
}

function clientProjectionUnverified(selection: Selection): boolean {
  return selection.selectionError !== null
}

function activeRole() {
  return useCreationStore.getState().active
    ? null
    : usePerformanceRoleStore.getState().role
}

export function clientProjectionSource(
  selection: Selection
): ClientProjectionSource | null {
  const performance = selectedProjectionPerformance(selection)
  if (!performance) return null
  return {
    key: JSON.stringify([
      selection.selectedHostId,
      performance.projectId,
      performance.performanceId,
    ]),
    performanceId: performance.performanceId,
    projectName: performance.projectName,
    venueUrl: clientProjectionUrl(selection),
    readme: selection.preview,
    cover: selection.previewCover,
  }
}

function invitationTarget(
  role: ReturnType<typeof activeRole>,
  selection: Selection,
  source: ClientProjectionSource | null
): { sourceKey: string; url: string } | null {
  const { windowExists, venue } = useProjectionStore.getState()
  if (!windowExists) return null
  if (role === 'client' && source) {
    if (
      clientProjectionUnverified(selection) &&
      !(venue?.sourceKey === source.key && venue.connected)
    )
      return null
    const url = selectedProjectionPerformance(selection)?.performerUrl
    return url ? { sourceKey: source.key, url } : null
  }
  if (role !== 'host') return null
  const { latestSnapshot, sessionStatus } = useSessionStore.getState()
  if (sessionStatus !== 'ready') return null
  const entry = useHostEntryStore.getState().snapshot
  const identity = latestSnapshot?.runtimeGeneration ?? entry.generation
  const url =
    entry.status === 'ready' && entry.generation === identity
      ? entry.url
      : performerQrUrl(latestSnapshot)
  return url && identity ? { sourceKey: `host:${identity}`, url } : null
}

export function toggleProjectionInvitation(invitation: ProjectionInvitation) {
  const role = activeRole()
  const selection = useClientParticipationStore.getState()
  const target = invitationTarget(
    role,
    selection,
    clientProjectionSource(selection)
  )
  if (!target || target.url !== invitation.url) return
  useProjectionStore.setState(state => ({
    invitation:
      state.invitation?.sourceKey === target.sourceKey &&
      state.invitation.url === target.url
        ? null
        : { ...invitation, sourceKey: target.sourceKey },
  }))
}

export function toggleClientProjection() {
  if (activeRole() !== 'client') return
  const selection = useClientParticipationStore.getState()
  const source = clientProjectionSource(selection)
  const { venue, windowExists } = useProjectionStore.getState()
  if (!windowExists || !source?.venueUrl) return
  if (venue?.sourceKey === source.key && venue.phase !== 'failed') {
    useProjectionStore.setState({ venue: null })
  } else if (canStartClientProjection(selection)) {
    useProjectionStore.setState({ venue: newVenueRun(source.key) })
  }
}

function newVenueRun(sourceKey: string) {
  return {
    sourceKey,
    run: crypto.randomUUID(),
    connected: false,
    phase: 'preparing' as const,
  }
}

/** Host refresh and retry both prepare a new document for the current show. */
export function restartHostProjectionVenue(): boolean {
  const { windowExists, venue } = useProjectionStore.getState()
  if (!windowExists || !venue || activeRole() !== 'host') return false
  useProjectionStore.setState({ venue: newVenueRun(venue.sourceKey) })
  return true
}

let projectionRevision = 0

/** Mirror the active show and audience navigation to the projection window. */
export function attachProjectionParticipation(): () => void {
  let last: Omit<
    ProjectionWindowState,
    'publisherStartedAt' | 'revision'
  > | null = null
  const publish = (force = false) => {
    const role = activeRole()
    const selection = useClientParticipationStore.getState()
    const source = role === 'client' ? clientProjectionSource(selection) : null
    const { venue, invitation, windowExists } = useProjectionStore.getState()
    const { latestSnapshot, sessionStatus, projectionStarted } =
      useSessionStore.getState()
    const hostVenue =
      role === 'host' &&
      windowExists &&
      sessionStatus === 'ready' &&
      projectionStarted
        ? latestSnapshot?.projectionVenue
        : null
    const hostKey = hostVenue ? `host:${hostVenue.performanceId}` : null
    const sourceKey = hostKey ?? (source?.venueUrl ? source.key : null)
    const validVenue =
      windowExists && venue?.sourceKey === sourceKey
        ? venue
        : hostKey
          ? newVenueRun(hostKey)
          : null
    const target = invitationTarget(role, selection, source)
    const validInvite =
      invitation &&
      invitation.sourceKey === target?.sourceKey &&
      invitation.url === target.url
        ? invitation
        : null
    if (venue !== validVenue || invitation !== validInvite) {
      useProjectionStore.setState({
        venue: validVenue,
        invitation: validInvite,
      })
      return
    }
    if (!force && !windowExists) return
    const venueRun = validVenue?.run ?? null
    const hostPerformanceId = hostVenue?.performanceId
    if (
      !force &&
      last &&
      last.role === role &&
      last.source?.key === source?.key &&
      last.source?.projectName === source?.projectName &&
      last.source?.venueUrl === source?.venueUrl &&
      last.source?.readme === source?.readme &&
      last.source?.cover === source?.cover &&
      last.venueRun === venueRun &&
      last.hostPerformanceId === hostPerformanceId &&
      last.invitation === validInvite
    )
      return
    last = {
      role,
      source,
      venueRun,
      hostPerformanceId,
      invitation: validInvite,
    }
    void emitProjectionState({
      publisherStartedAt: performance.timeOrigin,
      revision: ++projectionRevision,
      ...last,
    }).catch(() => undefined)
  }
  const changed = () => publish()
  const subscriptions = [
    usePerformanceRoleStore.subscribe(changed),
    useCreationStore.subscribe(changed),
    useClientParticipationStore.subscribe(changed),
    useProjectionStore.subscribe(changed),
    useSessionStore.subscribe(changed),
    useHostEntryStore.subscribe(changed),
    onProjectionStateRequest(() => publish(true)),
    onProjectionVenueUpdate(update => {
      const { venue } = useProjectionStore.getState()
      if (venue?.run !== update.venueRun || venue.phase === 'failed') return
      if ('connected' in update) {
        if (venue.connected !== update.connected)
          useProjectionStore.setState({
            venue: { ...venue, connected: update.connected },
          })
      } else if (venue.phase === 'preparing') {
        useProjectionStore.setState({
          venue: {
            ...venue,
            phase: update.phase,
            connected: update.phase === 'failed' ? false : venue.connected,
          },
        })
      }
    }),
  ]
  publish()
  return () => subscriptions.forEach(off => off())
}
