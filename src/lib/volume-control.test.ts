import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { commands } from '@/lib/tauri-bindings'
import { useSessionStore } from '@/store/session-store'
import {
  volumeAdjustable,
  setMasterVolumeTo,
  toggleMasterMute,
} from './volume-control'
import type {
  AudioMode,
  SessionSnapshot,
  SessionStatus,
} from '@/lib/tauri-bindings'

/** The session store's channel-plan shape. */
type ChannelPlan = NonNullable<
  ReturnType<typeof useSessionStore.getState>['channelPlan']
>

/** Seeds a ready 2-channel internal session unless overridden. */
function seedSession(
  session: Partial<{
    sessionStatus: SessionStatus
    audioMode: AudioMode
    channelPlan: ChannelPlan | null
    volume: number
    muted: boolean
    prevVolume: number
  }> = {}
) {
  useSessionStore.setState({
    sessionStatus: 'ready',
    audioMode: 'internal',
    channelPlan: {
      projectChannels: 2,
      deviceChannels: 2,
      bridgedChannels: 2,
      privateBusStart: 2,
    },
    volume: 80,
    muted: false,
    prevVolume: 0,
    ...session,
  })
}

/**
 * v1.2.2 (#30 feedback): the shared master-volume command entries — the
 * gate for a ready Internal session behind the slider,
 * the speaker button and the ⌘M menu accelerator, and the mute sync the
 * drag goes through. (⌘←/⌘→ briefly nudged volume before v1.2.2 shipped;
 * they switch folder views now — see project-select.)
 */
describe('volume-control (v1.2.2, #30 feedback)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSessionStore.getState().resetSession()
    useSessionStore.setState({ latestSnapshot: null })
  })

  describe('the shared gate', () => {
    it('adjusts for a ready internal 2-channel session', () => {
      seedSession()
      expect(volumeAdjustable()).toBe(true)
    })

    it('blocks External without an applied run, None and sessions that are not ready', () => {
      seedSession({ audioMode: 'external' })
      expect(volumeAdjustable()).toBe(false)

      seedSession({ audioMode: 'none' })
      expect(volumeAdjustable()).toBe(false)

      seedSession({ sessionStatus: 'idle' })
      expect(volumeAdjustable()).toBe(false)
    })
  })

  it.each([16, 4])(
    'adjusts, mutes and restores a 16-channel project bridged to %i outputs',
    deviceChannels => {
      seedSession({
        volume: 100,
        channelPlan: {
          projectChannels: 16,
          deviceChannels,
          bridgedChannels: deviceChannels,
          privateBusStart: deviceChannels,
        },
      })
      expect(volumeAdjustable()).toBe(true)
      setMasterVolumeTo(65)
      toggleMasterMute()
      expect(useSessionStore.getState()).toMatchObject({
        volume: 0,
        muted: true,
      })
      toggleMasterMute()
      expect(useSessionStore.getState()).toMatchObject({
        volume: 65,
        muted: false,
      })
      expect(vi.mocked(commands.setMasterVolume).mock.calls).toEqual([
        [65],
        [0],
        [65],
      ])
    }
  )

  describe('setMasterVolumeTo (the slider path)', () => {
    it('stores the value and forwards it to the synth', () => {
      seedSession()
      setMasterVolumeTo(35)
      expect(useSessionStore.getState().volume).toBe(35)
      expect(commands.setMasterVolume).toHaveBeenLastCalledWith(35)
    })

    it('keeps the drag-mute sync (0 mutes, >0 releases)', () => {
      seedSession()
      setMasterVolumeTo(0)
      expect(useSessionStore.getState().muted).toBe(true)
      setMasterVolumeTo(40)
      expect(useSessionStore.getState().muted).toBe(false)
    })

    it('is a no-op while the volume cannot act', () => {
      seedSession({ sessionStatus: 'idle' })
      setMasterVolumeTo(50)
      expect(useSessionStore.getState().volume).toBe(80)
      expect(commands.setMasterVolume).not.toHaveBeenCalled()
    })
  })

  describe('toggleMasterMute (the speaker / ⌘M path)', () => {
    it('mutes and restores through the shared gate', () => {
      seedSession({ volume: 65 })
      toggleMasterMute()
      expect(useSessionStore.getState()).toMatchObject({
        volume: 0,
        muted: true,
        prevVolume: 65,
      })
      expect(commands.setMasterVolume).toHaveBeenLastCalledWith(0)

      toggleMasterMute()
      expect(useSessionStore.getState().volume).toBe(65)
      expect(commands.setMasterVolume).toHaveBeenLastCalledWith(65)
    })

    it('is a no-op while the volume cannot act', () => {
      seedSession({ audioMode: 'external' })
      toggleMasterMute()
      expect(useSessionStore.getState().muted).toBe(false)
      expect(commands.setMasterVolume).not.toHaveBeenCalled()
    })
  })
})

