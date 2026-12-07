import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@/test/test-utils'
import { commands } from '@/lib/tauri-bindings'
import userEvent from '@testing-library/user-event'
import { SessionActionButton } from '@/components/shell/SessionActionButton'
import { useCreationStore } from '@/store/creation-store'
import { useSessionStore } from '@/store/session-store'
import { useProjectStore } from '@/store/project-store'
import { useSettingsStore } from '@/store/settings-store'
import { CreationModeButton } from './CreationModeButton'

const mediaTemplate = window.matchMedia('')
function mockReducedMotion(matches = false) {
  vi.mocked(window.matchMedia)
    .mockReset()
    .mockImplementation(query => ({
      ...mediaTemplate,
      media: query,
      matches: matches && query.includes('(prefers-reduced-motion: reduce)'),
    }))
}

describe('prototype mode interaction', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockReducedMotion()
    vi.mocked(commands.beginMainPerformanceKeyHandoff)
      .mockReset()
      .mockResolvedValue({ status: 'ok', data: 1 })
    vi.mocked(commands.setMainPerformanceKeyOwner)
      .mockReset()
      .mockResolvedValue({
        status: 'ok',
        data: null,
      })
    useSessionStore.getState().resetSession()
    useProjectStore.getState().clearProject()
    useCreationStore.setState({
      active: false,
      modePhase: 'idle',
      modePlan: null,
      modeError: null,
      hoverPaused: false,
      modePointerInside: false,
      opening: false,
      restoreModeFocus: false,
    })
    useSettingsStore.setState({ colorThemeSetting: 'pond' })
  })
  afterEach(() => {
    vi.useRealTimers()
    mockReducedMotion()
  })

  it('enters creation after the main renderer reloads with a newer native keyboard epoch', async () => {
    mockReducedMotion(true)
    let nativeEpoch = 0
    vi.mocked(commands.beginMainPerformanceKeyHandoff).mockImplementation(
      async () => ({ status: 'ok', data: ++nativeEpoch })
    )
    vi.mocked(commands.setMainPerformanceKeyOwner).mockImplementation(
      async epoch => {
        if (epoch !== nativeEpoch)
          return {
            status: 'error',
            error: 'Stale main keyboard ownership epoch',
          }
        return { status: 'ok', data: null }
      }
    )
    await useCreationStore.getState().enter()
    await useCreationStore.getState().leave()
    expect(useCreationStore.getState().active).toBe(false)

    // A new main document invalidates the native epoch and resets the JS epoch.
    nativeEpoch += 1
    useCreationStore.setState({ epoch: 0 })
    render(<CreationModeButton />)
    const button = screen.getByRole('button', {
      name: 'Switch to creation mode',
    })
    fireEvent.click(button, { detail: 0 })
    await waitFor(() => expect(button).toHaveAttribute('data-phase', 'armed'))
    fireEvent.click(button, { detail: 0 })
    await waitFor(() => expect(button).toHaveAttribute('data-phase', 'idle'))

    expect(useCreationStore.getState().modeError).toBeNull()
    expect(useCreationStore.getState().active).toBe(true)
    expect(commands.setMainPerformanceKeyOwner).toHaveBeenLastCalledWith(
      nativeEpoch,
      false
    )
  })

  it('acknowledges native keyboard ownership before creation publication and after performance publication', async () => {
    mockReducedMotion(true)
    let acknowledge!: () => void
    vi.mocked(commands.setMainPerformanceKeyOwner).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          acknowledge = () => resolve({ status: 'ok', data: null })
        })
    )
    render(<CreationModeButton />)
    const button = screen.getByRole('button', {
      name: 'Switch to creation mode',
    })
    fireEvent.click(button, { detail: 0 })
    await waitFor(() => expect(button).toHaveAttribute('data-phase', 'armed'))
    fireEvent.click(button, { detail: 0 })
    await waitFor(() =>
      expect(commands.setMainPerformanceKeyOwner).toHaveBeenCalledWith(
        expect.any(Number),
        false
      )
    )
    expect(useCreationStore.getState().active).toBe(false)
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('data-phase', 'settling')
    await act(async () => {
      await useCreationStore.getState().prepareModeSwitch()
      expect(await useCreationStore.getState().commitModeSwitch()).toBe(false)
    })
    expect(commands.setMainPerformanceKeyOwner).toHaveBeenCalledTimes(1)
    await act(async () => acknowledge())
    await waitFor(() => expect(useCreationStore.getState().active).toBe(true))
    expect(button).toHaveAttribute('data-phase', 'idle')
    vi.mocked(commands.setMainPerformanceKeyOwner).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          acknowledge = () => resolve({ status: 'ok', data: null })
        })
    )
    fireEvent.click(button, { detail: 0 })
    await waitFor(() => expect(button).toHaveAttribute('data-phase', 'armed'))
    fireEvent.click(button, { detail: 0 })
    await waitFor(() =>
      expect(commands.setMainPerformanceKeyOwner).toHaveBeenLastCalledWith(
        expect.any(Number),
        true
      )
    )
    expect(useCreationStore.getState().active).toBe(false)
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('data-phase', 'settling')
    await act(async () => acknowledge())
    await waitFor(() => expect(button).toHaveAttribute('data-phase', 'idle'))
    expect(button).not.toBeDisabled()
  })

  it('keeps performance published when native keyboard revocation fails', async () => {
    mockReducedMotion(true)
    vi.mocked(commands.setMainPerformanceKeyOwner).mockResolvedValueOnce({
      status: 'error',
      error: 'Native key owner unavailable',
    })
    render(<CreationModeButton />)
    const button = screen.getByRole('button', {
      name: 'Switch to creation mode',
    })
    fireEvent.click(button, { detail: 0 })
    await waitFor(() => expect(button).toHaveAttribute('data-phase', 'armed'))
    fireEvent.click(button, { detail: 0 })
    await waitFor(() =>
      expect(useCreationStore.getState().modeError?.detail).toBe(
        'Native key owner unavailable'
      )
    )
    expect(useCreationStore.getState().active).toBe(false)
    expect(button).toHaveAttribute('data-phase', 'idle')
  })

  it('reports failed native restoration on the already-published performance side without reopening creation', async () => {
    mockReducedMotion(true)
    await useCreationStore.getState().enter()
    vi.mocked(commands.setMainPerformanceKeyOwner).mockResolvedValueOnce({
      status: 'error',
      error: 'Native key owner unavailable',
    })
    render(<CreationModeButton />)
    const button = screen.getByRole('button', {
      name: 'Return to performance mode',
    })
    fireEvent.click(button, { detail: 0 })
    await waitFor(() => expect(button).toHaveAttribute('data-phase', 'armed'))
    fireEvent.click(button, { detail: 0 })
    await waitFor(() =>
      expect(useCreationStore.getState().modeError?.detail).toBe(
        'Native key owner unavailable'
      )
    )
    expect(useCreationStore.getState().active).toBe(false)
    expect(button).toHaveAttribute('data-phase', 'idle')
    expect(useSessionStore.getState().sessionStatus).toBe('idle')
  })

  it.each(['pond', 'brutal'] as const)(
    'waits for the 300ms fill under %s and suppresses reverse hover until the pointer leaves',
    async theme => {
      vi.useFakeTimers()
      useSettingsStore.setState({ colorThemeSetting: theme })
      render(<CreationModeButton />)
      const button = screen.getByRole('button', {
        name: 'Switch to creation mode',
      })
      fireEvent.pointerEnter(button)
      await act(async () => {
        fireEvent.click(button)
      })
      expect(button).toHaveAttribute('aria-pressed', 'true')
      await act(async () => {
        fireEvent.click(button)
      })
      expect(button).toBeDisabled()
      expect(useCreationStore.getState().active).toBe(false)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(299)
      })
      expect(useCreationStore.getState().active).toBe(false)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(useCreationStore.getState().active).toBe(true)
      expect(button).toHaveAttribute('data-hover-paused', 'true')
      expect(button).not.toBeDisabled()
      fireEvent.pointerLeave(button)
      expect(button).toHaveAttribute('data-hover-paused', 'false')
      expect(commands.startProject).not.toHaveBeenCalled()
    }
  )

  it.each(['pond', 'brutal'] as const)(
    'completes directly with reduced motion under %s and leaves keyboard focus on the mode control',
    async theme => {
      vi.useFakeTimers()
      useSettingsStore.setState({ colorThemeSetting: theme })
      mockReducedMotion(true)
      render(<CreationModeButton />)
      const button = screen.getByRole('button', {
        name: 'Switch to creation mode',
      })
      await act(async () => {
        fireEvent.click(button, { detail: 0 })
      })
      await act(async () => {
        fireEvent.click(button, { detail: 0 })
      })
      expect(useCreationStore.getState().active).toBe(true)
      expect(button).toHaveFocus()
      expect(button).toHaveAttribute('data-phase', 'idle')
    }
  )

  it.each(['escape', 'outside', 'blur'] as const)(
    'cancels confirmation on %s without stopping or closing windows',
    async action => {
      render(<CreationModeButton />)
      const button = screen.getByRole('button', {
        name: 'Switch to creation mode',
      })
      await act(async () => {
        fireEvent.click(button)
      })
      expect(button).toHaveAttribute('aria-pressed', 'true')
      if (action === 'escape') fireEvent.keyDown(window, { key: 'Escape' })
      else if (action === 'outside') fireEvent.pointerDown(document.body)
      else fireEvent.blur(window)
      expect(button).toHaveAttribute('aria-pressed', 'false')
      expect(useCreationStore.getState().active).toBe(false)
      expect(commands.stopProject).not.toHaveBeenCalled()
      expect(commands.closeCreationProjection).not.toHaveBeenCalled()
      expect(commands.commitCreationProject).not.toHaveBeenCalled()
      expect(commands.setMainPerformanceKeyOwner).not.toHaveBeenCalled()
    }
  )

  it('accepts a native folder selection after its blur and an outside click while no mode switch is pending', async () => {
    useCreationStore.setState({ active: true, workspace: null })
    let resolvePicker!: (path: string) => void
    vi.mocked(commands.pickProjectOrBundle).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolvePicker = path => resolve({ status: 'ok', data: path })
        })
    )
    vi.mocked(commands.prepareCreationProject).mockResolvedValueOnce({
      status: 'ok',
      data: {
        project: {
          identity: 'picked',
          root: '/picked',
          name: 'Picked',
          source: 'folder',
        },
        files: [],
      },
    })
    render(<CreationModeButton />)
    const picking = useCreationStore.getState().pick()
    fireEvent.blur(window)
    fireEvent.pointerDown(document.body)
    await act(async () => {
      resolvePicker('/picked')
      expect(await picking).toBe(true)
    })
    expect(useCreationStore.getState().workspace?.project.root).toBe('/picked')
  })

  it('uses Enter for mode confirmation rather than loading the selected project', async () => {
    useProjectStore.setState({
      preflightStatus: 'ready',
      currentProject: {
        path: '/selected',
        manifest: {
          schemaVersion: 1,
          id: 'selected',
          name: 'Selected',
          version: '1',
          description: null,
          scoreServer: {
            entry: 'server.js',
            workingDirectory: '.',
            performerPort: 6868,
            monitorPort: 6869,
          },
          audio: {
            defaultMode: 'none',
            supportedModes: ['none'],
            synthdefs: null,
            scsynth: null,
            standaloneTarget: null,
          },
        },
      },
    })
    useSessionStore.setState({ lanIp: '192.168.1.20', audioMode: 'none' })
    useSettingsStore.setState({ colorThemeSetting: 'brutal' })
    vi.mocked(commands.prepareCreationProject).mockResolvedValueOnce({
      status: 'ok',
      data: {
        project: {
          identity: 'selected',
          root: '/selected',
          name: 'Selected',
          source: 'folder',
        },
        files: [],
      },
    })
    render(
      <>
        <SessionActionButton />
        <CreationModeButton />
      </>
    )
    const button = screen.getByRole('button', {
      name: 'Switch to creation mode',
    })
    button.focus()
    const user = userEvent.setup()
    await user.keyboard('[Enter]')
    expect(button).toHaveAttribute('aria-pressed', 'true')
    expect(commands.startProject).not.toHaveBeenCalled()
    await user.keyboard('[Enter]')
    expect(button).toHaveAttribute('data-phase', 'settling')
    await waitFor(() => expect(useCreationStore.getState().active).toBe(true))
    expect(useCreationStore.getState().workspace?.project.root).toBe(
      '/selected'
    )
    expect(commands.startProject).not.toHaveBeenCalled()
  })

  it('exposes the second confirmation and its actual consequence to assistive technology', async () => {
    render(<CreationModeButton />)
    const button = screen.getByRole('button', {
      name: 'Switch to creation mode',
    })
    await act(async () => {
      fireEvent.click(button)
    })
    expect(button).toHaveAccessibleName(
      'Click again to switch to Creation mode'
    )
    expect(button).not.toHaveAttribute('aria-describedby')
  })

  it('returns keyboard focus to the mode control after a failed projection close', async () => {
    useSettingsStore.setState({ colorThemeSetting: 'brutal' })
    render(
      <>
        <CreationModeButton />
        <button type="button">Other control</button>
      </>
    )
    const button = screen.getByRole('button', {
      name: 'Switch to creation mode',
    })
    let failClose!: () => void
    vi.mocked(commands.closeCreationProjection).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          failClose = () =>
            resolve({
              status: 'error',
              error: { code: 'io', detail: 'Projection could not close' },
            })
        })
    )
    button.focus()
    const user = userEvent.setup()
    await user.keyboard('[Enter]')
    await user.keyboard('[Enter]')
    screen.getByRole('button', { name: 'Other control' }).focus()
    await act(async () => {
      failClose()
    })
    expect(useCreationStore.getState().active).toBe(false)
    expect(useCreationStore.getState().modePhase).toBe('idle')
    expect(button).toHaveFocus()
    expect(commands.commitCreationProject).not.toHaveBeenCalled()
  })
})
