import { render, screen, fireEvent, act } from '@/test/test-utils'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { commands } from '@/lib/tauri-bindings'
import { useProjectStore } from '@/store/project-store'
import { useSessionStore } from '@/store/session-store'
import { SettingsCard } from './SettingsCard'
import type { AudioMode, Manifest, SessionStatus } from '@/lib/tauri-bindings'

vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('sonner', () => ({
  toast: { info: vi.fn(), error: vi.fn() },
}))

const manifest: Manifest = {
  schemaVersion: 1,
  id: 'inarticulate-iii',
  name: 'Inarticulate III',
  version: '0.1.0',
  description: null,
  scoreServer: {
    entry: 'server.js',
    workingDirectory: '.',
    performerPort: 6868,
    monitorPort: 6869,
  },
  audio: {
    defaultMode: 'internal',
    supportedModes: ['internal', 'external', 'none'],
    synthdefs: ['supercollider/synthdefs/inarticulate-iii.scsyndef'],
    scsynth: { sampleRate: 48000, blockSize: 64, audioBusChannels: 128 },
    standaloneTarget: null,
  },
}

function seedRunningSession(
  session: Partial<{
    sessionStatus: SessionStatus
    audioMode: AudioMode
    volume: number
    muted: boolean
    prevVolume: number
    channelPlan: {
      projectChannels: number
      deviceChannels: number
      bridgedChannels: number
      privateBusStart: number
    } | null
  }> = {}
) {
  useProjectStore.setState({
    currentProject: { path: '/Users/test/Inarticulate III', manifest },
    preflightStatus: 'ready',
  })
  useSessionStore.setState({
    sessionStatus: 'ready',
    sessionProjectPath: '/Users/test/Inarticulate III',
    audioMode: 'internal',
    volume: 80,
    muted: false,
    prevVolume: 0,
    channelPlan: null,
    oscTargetInput: '127.0.0.1:3333',
    lanIp: '192.168.1.10',
    lanAddresses: ['192.168.1.10'],
    outputDevice: 'System default',
    pendingChanges: false,
    ...session,
  })
}

/**
 * v1.2.2 (issue #30): the settings card's audio-control pair — the speaker
 * as a click-to-mute toggle (immediate 0 to the master synth, second click
 * restores the remembered volume) and the redrawn slider (pinned ltr, the
 * accent fill ratio injected live). jsdom paints no pseudo-elements, so
 * the visual trough/knob is human-verified; what is testable here is the
 * wiring: store round-trip, command calls, disabled gating, aria state.
 */
