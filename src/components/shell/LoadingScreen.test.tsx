import { act, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@/test/test-utils'
import { useSessionStore } from '@/store/session-store'
import { MONITOR_REVEAL_FADE_MS } from '@/lib/monitor-reveal'
import { LoadingScreen } from './LoadingScreen'

const health = {
  status: 'ready',
  projectId: 'fixture',
  audioMode: 'none',
  audio: { status: 'disabled', target: null, error: null },
  scoreServer: { performerPort: 6868, monitorPort: 6869, error: null },
} as const

function update(partial: Partial<ReturnType<typeof useSessionStore.getState>>) {
  act(() => useSessionStore.setState(partial))
}
function advance(ms: number) {
  act(() => vi.advanceTimersByTime(ms))
}

describe('performance project loading', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useSessionStore.getState().resetSession()
    useSessionStore.setState({
      sessionStatus: 'starting',
      latestSnapshot: null,
    })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it.each(['internal', 'external', 'none'] as const)(
    'shows actual startup stages for %s audio',
    audioMode => {
      update({
        audioMode,
        startupStage: 1,
        sessionProjectPath: '/shows/winter',
      })
      render(<LoadingScreen />)
      const bar = screen.getByRole('progressbar')
      const total = audioMode === 'internal' ? 4 : 3
      expect(bar).toHaveAttribute('aria-valuemax', String(total))
      expect(bar).toHaveAttribute('aria-valuenow', '0')
      expect(screen.getByRole('heading')).toHaveTextContent('Winter')
      expect(bar).toHaveAttribute('aria-valuetext', 'Preparing project')
      update({ projectName: 'Winter score' })
      expect(screen.getByRole('heading')).toHaveTextContent('Winter score')
      expect(bar).toHaveAttribute(
        'aria-valuetext',
        audioMode === 'internal'
          ? 'Starting audio engine'
          : 'Starting score server'
      )
      expect(bar).toHaveAttribute('aria-valuenow', '1')
      update({ startupStage: 3 })
      expect(bar).toHaveAttribute('aria-valuenow', String(total - 2))
      expect(bar).toHaveAttribute('aria-valuetext', 'Starting score server')
      update({ sessionStatus: 'ready', health })
      expect(bar).toHaveAttribute(
        'aria-valuetext',
        'Waiting for the monitor page'
      )
      expect(bar).toHaveAttribute('aria-valuenow', String(total - 1))
      update({ monitorLoaded: true })
      expect(bar).toHaveAttribute('aria-valuetext', 'Monitor ready')
      expect(bar).toHaveAttribute('aria-valuenow', String(total))
      expect(
        screen.getByRole('status').querySelectorAll('.project-loading-glyph')
      ).toHaveLength(12)
    }
  )

  it('holds through a suspended startup and discards a superseded fade', () => {
    const done = vi.fn()
    const view = render(<LoadingScreen onDissolveEnd={done} />)
    update({ monitorLoaded: true })
    advance(30_000)
    expect(done).not.toHaveBeenCalled()
    update({ sessionStatus: 'ready', health })
    advance(100)
    update({ monitorLoaded: false })
    advance(30_000)
    expect(done).not.toHaveBeenCalled()
    update({ monitorLoaded: true })
    advance(100)
    const latest = vi.fn()
    view.rerender(<LoadingScreen onDissolveEnd={latest} />)
    advance(1480)
    expect(latest).toHaveBeenCalledOnce()
    expect(done).not.toHaveBeenCalled()
  })

  it('releases a timeout through the existing fade without claiming readiness', () => {
    const done = vi.fn()
    render(<LoadingScreen onDissolveEnd={done} />)
    update({ sessionStatus: 'ready', health, monitorLoadTimedOut: true })
    expect(screen.getByRole('progressbar')).toHaveAttribute(
      'aria-valuetext',
      'Monitor page timed out'
    )
    advance(MONITOR_REVEAL_FADE_MS - 1)
    expect(done).not.toHaveBeenCalled()
    advance(1)
    expect(done).toHaveBeenCalledOnce()
  })

  it('cancels an old reveal when the loading screen unmounts', () => {
    const done = vi.fn()
    const view = render(<LoadingScreen onDissolveEnd={done} />)
    update({ sessionStatus: 'ready', health, monitorLoaded: true })
    view.unmount()
    advance(30_000)
    expect(done).not.toHaveBeenCalled()
  })
})
