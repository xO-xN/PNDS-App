/**
 * v1.5.0 (#129/#130): the projection window's content state machine —
 * pure functions from the session snapshot (which carries the
 * projection start gate since #130) to what the venue screen should be
 * showing, and to the ▶ gate button's state in the main window.
 *
 * Content (#129 was the tracer bullet — a ready session projected the
 * monitor directly; #130 re-gates it):
 *
 * - venue — an opted-in audience page with a run-scoped readiness gate;
 * - monitor — the original Host projection for projects without a venue page;
 * - 简介 / intro — a session is on stage (loading or ready) but the
 *   gate is CLOSED: the project's README (or its name card) holds the
 *   audience until the conductor 开演s. Shown from the Starting phase
 *   (the starting snapshot already carries the project path, so the
 *   README read begins while the engine loads);
 * - 投影待机 / standby — no session, stopping, error, or a pre-gate
 *   boot: themed 「无演出」, never a blank or dead page.
 *
 * The monitor address derivation mirrors the main window's MonitorView
 * (#39/#62): the snapshot's injected `hostAddress` (a manifest-declared
 * performer address replaces the IP) plus the health block's
 * `monitorPort`. Both must be present — a ready session without a
 * monitor port projects the intro rather than a malformed URL.
 */
import type { SessionSnapshot } from '@/lib/tauri-bindings'

interface ProjectionIntro {
  kind: 'intro'
  projectPath: string
  projectName: string | null
  remote?: ClientProjectionSource
}

export interface ProjectionVenueContent {
  kind: 'venue'
  url: string
  performanceId: string
  venueRun: string
  intro: ProjectionIntro
}

/** What the projection window renders or prepares. */
export type ProjectionContent =
  | { kind: 'standby' }
  | ProjectionIntro
  | { kind: 'monitor'; host: string; port: number; generation?: string }
  | ProjectionVenueContent

export interface ClientProjectionSource {
  key: string
  performanceId: string
  projectName: string
  venueUrl: string | null
  readme: string | null
  cover: string | null
}

export interface ProjectionInvitation {
  url: string
  dataUrl: string
}

export interface ProjectionWindowState {
  publisherStartedAt: number
  revision: number
  role: 'host' | 'client' | null
  source: ClientProjectionSource | null
  venueRun: string | null
  hostPerformanceId?: string
  invitation: ProjectionInvitation | null
}

export type ProjectionVenuePhase = 'preparing' | 'ready' | 'failed'

export type ProjectionVenueUpdate = { venueRun: string } & (
  | { connected: boolean }
  | { phase: 'ready' | 'failed' }
)

export function clientProjectionContent(
  source: ClientProjectionSource | null,
  venueRun: string | null
): ProjectionContent {
  if (!source) return { kind: 'standby' }
  const intro: ProjectionIntro = {
    kind: 'intro',
    projectPath: '',
    projectName: source.projectName,
    remote: source,
  }
  if (venueRun && source.venueUrl) {
    return {
      kind: 'venue',
      url: source.venueUrl,
      performanceId: source.performanceId,
      venueRun,
      intro,
    }
  }
  return intro
}

/**
 * The projection content for a snapshot. `null` (the page booted, the
 * initial fetch has not answered yet) reads as standby — the window
 * stays hidden until its first snapshot lands anyway (#51 reveal).
 */
export function projectionContent(
  snapshot: SessionSnapshot | null,
  hostVenue?: Pick<ProjectionWindowState, 'venueRun' | 'hostPerformanceId'>
): ProjectionContent {
  if (
    !snapshot ||
    (snapshot.status !== 'starting' && snapshot.status !== 'ready')
  ) {
    return { kind: 'standby' }
  }
  const intro: ProjectionIntro = {
    kind: 'intro',
    projectPath: snapshot.projectPath ?? '',
    projectName: snapshot.projectName,
  }
  if (snapshot.status !== 'ready' || !snapshot.projectionStarted) return intro
  if (snapshot.projectionVenue) {
    const { url, performanceId } = snapshot.projectionVenue
    if (!hostVenue?.venueRun || hostVenue.hostPerformanceId !== performanceId)
      return intro
    return {
      kind: 'venue',
      url,
      performanceId,
      venueRun: hostVenue.venueRun,
      intro,
    }
  }
  const host = snapshot.hostAddress ?? snapshot.lanIp
  const port = snapshot.health?.scoreServer?.monitorPort
  if (!host || !port || port <= 0) return intro
  return {
    kind: 'monitor',
    host,
    port,
    ...(snapshot.runtimeGeneration
      ? { generation: snapshot.runtimeGeneration }
      : {}),
  }
}

export function projectionActionLabel(
  started: boolean,
  phase: ProjectionVenuePhase | undefined
) {
  if (phase === 'failed') return 'projection.retryAction'
  return started ? 'projection.withdrawAction' : 'projection.startAction'
}

/**
 * Identity key for the cross-fade layer: a transition only fades when
 * the CONTENT changes — the 简介's project, a monitor navigation
 * (address change) or a standby↔content swap. Unrelated snapshot churn
 * (health refreshes, volume moves, gate-free snapshots) keeps the key
 * and never interrupts the screen.
 */
export function projectionContentKey(content: ProjectionContent): string {
  switch (content.kind) {
    case 'monitor':
      return `monitor:${content.host}:${content.port}${content.generation ? `:${content.generation}` : ''}`
    case 'venue':
      return `venue:${content.venueRun}:${content.url}`
    case 'intro':
      return `intro:${content.remote?.key ?? content.projectPath}`
    default:
      return 'standby'
  }
}

/** Gate mode of the sidebar's combined projection control. */
export interface ProjectionStartButtonState {
  /** The existing projection button switches content while the window exists. */
  visible: boolean
  /** 投影已开演 — the solid-green rest state; false is the blinking ask. */
  started: boolean
  /** Only a ready session has a stage to reveal (the Rust guard's twin). */
  enabled: boolean
}

/**
 * v1.5.0 (#130): (session snapshot × gate × window existence) → the ▶
 * button's state — the pure half of the acceptance machine; Sidebar
 * renders from it and both entries (button, ⌘⏎) toggle through the
 * same Rust command. The session argument is a structural subset of
 * SessionSnapshot, so the projection tests feed full snapshots while
 * the main window constructs it from its store mirrors.
 */
export function projectionStartButton(
  windowExists: boolean,
  session: Pick<SessionSnapshot, 'status' | 'projectionStarted'> | null
): ProjectionStartButtonState {
  return {
    visible: windowExists,
    started: session?.projectionStarted ?? false,
    enabled: session?.status === 'ready',
  }
}
