import { create } from 'zustand'
import i18n from '@/i18n/config'
import type {
  AudioMode,
  HealthPayload,
  RuntimeHealthSnapshot,
  DnsMappingState,
  HttpsEntryState,
  SessionSnapshot,
  SessionStatus,
} from '@/lib/tauri-bindings'
import { logger } from '@/lib/logger'
import { useProjectStore } from '@/store/project-store'
import { createSessionSnapshotAcceptance } from '@/lib/session-snapshot-acceptance'

export function audioErrorText(error: string): string {
  const [code = ''] = error.split(': ', 1)
  if (!code.startsWith('audio.errors.') || !i18n.exists(code)) return error
  const detail = error.slice(code.length + 2)
  return detail ? `${i18n.t(code)} ${detail}` : i18n.t(code)
}

/** Browser-style monitor zoom bounds (§v1.1.1): ±10% steps, 50–200%. */
export const MIN_MONITOR_ZOOM = 50
export const MAX_MONITOR_ZOOM = 200
export const MONITOR_ZOOM_STEP = 10
export const DEFAULT_MONITOR_ZOOM = 100

/** Clamp a zoom delta (percent) into [50, 200]. */
export function clampZoom(current: number, delta: number): number {
  return Math.min(Math.max(current + delta, MIN_MONITOR_ZOOM), MAX_MONITOR_ZOOM)
}

/**
 * v1.5.0 (#131): the one zoom-step math behind the ⌘=/⌘-/⌘0 actions —
 * shared by the main window's store actions and the projection window's
 * page-local zoom (via the dispatched ProjectionAction), so the two
 * windows can never drift in semantics while keeping independent values.
 */
export function applyZoomAction(
  current: number,
  kind: 'zoom-in' | 'zoom-out' | 'zoom-reset'
): number {
  if (kind === 'zoom-in') return clampZoom(current, MONITOR_ZOOM_STEP)
  if (kind === 'zoom-out') return clampZoom(current, -MONITOR_ZOOM_STEP)
  return DEFAULT_MONITOR_ZOOM
}

/** §v1.1.1: a session is "live" while starting or running — the close flow
 * confirms before stopping it. Idle/failed sessions close without asking. */
export function shouldConfirmClose(status: SessionStatus): boolean {
  return status === 'starting' || status === 'ready'
}

/** True while a session transition is in flight (starting/stopping) — the
 * moment import entries and submits step aside. One derivation for the
 * sidebar's list-tail entry, the session action button and the Welcome
 * CTA so the three can never drift. */
export function isSessionBusy(status: SessionStatus): boolean {
  return status === 'starting' || status === 'stopping'
}

/** v1.2.3 (#39): true while a session exists at all (starting/ready/
 * stopping). Callers that must not disturb or speak for the session —
 * preflight resetting, start-config seeding — gate on this. */
export function isSessionLive(status: SessionStatus): boolean {
  return status === 'starting' || status === 'ready' || status === 'stopping'
}

/** True only while the session is fully up ('ready') — Share/Refresh and
 * the running indicators (running bar, folder in-use dot) follow the
 * session being actually usable, not merely live. The sidebar's badge
 * booleans derive through this instead of re-spelling the status. */
export function isSessionRunning(status: SessionStatus): boolean {
  return status === 'ready'
}

/**
 * v1.2.3 (#39/T4): true when a live session's own card is the selected
 * one — the footer then keeps Close/Change and the live volume; any other
 * selected card owns the config rows and the Load button. False with no
 * live session (the selection is then just a preflight target).
 */
export function selectionIsRunningCard(
  session: Pick<SessionState, 'sessionStatus' | 'sessionProjectPath'>,
  selectedPath: string | null | undefined
): boolean {
  return (
    isSessionLive(session.sessionStatus) &&
    selectedPath != null &&
    selectedPath === session.sessionProjectPath
  )
}

/**
 * v1.4.0 (#62): the address the running session's pages live at — the
 * snapshot's injected `hostAddress` (a manifest-declared performer
 * address replaces the IP), falling back through the pre-#62 mirror to
 * the start-config selection before any snapshot arrives. The monitor
 * iframe and the Share action both read this, so they can never drift.
 */
export const sessionConnectionAddress = (state: SessionState): string | null =>
  state.sessionHostAddress ?? state.sessionLanIp ?? state.lanIp

/** §7.5: every new session uses unity master gain. */
export const DEFAULT_SESSION_VOLUME = 100

/** #140: the trusted-HTTPS entry's resting state — no entry, no URL.
 * The backend snapshot always carries the field; this is the pre-boot
 * and post-reset mirror value (and the defensive default for
 * hand-written test snapshots that predate the field). */