describe('External OSC master volume', () => {
  let run: SessionSnapshot
  const send = vi.mocked(commands.setExternalMasterVolume)

  beforeEach(async () => {
    vi.useFakeTimers()
    send.mockReset()
    useSessionStore.getState().resetSession()
    const idle = await commands.getSessionState()
    if (idle.status !== 'ok') throw new Error('Expected fixture snapshot')
    run = {
      ...idle.data,
      runtimeGeneration: '10',
      status: 'ready',
      audioMode: 'external',
      oscTarget: 'localhost:57120',
      externalVolume: {
        lastSentPercent: null,
        restorePercent: null,
        sendFailed: false,
      },
    }
    useSessionStore.getState().applySnapshot(run)
    send.mockImplementation(async (generation, percent) => {
      const snapshot = useSessionStore.getState().latestSnapshot
      const external = snapshot?.externalVolume
      if (!snapshot || snapshot.runtimeGeneration !== generation || !external)
        return { status: 'error', error: 'Stale External volume request' }
      return {
        status: 'ok',
        data: {
          ...snapshot,
          externalVolume: {
            ...external,
            lastSentPercent: percent,
            restorePercent: percent > 0 ? percent : external.restorePercent,
          },
        },
      }
    })
  })

  afterEach(async () => {
    await vi.runAllTimersAsync()
    vi.useRealTimers()
  })

  it('starts without a send and only restores a previously sent nonzero level', async () => {
    expect(volumeAdjustable()).toBe(true)
    expect(send).not.toHaveBeenCalled()
    toggleMasterMute()
    await vi.runAllTimersAsync()
    toggleMasterMute()
    expect(send.mock.calls).toEqual([['10', 0]])

    setMasterVolumeTo(80)
    await vi.runAllTimersAsync()
    toggleMasterMute()
    await vi.runAllTimersAsync()
    toggleMasterMute()
    await vi.runAllTimersAsync()
    expect(send.mock.calls).toEqual([
      ['10', 0],
      ['10', 80],
      ['10', 0],
      ['10', 80],
    ])
    expect(
      useSessionStore.getState().latestSnapshot?.externalVolume
    ).toMatchObject({
      lastSentPercent: 80,
      restorePercent: 80,
    })
  })

  it('coalesces slider moves and lets mute supersede unsent volume', async () => {
    useSessionStore.setState({ audioMode: 'none' })
    setMasterVolumeTo(55)
    setMasterVolumeTo(60)
    setMasterVolumeTo(65)
    expect(send.mock.calls).toEqual([['10', 55]])
    expect(useSessionStore.getState().externalVolumeInput).toBe(65)
    await vi.advanceTimersByTimeAsync(33)
    expect(send.mock.calls).toEqual([
      ['10', 55],
      ['10', 65],
    ])

    setMasterVolumeTo(95)
    toggleMasterMute()
    await vi.runAllTimersAsync()
    expect(send.mock.calls).toEqual([
      ['10', 55],
      ['10', 65],
      ['10', 0],
    ])
    expect(useSessionStore.getState().externalVolumeInput).toBeNull()
  })

  it('discards the previous run’s queued input when a new run becomes ready', async () => {
    setMasterVolumeTo(60)
    setMasterVolumeTo(100)
    const next = { ...run, runtimeGeneration: '11' }
    useSessionStore.getState().applySnapshot(next)
    await vi.runAllTimersAsync()
    expect(send.mock.calls).toEqual([['10', 60]])
    expect(useSessionStore.getState().latestSnapshot).toEqual(next)
    expect(useSessionStore.getState().externalVolumeInput).toBeNull()
  })
})
