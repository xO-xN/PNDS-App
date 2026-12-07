import { externalVolumeAt, volumeAdjustableAt } from '@/lib/volume-control'
import { useSessionStore } from '@/store/session-store'
import type { SessionSnapshot } from '@/lib/tauri-bindings'

function statusKeyFor(
  external: NonNullable<SessionSnapshot['externalVolume']>,
  input: number | null
) {
  if (input !== null) return 'externalVolume.sending'
  if (external.sendFailed) return 'externalVolume.sendFailed'
  return external.lastSentPercent === null
    ? 'externalVolume.awaitingInput'
    : 'externalVolume.sent'
}

export function useMasterVolumeState() {
  const internalVolume = useSessionStore(state => state.volume)
  const internalMuted = useSessionStore(state => state.muted)
  const external = useSessionStore(externalVolumeAt)
  const input = useSessionStore(state => state.externalVolumeInput)
  const adjustable = useSessionStore(volumeAdjustableAt)
  const volume = external ? (input ?? external.lastSentPercent) : internalVolume
  return {
    adjustable,
    volume,
    muted: external ? volume === 0 : internalMuted,
    needsSlider:
      input === null &&
      external?.lastSentPercent === 0 &&
      external.restorePercent === null,
    statusKey: external ? statusKeyFor(external, input) : null,
  }
}