export const ENTRY_OFF: HttpsEntryState = {
  status: 'off',
  url: null,
  error: null,
}

/** #174: the performance DNS mapping's resting state — no mapping, no
 * facts. Same defensive default story as `ENTRY_OFF`. */
export const DNS_MAPPING_OFF: DnsMappingState = {
  status: 'off',
  domain: null,
  ip: null,
  error: null,
}

/** Entering the mute: remember what to restore — the volume being silenced
 * if it's non-zero, else whatever an earlier mute already recorded. */
const volumeToRestore = (current: number, recorded: number): number =>
  current > 0 ? current : recorded

interface SessionState {
  /** Last authoritative fact record and arrival revision; UI resets do not retire it. */
  latestSnapshot: SessionSnapshot | null
  snapshotRevision: number
  commandPending: boolean
  /** Mirrors the Rust SessionManager via `pnds:session` events (§8, §9). */
  sessionStatus: SessionStatus
  sessionError: string | null
  health: HealthPayload | null
  runtimeHealth: RuntimeHealthSnapshot | null
  outputTail: string[]
  projectName: string | null
  /**
   * v1.2.3 (#39): the running session's own project path, mirrored from the
   * backend snapshot. The running bar, the folder in-use dot and the monitor
   * title follow it — never the selection, which can roam freely while a
   * session runs.
   */
  sessionProjectPath: string | null
  /**
   * v1.2.3 (#39/T4): the running session's LAN IP, mirrored from the
   * backend snapshot — unlike `lanIp`, it is never touched by another
   * card's preflight seeding. The monitor iframe and the Share action
   * read it, so selecting a project over a running session can never
   * retarget (or reload) the live monitor page. v1.4.0 (#62): the
   * address consumers actually navigate to is `sessionHostAddress` (the
   * manifest-declared performer address replaces the IP) — this stays
   * the fallback for fixtures and snapshots that predate the field.
   */
  sessionLanIp: string | null
  /**
   * v1.4.0 (#62): the connection address actually injected as
   * `PNDS_HOST_IP`, mirrored from the backend snapshot — the
   * manifest-declared performer address when the work declares one,
   * else the selected LAN IP. The monitor iframe origin, the Share
   * action and the menu address items read it, so they can never drift
   * from what the score server actually received.
   */
  sessionHostAddress: string | null
  /**
   * v1.5.0 (#130): the projection start gate (投影开演), mirrored from
   * the backend snapshot — Rust-authoritative, so the ▶ button, the ⌘⏎
   * accelerator and the projection window all read the same flag and a
   * toggle lands for every window at once. Session-level: every
   * Load/switch resets it to false (简介).
   */
  projectionStarted: boolean
  /**
   * #140: the trusted-HTTPS entry's own state, mirrored from the
   * backend snapshot (off/preparing/ready/error + the fixed URL). The
   * session status and the entry state are two facts — a healthy local
   * server never claims a usable entry and an entry fault never fails
   * the session.
   */
  httpsEntry: HttpsEntryState
  /** #174: the performance DNS mapping's own state, mirrored from the
   * backend snapshot. Independent from `httpsEntry` (DNS reachable ≠
   * HTTPS serving) and from the session status — a mapping fault never
   * fails the session; the settings「演出 DNS」section surfaces the
   * daemon's own (authoritative) view. */
  dnsMapping: DnsMappingState
  /** OSC target reported by the backend (internal: dynamic; external: §6.6). */
  oscTarget: string | null
  /** Master volume percent (§7.5). */
  volume: number
  /** Click-to-mute state for the current session. A volume of 0 is muted. */
  muted: boolean
  /** Last non-zero volume to restore on unmute. A value of 0 uses the session default. */
  prevVolume: number
  /** Incremented to force the monitor iframe to reload (sidebar refresh,
   * ⌘⇧R). Also rides the iframe URL as the `_r` cache-buster: WKWebView's
   * persistent NetworkCache keys on the full URL, so the changed query
   * string is what makes the reload a cold fetch. */
  monitorReloadNonce: number
  /** v1.3.0 (#50): the CURRENT iframe navigation reported its load —
   * the loading→monitor cross-fade (and the reload cover) may release.
   * Reset by every reload bump and every new run; see
   * lib/monitor-reveal.ts for the release conditions. */
  monitorLoaded: boolean
  /** v1.3.0 (#50): the timeout backstop fired for the current
   * navigation — the gate releases anyway so the splash never sticks
   * (logged when armed by markMonitorTimedOut). */
  monitorLoadTimedOut: boolean
  /** v1.3.0 (user report): a stop just completed (idle arrived from
   * `stopping`) — the shell uncovers the next screen with the
   * StopCover fade instead of cutting to it. Set by applySnapshot
   * (event context, mirroring the backend's stop sequence); cleared by
   * the fade's end (clearStopUncover) or the next lifecycle. Sticky
   * across repeated idle snapshots so a late restore cannot cut the
   * fade short. */
  stopUncoverPending: boolean
  /** Selected audio mode; defaults to the manifest's defaultMode (§6.1).
   * Typed as the generated AudioMode union — the Rust enum is the single
   * vocabulary and a typo here stops compiling. */
  audioMode: AudioMode
  /** Machine-wide next-start LAN choice; survives project/session resets.
   * Null until the user chooses when multiple usable addresses exist. */
  lanIp: string | null
  lanAddresses: string[]
  /** Distinguishes a cold restore from a refresh that found no LAN. */
  lanAddressesLoaded: boolean
  /** §6.5: chosen output device name, or "System default". */
  outputDevice: string
  /** §7.1: internal channel plan (N/H/K/B) of the running session, or null. */
  channelPlan: {
    projectChannels: number
    deviceChannels: number
    bridgedChannels: number
    privateBusStart: number
  } | null
  /** §6.6: external OSC target input (per-project prefilled, default 3333). */
  oscTargetInput: string
  setAudioMode: (mode: AudioMode) => void
  setLanIp: (ip: string) => void
  setLanAddresses: (ips: string[]) => void
  setVolume: (percent: number) => void
  /** Latest External fader gesture while its UDP send is queued or in flight. */
  externalVolumeInput: number | null
  /** v1.2.2 (#30): click-mute round-trip. Returns the volume the master
   * synth should receive (0 when muting, the restored value when
   * unmuting) — the caller forwards it to setMasterVolume. */
  toggleMute: () => number
  setOutputDevice: (device: string) => void
  setChannelPlan: (plan: SessionState['channelPlan'], device: string) => void
  setOscTargetInput: (target: string) => void
  /** Native startup milestone: 0 idle, 1 preparing, 2 internal audio booted, 3 server spawned, 4 ready. */
  startupStage: number
  /** §9.3/§10.3: incremented every time a NEW loading session begins.
   * Keying the loading screen by it gives each retry a fresh entrance and reveal timer. */
  runId: number
  /** True when the user has changed a config setting since the session
   * last committed; the Change button turns yellow. */
  pendingChanges: boolean
  /** Browser-style zoom of the monitor iframe (50–200). Session-only:
   * resets to 100% on project switch and is never persisted. */
  monitorZoom: number
  applySnapshot: (snapshot: SessionSnapshot) => void
  /** Restore the selected running card's config without publishing a fact. */
  restoreSelectedRuntimeConfig: (path: string) => void
  failLocal: (message: string) => void
  bumpMonitorReload: () => void
  markMonitorLoaded: () => void
  markMonitorTimedOut: () => void
  clearStopUncover: () => void
  zoomIn: () => void
  zoomOut: () => void
  resetZoom: () => void
  setPendingChanges: (v: boolean) => void
  setStartupStage: (stage: number) => void
  resetSession: () => void
}

