/**
 * Shared master-volume gate and commands for sliders, mute buttons and ⌘M.
 */
import { commands } from '@/lib/tauri-bindings'
import { logger } from '@/lib/logger'
import { mainSessionFacts, useSessionStore } from '@/store/session-store'
import type { SessionSnapshot } from '@/lib/tauri-bindings'

interface VolumeSession {
  sessionStatus: string
  latestSnapshot?: SessionSnapshot | null
}

export function externalVolumeAt(state: VolumeSession) {
  const snapshot = state.latestSnapshot
  return state.sessionStatus === 'ready' &&
    snapshot?.status === 'ready' &&
    snapshot.audioMode === 'external' &&
    snapshot.oscTarget &&
    snapshot.runtimeGeneration
    ? (snapshot.externalVolume ?? null)
    : null
}

/** Pending start configuration cannot disable or retarget the running master. */
export function volumeAdjustableAt(
  state: VolumeSession & { audioMode: string }
): boolean {
  const appliedMode =
    state.latestSnapshot?.status === 'ready'
      ? (state.latestSnapshot.audioMode ?? state.audioMode)
      : state.audioMode
  return (
    state.sessionStatus === 'ready' &&
    (appliedMode === 'internal' || externalVolumeAt(state) !== null)
  )
}

/** Store-reading form of the shared gate for event handlers. */
export function volumeAdjustable(): boolean {
  return volumeAdjustableAt(useSessionStore.getState())
}

function applyMasterVolume(percent: number) {
  void commands.setMasterVolume(percent).then(result => {
    if (result.status === 'error') {
      logger.warn('setMasterVolume failed', { error: result.error })
    }
  })
}

const EXTERNAL_SEND_INTERVAL_MS = 33
interface ExternalVolumeRequest {
  generation: string
  percent: number
}
let queuedVolume: ExternalVolumeRequest | null = null
let sendingVolume = false
let sendCooldown: ReturnType<typeof setTimeout> | null = null

function ownsExternalVolume(generation: string): boolean {
  const state = useSessionStore.getState()
  return (
    state.latestSnapshot?.runtimeGeneration === generation &&
    externalVolumeAt(state) !== null
  )
}

async function sendExternalVolume({
  generation,
  percent,
}: ExternalVolumeRequest) {
  const checkpoint = mainSessionFacts.capture()
  try {
    const result = await commands.setExternalMasterVolume(generation, percent)
    if (!ownsExternalVolume(generation)) return
    if (result.status === 'ok') {
      mainSessionFacts.accept({
        kind: 'reply',
        checkpoint,
        snapshot: result.data,
      })
    } else {
      logger.warn('External volume command failed', { error: result.error })
    }
  } catch (error) {
    logger.warn('External volume command failed', { error })
  } finally {
    sendingVolume = false
    if (
      queuedVolume?.generation !== generation &&
      ownsExternalVolume(generation)
    ) {
      useSessionStore.setState({ externalVolumeInput: null })
    }
    dispatchExternalVolume()
  }
}

function dispatchExternalVolume(): void {
  const request = queuedVolume
  if (!request || sendingVolume) return
  if (sendCooldown !== null && request.percent !== 0) return
  queuedVolume = null
  if (!ownsExternalVolume(request.generation)) return
  if (sendCooldown !== null) clearTimeout(sendCooldown)
  sendCooldown = setTimeout(() => {
    sendCooldown = null
    dispatchExternalVolume()
  }, EXTERNAL_SEND_INTERVAL_MS)
  sendingVolume = true
  void sendExternalVolume(request)
}

function queueExternalVolume(generation: string, percent: number): void {
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return
  queuedVolume = { generation, percent }
  useSessionStore.setState({ externalVolumeInput: percent })
  dispatchExternalVolume()
}

/** Sets the master volume absolutely (the slider drag path). The store's
 * setVolume keeps the mute state honest; the synth follows immediately. */
export function setMasterVolumeTo(percent: number): void {
  const state = useSessionStore.getState()
  if (!volumeAdjustableAt(state)) return
  const generation = state.latestSnapshot?.runtimeGeneration
  if (generation && externalVolumeAt(state)) {
    queueExternalVolume(generation, percent)
    return
  }
  state.setVolume(percent)
  applyMasterVolume(percent)
}

/** Click-to-mute toggle (the speaker button / ⌘M). The store remembers
 * the restore value; the returned command hits the synth at once. No-op
 * while the volume cannot act. */
export function toggleMasterMute(): void {
  const state = useSessionStore.getState()
  if (!volumeAdjustableAt(state)) return
  const generation = state.latestSnapshot?.runtimeGeneration
  const external = externalVolumeAt(state)
  if (generation && external) {
    if (state.externalVolumeInput === 0) return
    const percent =
      state.externalVolumeInput === null && external.lastSentPercent === 0
        ? external.restorePercent
        : 0
    if (percent !== null) queueExternalVolume(generation, percent)
    return
  }
  applyMasterVolume(state.toggleMute())
}