describe('SettingsCard volume row (v1.2.2, issue #30)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useProjectStore.setState({ currentProject: null, preflightStatus: 'idle' })
    useSessionStore.getState().resetSession()
  })

  const slider = () => screen.getByRole('slider')

  it('mutes and restores the current volume of a multichannel session', async () => {
    seedRunningSession({
      channelPlan: {
        projectChannels: 16,
        deviceChannels: 16,
        bridgedChannels: 16,
        privateBusStart: 16,
      },
    })
    render(<SettingsCard />)

    const toggle = screen.getByTestId('mute-toggle')
    expect(slider()).toBeEnabled()
    expect(slider()).toHaveValue('80')
    expect(toggle).toHaveAttribute('aria-label', 'Mute')
    expect(toggle).toHaveAttribute('aria-pressed', 'false')

    await userEvent.click(toggle)
    expect(commands.setMasterVolume).toHaveBeenLastCalledWith(0)
    expect(screen.getByTestId('volume-value')).toHaveTextContent('0')
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(toggle).toHaveAttribute('aria-label', 'Unmute')
    expect(useSessionStore.getState()).toMatchObject({
      volume: 0,
      muted: true,
      prevVolume: 80,
    })

    await userEvent.click(toggle)
    expect(commands.setMasterVolume).toHaveBeenLastCalledWith(80)
    expect(screen.getByTestId('volume-value')).toHaveTextContent('80')
    expect(useSessionStore.getState()).toMatchObject({
      volume: 80,
      muted: false,
    })
  })

  it('dragging above 0 while muted releases the mute; landing on 0 reads as muted', () => {
    seedRunningSession()
    render(<SettingsCard />)

    fireEvent.click(screen.getByTestId('mute-toggle'))
    expect(useSessionStore.getState().muted).toBe(true)

    fireEvent.change(slider(), { target: { value: '40' } })
    expect(commands.setMasterVolume).toHaveBeenLastCalledWith(40)
    expect(useSessionStore.getState()).toMatchObject({
      volume: 40,
      muted: false,
    })

    fireEvent.change(slider(), { target: { value: '0' } })
    expect(useSessionStore.getState().muted).toBe(true)
    expect(screen.getByTestId('mute-toggle')).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  })

  it.each([
    { audioMode: 'external' },
    { audioMode: 'none' },
    { sessionStatus: 'idle' },
  ] as const)('disables the speaker and slider for %j', async session => {
    seedRunningSession(session)
    render(<SettingsCard />)
    const toggle = screen.getByTestId('mute-toggle')
    expect(toggle).toBeDisabled()
    expect(slider()).toBeDisabled()
    await userEvent.click(toggle)
    expect(commands.setMasterVolume).not.toHaveBeenCalled()
    expect(useSessionStore.getState().muted).toBe(false)
  })

  it('pins the slider ltr and injects the accent fill ratio live', () => {
    seedRunningSession()
    render(<SettingsCard />)

    expect(slider().dir).toBe('ltr')
    expect(slider().style.getPropertyValue('--pnds-volume-fill')).toBe('80%')

    fireEvent.change(slider(), { target: { value: '35' } })
    expect(slider().style.getPropertyValue('--pnds-volume-fill')).toBe('35%')

    fireEvent.click(screen.getByTestId('mute-toggle'))
    expect(slider().style.getPropertyValue('--pnds-volume-fill')).toBe('0%')
  })

  it('edits the shared LAN choice in a popup and defers application until Change', async () => {
    seedRunningSession()
    vi.mocked(commands.listLanAddresses).mockResolvedValue({
      status: 'ok',
      data: ['192.168.1.10', '10.0.0.5'],
    })
    render(<SettingsCard />)
    await userEvent.click(
      screen.getByRole('combobox', { name: 'Local network' })
    )
    await userEvent.click(
      await screen.findByRole('option', { name: '10.0.0.5' })
    )
    expect(useSessionStore.getState().lanIp).toBe('10.0.0.5')
    expect(useSessionStore.getState().pendingChanges).toBe(true)
    await vi.waitFor(() =>
      expect(commands.savePreferences).toHaveBeenCalledWith(
        expect.objectContaining({ lanIp: '10.0.0.5' })
      )
    )
    expect(commands.startProject).not.toHaveBeenCalled()
    expect(commands.stopProject).not.toHaveBeenCalled()
  })

  it('shows the shared pending LAN for both the running card and other selections', () => {
    seedRunningSession()
    useSessionStore.setState({
      sessionLanIp: '192.168.1.20',
      lanIp: '192.168.1.30',
    })
    render(<SettingsCard />)

    expect(
      screen.getByRole('combobox', { name: 'Local network' })
    ).toHaveTextContent('192.168.1.30')
    act(() => {
      useProjectStore.setState({ currentProject: { path: '/other', manifest } })
    })
    expect(
      screen.getByRole('combobox', { name: 'Local network' })
    ).toHaveTextContent('192.168.1.30')
    expect(commands.startProject).not.toHaveBeenCalled()
  })
  it('configures LAN for another selection without flagging the running card', async () => {
    seedRunningSession()
    useProjectStore.setState({ currentProject: { path: '/other', manifest } })
    vi.mocked(commands.listLanAddresses).mockResolvedValue({
      status: 'ok',
      data: ['192.168.1.10', '10.0.0.5'],
    })
    render(<SettingsCard />)
    await userEvent.click(
      screen.getByRole('combobox', { name: 'Local network' })
    )
    await userEvent.click(screen.getByRole('option', { name: '10.0.0.5' }))
    expect(useSessionStore.getState()).toMatchObject({
      lanIp: '10.0.0.5',
      pendingChanges: false,
    })
    expect(commands.startProject).not.toHaveBeenCalled()
    expect(commands.stopProject).not.toHaveBeenCalled()
  })

  it('keeps known addresses usable when LAN enumeration rejects', async () => {
    seedRunningSession()
    vi.mocked(commands.listLanAddresses).mockRejectedValueOnce(
      new Error('enumeration unavailable')
    )
    render(<SettingsCard />)
    await userEvent.click(
      screen.getByRole('combobox', { name: 'Local network' })
    )
    expect(
      screen.getByRole('option', { name: '192.168.1.10' })
    ).toBeInTheDocument()
    await userEvent.click(screen.getByRole('option', { name: '192.168.1.10' }))
    expect(useSessionStore.getState().lanIp).toBe('192.168.1.10')
  })
})