/** Shared by fact projection and reselecting a running card after a read. */
function snapshotConfiguration(state: SessionState, snapshot: SessionSnapshot) {
  // A running session cannot replace another selected card's next-start config.
  const configOwnedBySession =
    snapshot.projectPath === null ||
    snapshot.projectPath === useProjectStore.getState().currentProject?.path
  // Routine ready updates do not acknowledge the operator's pending Change.
  const keepPendingChanges =
    state.pendingChanges &&
    state.sessionStatus === 'ready' &&
    snapshot.status === 'ready' &&
    state.sessionProjectPath !== null &&
    snapshot.projectPath === state.sessionProjectPath
  return {
    outputDevice:
      configOwnedBySession && !keepPendingChanges
        ? (snapshot.outputDevice ?? state.outputDevice)
        : state.outputDevice,
    // A cold restore may seed LAN; reselecting only restores audio/device.
    lanIp:
      state.lanIp ??
      (configOwnedBySession && !state.lanAddressesLoaded
        ? snapshot.lanIp
        : null),
    audioMode:
      configOwnedBySession && !keepPendingChanges
        ? (snapshot.audioMode ?? state.audioMode)
        : state.audioMode,
    pendingChanges: keepPendingChanges,
  }
}

export const useSessionStore = create<SessionState>()(set => ({
  sessionStatus: 'idle',
  sessionError: null,
  health: null,
  runtimeHealth: null,
  outputTail: [],
  projectName: null,
  sessionProjectPath: null,
  latestSnapshot: null,
  snapshotRevision: 0,
  commandPending: false,
  sessionLanIp: null,
  sessionHostAddress: null,
  projectionStarted: false,
  httpsEntry: ENTRY_OFF,
  dnsMapping: DNS_MAPPING_OFF,
  oscTarget: null,
  volume: DEFAULT_SESSION_VOLUME,
  muted: false,
  prevVolume: 0,
  monitorReloadNonce: 0,
  monitorLoaded: false,
  monitorLoadTimedOut: false,
  stopUncoverPending: false,
  audioMode: 'internal',
  lanIp: null,
  lanAddresses: [],
  lanAddressesLoaded: false,
  outputDevice: 'System default',
  channelPlan: null,
  oscTargetInput: '127.0.0.1:3333',
  externalVolumeInput: null,
  startupStage: 0,
  runId: 0,
  pendingChanges: false,
  monitorZoom: DEFAULT_MONITOR_ZOOM,

  setAudioMode: audioMode => set({ audioMode }),
  setLanIp: lanIp => set({ lanIp }),
  setLanAddresses: lanAddresses =>
    set(state => ({
      lanAddresses,
      lanAddressesLoaded: true,
      // A refresh keeps a still-available choice. #147 (user report from
      // the dual-machine acceptance): when nothing is chosen yet, pick
      // the first address rather than none — a dead-gray Load button with
      // no hint (the pre-fix behavior on every multi-interface Mac) costs
      // more than an occasional wrong-guess default does. The auto-pick
      // is session-level only: the operator's hand choice persists
      // (preferences `lanIp`) and always wins, and a choice the
      // interfaces no longer list is REPLACED by the first current
      // address — a session must never start bound to a dead interface.
      lanIp:
        state.lanIp !== null && lanAddresses.includes(state.lanIp)
          ? state.lanIp
          : lanAddresses.length > 0
            ? lanAddresses[0]
            : null,
    })),
  setVolume: volume =>
    set(state => ({
      volume,
      // v1.2.2 (#30): the drag keeps the mute icon honest — landing on 0
      // reads as muted (remembering what to restore), any value above 0
      // releases a mute.
      muted: volume === 0,
      prevVolume:
        volume > 0 ? 0 : volumeToRestore(state.volume, state.prevVolume),
    })),
  toggleMute: (): number => {
    const { muted, volume, prevVolume } = useSessionStore.getState()
    const next = muted
      ? {
          volume: prevVolume > 0 ? prevVolume : DEFAULT_SESSION_VOLUME,
          muted: false,
          prevVolume: 0,
        }
      : {
          volume: 0,
          muted: true,
          prevVolume: volumeToRestore(volume, prevVolume),
        }
    set(next)
    return next.volume
  },
  setOutputDevice: outputDevice => set({ outputDevice }),
  setChannelPlan: (channelPlan, outputDevice) =>
    set({ channelPlan, outputDevice }),
  setOscTargetInput: oscTargetInput => set({ oscTargetInput }),

  applySnapshot: snapshot =>
    set(state => {
      // §9.3: entering `starting` from any other state opens a new loading
      // session (first start, restart, or a Retry out of `error`).
      const newRun =
        snapshot.status === 'starting' && state.sessionStatus !== 'starting'
      return {
        ...snapshotConfiguration(state, snapshot),
        latestSnapshot: snapshot,
        snapshotRevision: state.snapshotRevision + 1,
        sessionStatus: snapshot.status,
        sessionError:
          snapshot.error === null ? null : audioErrorText(snapshot.error),
        health: snapshot.health,
        runtimeHealth: snapshot.runtimeHealth ?? null,
        outputTail: snapshot.outputTail,
        projectName: snapshot.projectName,
        sessionProjectPath: snapshot.projectPath,
        sessionLanIp: snapshot.lanIp,
        sessionHostAddress: snapshot.hostAddress,
        projectionStarted: snapshot.projectionStarted,
        httpsEntry: snapshot.httpsEntry ?? ENTRY_OFF,
        dnsMapping: snapshot.dnsMapping ?? DNS_MAPPING_OFF,
        oscTarget: snapshot.oscTarget,
        volume: snapshot.volume,
        externalVolumeInput:
          snapshot.status === 'ready' &&
          snapshot.runtimeGeneration === state.latestSnapshot?.runtimeGeneration
            ? state.externalVolumeInput
            : null,
        // v1.2.2 (#30): mute is session-only — every new run returns to
        // the backend's known default, never to the previous run's mute.
        muted: newRun ? false : state.muted,
        prevVolume: newRun ? 0 : state.prevVolume,
        // §7.1: backend-owned channel facts; keep the user's pre-start
        // selection when the backend has none (idle snapshots).
        channelPlan: snapshot.channelPlan ?? state.channelPlan,
        startupStage: snapshot.startupStage,
        runId: newRun ? state.runId + 1 : state.runId,
        // #50: every new run mounts a fresh monitor iframe — its reveal
        // gate starts held. Mid-run snapshots (health refreshes) keep the
        // released state.
        monitorLoaded: newRun ? false : state.monitorLoaded,
        monitorLoadTimedOut: newRun ? false : state.monitorLoadTimedOut,
        // #user-report: idle-from-stopping arms the Welcome uncover
        // fade; repeated idle snapshots keep it, any other lifecycle
        // clears it.
        stopUncoverPending:
          snapshot.status === 'idle'
            ? state.sessionStatus === 'stopping' || state.stopUncoverPending
            : false,
      }
    }),

  restoreSelectedRuntimeConfig: path =>
    set(state => {
      const snapshot = state.latestSnapshot
      if (
        !snapshot ||
        snapshot.projectPath !== path ||
        useProjectStore.getState().currentProject?.path !== path
      )
        return state
      const { audioMode, outputDevice, pendingChanges } = snapshotConfiguration(
        state,
        snapshot
      )
      return { audioMode, outputDevice, pendingChanges }
    }),

  failLocal: message =>
    set({ sessionStatus: 'error', sessionError: audioErrorText(message) }),

  bumpMonitorReload: () =>
    set(state => ({
      monitorReloadNonce: state.monitorReloadNonce + 1,
      // #50: the rebuilt iframe must report readiness (or trip the
      // backstop) before the reveal gate opens again.
      monitorLoaded: false,
      monitorLoadTimedOut: false,
    })),

  markMonitorLoaded: () => set({ monitorLoaded: true }),

  clearStopUncover: () => set({ stopUncoverPending: false }),

  markMonitorTimedOut: () => {
    set({ monitorLoadTimedOut: true })
    // #50: the backstop exists so the show can always proceed; the log
    // keeps the late/stalled load diagnosable after the fact.
    logger.warn(
      'Monitor iframe did not report ready in time; releasing the reveal gate',
      { monitorReloadNonce: useSessionStore.getState().monitorReloadNonce }
    )
  },

  // §v1.1.1: zoom only acts while the monitor is showing (session ready).
  zoomIn: () =>
    set(state =>
      state.sessionStatus === 'ready'
        ? { monitorZoom: clampZoom(state.monitorZoom, MONITOR_ZOOM_STEP) }
        : {}
    ),
  zoomOut: () =>
    set(state =>
      state.sessionStatus === 'ready'
        ? { monitorZoom: clampZoom(state.monitorZoom, -MONITOR_ZOOM_STEP) }
        : {}
    ),
  resetZoom: () => set({ monitorZoom: DEFAULT_MONITOR_ZOOM }),

  setPendingChanges: (pendingChanges: boolean) => set({ pendingChanges }),
  setStartupStage: (startupStage: number) => set({ startupStage }),

  resetSession: () =>
    set({
      sessionStatus: 'idle',
      sessionError: null,
      health: null,
      runtimeHealth: null,
      outputTail: [],
      projectName: null,
      sessionProjectPath: null,
      sessionLanIp: null,
      sessionHostAddress: null,
      projectionStarted: false,
      httpsEntry: ENTRY_OFF,
      dnsMapping: DNS_MAPPING_OFF,
      volume: DEFAULT_SESSION_VOLUME,
      muted: false,
      prevVolume: 0,
      externalVolumeInput: null,
      startupStage: 0,
      monitorLoaded: false,
      monitorLoadTimedOut: false,
      stopUncoverPending: false,
      audioMode: 'internal',
      channelPlan: null,
      pendingChanges: false,
      // §v1.1.1: zoom is session-only — reset on any project switch.
      monitorZoom: DEFAULT_MONITOR_ZOOM,
    }),
}))

/** One main-window fact record shared by events, restores and command replies. */
export const mainSessionFacts = createSessionSnapshotAcceptance({
  read: () => {
    const state = useSessionStore.getState()
    return { snapshot: state.latestSnapshot, revision: state.snapshotRevision }
  },
  publish: snapshot => useSessionStore.getState().applySnapshot(snapshot),
})
