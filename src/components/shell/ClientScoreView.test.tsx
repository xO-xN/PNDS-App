import { beforeEach, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import {
  act,
  fireEvent,
  mockBoundingClientRect,
  render,
  screen,
  waitFor,
} from '@/test/test-utils'
import { commands } from '@/lib/tauri-bindings'
import { useSettingsStore } from '@/store/settings-store'
import { ClientScoreView } from './ClientScoreView'
import { listen } from '@tauri-apps/api/event'
import { useClientParticipationStore } from '@/store/client-participation-store'
import { useKeyboardStore } from '@/store/keyboard-store'
import { SettingsPanel } from '@/components/settings/SettingsPanel'

beforeEach(() => {
  vi.clearAllMocks()
  useSettingsStore.setState({ settingsOpen: false, colorThemeSetting: 'pond' })
  useKeyboardStore.setState({ commandKeyPressed: false })
})

it('keeps the Client score composited while settings takes pointer and keyboard input', async () => {
  const pageUrl = 'http://pnds-test.localhost:5000/?pndsClientPass=1'
  useClientParticipationStore.setState(state => ({
    snapshot: { ...state.snapshot, pageUrl },
  }))
  render(
    <>
      <ClientScoreView pageUrl={pageUrl} />
      <SettingsPanel />
    </>
  )
  mockBoundingClientRect(screen.getByTitle('Performance score'), {
    left: 0,
    top: 0,
    width: 900,
    height: 600,
  })
  fireEvent.resize(window)
  await waitFor(() =>
    expect(document.body).toHaveAttribute('data-native-project-compositor')
  )
  const initialCalls = vi.mocked(commands.syncClientScoreView).mock.calls.length

  act(() => useSettingsStore.getState().openSettings())
  expect(screen.getByRole('dialog', { name: 'Settings' })).toBeVisible()
  await waitFor(() =>
    expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
      pageUrl,
      expect.any(Number),
      expect.objectContaining({ width: 900, blockInput: true })
    )
  )
  expect(document.body).toHaveAttribute('data-native-project-compositor')

  act(() => useSettingsStore.getState().closeSettings())
  await waitFor(() =>
    expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
      pageUrl,
      expect.any(Number),
      expect.objectContaining({ width: 900, blockInput: false })
    )
  )
  expect(
    vi
      .mocked(commands.syncClientScoreView)
      .mock.calls.slice(initialCalls)
      .map(call => call[2])
  ).not.toContain(null)
  expect(document.body).toHaveAttribute('data-native-project-compositor')
})

it('sends the local palette to the composed Client score and updates it on theme changes', async () => {
  const pageUrl = 'http://pnds-theme.localhost:5000/?pndsClientPass=1'
  useClientParticipationStore.setState(state => ({
    snapshot: { ...state.snapshot, pageUrl },
  }))
  useSettingsStore.setState({ colorThemeSetting: 'sand' })
  const style = document.documentElement.style
  const accent = style.getPropertyValue('--pnds-accent')
  const priority = style.getPropertyPriority('--pnds-accent')
  style.setProperty('--pnds-accent', '#93622e')
  const theme = (name: string, accent: string) =>
    expect.objectContaining({
      type: 'pnds:theme',
      version: 1,
      theme: name,
      palette: expect.objectContaining({ accent }),
    })
  const { unmount } = render(<ClientScoreView pageUrl={pageUrl} />)
  try {
    mockBoundingClientRect(screen.getByTitle('Performance score'), {
      left: 0,
      top: 0,
      width: 900,
      height: 600,
    })
    fireEvent.resize(window)
    await waitFor(() =>
      expect(commands.postClientScoreTheme).toHaveBeenLastCalledWith(
        pageUrl,
        expect.any(Number),
        theme('sand', '#93622e')
      )
    )
    const initialRequest =
      vi.mocked(commands.postClientScoreTheme).mock.lastCall?.[1] ?? 0
    expect(initialRequest).toBeGreaterThan(0)
    const layoutCalls = vi.mocked(commands.syncClientScoreView).mock.calls
      .length
    act(() => {
      style.setProperty('--pnds-accent', '#a9c4b8')
      useSettingsStore.getState().setColorThemeSetting('stage')
    })
    await waitFor(() =>
      expect(commands.postClientScoreTheme).toHaveBeenLastCalledWith(
        pageUrl,
        expect.any(Number),
        theme('stage', '#a9c4b8')
      )
    )
    const latest = vi.mocked(commands.postClientScoreTheme).mock.lastCall
    expect(latest?.[1]).toBeGreaterThan(initialRequest)
    const themeCalls = vi.mocked(commands.postClientScoreTheme).mock.calls
      .length
    fireEvent.focus(window)
    await waitFor(() =>
      expect(commands.postClientScoreTheme).toHaveBeenCalledTimes(
        themeCalls + 1
      )
    )
    expect(commands.syncClientScoreView).toHaveBeenCalledTimes(layoutCalls)
    expect(screen.getByTitle('Performance score')).toHaveAttribute(
      'data-page-url',
      pageUrl
    )
  } finally {
    unmount()
    if (accent) style.setProperty('--pnds-accent', accent, priority)
    else style.removeProperty('--pnds-accent')
  }
})

it('composites under the sidebar with its measured rounded hit area and full score viewport', async () => {
  const pageUrl = 'http://pnds-test.localhost:5000/?pndsClientPass=1'
  useClientParticipationStore.setState(state => ({
    snapshot: { ...state.snapshot, pageUrl },
  }))
  render(<ClientScoreView pageUrl={pageUrl} />)
  mockBoundingClientRect(screen.getByTitle('Performance score'), {
    left: 0,
    top: 0,
    width: 900,
    height: 600,
  })
  fireEvent.resize(window)
  await waitFor(() =>
    expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({ width: 900 })
    )
  )
  expect(document.body).toHaveAttribute('data-native-project-compositor')
  const dialog = document.createElement('div')
  dialog.setAttribute('role', 'dialog')
  act(() => document.body.append(dialog))
  await waitFor(() =>
    expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Number),
      null
    )
  )
  expect(document.body).not.toHaveAttribute('data-native-project-compositor')
  act(() => dialog.remove())
  await waitFor(() =>
    expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({ width: 900 })
    )
  )
  const sidebar = document.createElement('div')
  sidebar.setAttribute('data-sidebar-motion', '')
  sidebar.style.opacity = '1'
  const panel = document.createElement('aside')
  panel.setAttribute('data-sidebar-surface', '')
  panel.style.borderRadius = '16px'
  mockBoundingClientRect(panel, { left: -8, top: 12, width: 320, height: 540 })
  sidebar.append(panel)
  const rounded = { x: -8, y: 12, width: 320, height: 540, cornerRadius: 16 }
  act(() => document.body.append(sidebar))
  await waitFor(() =>
    expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({
        x: 0,
        width: 900,
        sidebar: { ...rounded, focusApp: false },
      })
    )
  )
  const popup = document.createElement('div')
  popup.setAttribute('data-client-score-blocking', '')
  act(() => document.body.append(popup))
  await waitFor(() =>
    expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Number),
      null
    )
  )
  act(() => popup.remove())
  await waitFor(() =>
    expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({
        sidebar: { ...rounded, focusApp: false },
      })
    )
  )
  act(() => useKeyboardStore.setState({ commandKeyPressed: true }))
  await waitFor(() =>
    expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({
        sidebar: { ...rounded, focusApp: true },
      })
    )
  )
  act(() => sidebar.setAttribute('inert', ''))
  await waitFor(() =>
    expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({
        sidebar: { ...rounded, focusApp: false },
      })
    )
  )
  act(() => {
    sidebar.style.opacity = '0'
    fireEvent.transitionEnd(sidebar)
  })
  await waitFor(() =>
    expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({ width: 900, sidebar: null })
    )
  )
  expect(document.body).toHaveAttribute('data-native-project-compositor')
  sidebar.remove()
})

it('reserves the visible Client toast over the live score as details expand and the toast exits', async () => {
  render(
    <ClientScoreView pageUrl="http://pnds-test.localhost:5000/?pndsClientPass=1" />
  )
  mockBoundingClientRect(screen.getByTitle('Performance score'), {
    left: 0,
    top: 0,
    width: 900,
    height: 600,
  })
  const toaster = document.createElement('div')
  toaster.className = 'pnds-toaster'
  const toast = document.createElement('div')
  toast.className = 'client-connection-toast'
  toast.setAttribute('data-visible', 'true')
  const close = document.createElement('button')
  close.setAttribute('data-close-button', '')
  mockBoundingClientRect(toast, { left: 570, top: 510, width: 315, height: 54 })
  mockBoundingClientRect(close, { left: 562, top: 505, width: 16, height: 16 })
  const details = document.createElement('details')
  toast.append(close, details)
  toaster.append(toast)
  act(() => document.body.append(toaster))
  try {
    await waitFor(() =>
      expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(Number),
        expect.objectContaining({
          width: 900,
          height: 600,
          toast: { x: 559, y: 502, width: 329, height: 65 },
        })
      )
    )
    act(() => {
      mockBoundingClientRect(toast, {
        left: 570,
        top: 420,
        width: 315,
        height: 144,
      })
      mockBoundingClientRect(close, {
        left: 562,
        top: 415,
        width: 16,
        height: 16,
      })
      details.open = true
    })
    await waitFor(() =>
      expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(Number),
        expect.objectContaining({
          toast: { x: 559, y: 412, width: 329, height: 155 },
        })
      )
    )
    act(() => toast.setAttribute('data-removed', 'true'))
    await waitFor(() =>
      expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(Number),
        expect.objectContaining({ width: 900, height: 600, toast: null })
      )
    )
  } finally {
    act(() => toaster.remove())
  }
})

it('measures the actual right-side sidebar rectangle in RTL', async () => {
  const sidebar = document.createElement('div')
  sidebar.setAttribute('data-sidebar-motion', '')
  sidebar.style.right = '12px'
  mockBoundingClientRect(sidebar, {
    left: window.innerWidth - 332,
    top: 12,
    width: 320,
    height: 540,
  })
  document.body.append(sidebar)
  document.documentElement.style.direction = 'rtl'
  try {
    render(
      <ClientScoreView pageUrl="http://pnds-test.localhost:5000/?pndsClientPass=1" />
    )
    mockBoundingClientRect(screen.getByTitle('Performance score'), {
      left: 0,
      top: 0,
      width: 900,
      height: 600,
    })
    fireEvent.resize(window)
    await waitFor(() =>
      expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(Number),
        expect.objectContaining({
          x: 0,
          width: 900,
          sidebar: {
            x: window.innerWidth - 332,
            y: 12,
            width: 320,
            height: 540,
            cornerRadius: 0,
            focusApp: false,
          },
        })
      )
    )
  } finally {
    sidebar.remove()
    document.documentElement.style.removeProperty('direction')
  }
})

it('routes native Command and edge entry into existing host controls without giving the score a command bridge', async () => {
  const pageUrl = 'http://pnds-test.localhost:5000/?pndsClientPass=1'
  useClientParticipationStore.setState(state => ({
    snapshot: { ...state.snapshot, pageUrl },
  }))
  const enter = vi.fn()
  const leave = vi.fn()
  render(
    <>
      <div
        data-sidebar-hover-zone=""
        onMouseEnter={enter}
        onMouseLeave={leave}
      />
      <ClientScoreView pageUrl={pageUrl} />
    </>
  )
  const callback = vi
    .mocked(listen)
    .mock.calls.find(([name]) => name === 'client-view-input-event')?.[1]
  expect(callback).toBeDefined()
  act(() => callback?.({ payload: { command: true, edge: null } } as never))
  expect(useKeyboardStore.getState().commandKeyPressed).toBe(true)
  act(() => callback?.({ payload: { command: false, edge: 'left' } } as never))
  expect(useKeyboardStore.getState().commandKeyPressed).toBe(false)
  expect(enter).toHaveBeenCalledOnce()
  act(() => callback?.({ payload: { command: false, edge: null } } as never))
  expect(leave).not.toHaveBeenCalled()
  act(() => callback?.({ payload: { command: null, edge: null } } as never))
  expect(leave).toHaveBeenCalledOnce()
  act(() => callback?.({ payload: { command: null, edge: 'right' } } as never))
  expect(enter).toHaveBeenCalledOnce()
  document.documentElement.style.direction = 'rtl'
  try {
    act(() =>
      callback?.({ payload: { command: null, edge: 'right' } } as never)
    )
    expect(enter).toHaveBeenCalledTimes(2)
    act(() => callback?.({ payload: { command: null, edge: 'left' } } as never))
    expect(enter).toHaveBeenCalledTimes(2)
  } finally {
    document.documentElement.style.removeProperty('direction')
  }
})

it('reports a current native display failure and retries without discarding the joined page', async () => {
  const pageUrl = 'http://pnds-test.localhost:5000/?pndsClientPass=1'
  useClientParticipationStore.setState(state => ({
    snapshot: { ...state.snapshot, pageUrl },
  }))
  vi.mocked(commands.syncClientScoreView).mockResolvedValueOnce({
    status: 'error',
    error: { code: 'participation.errors.scoreView', detail: null },
  })
  const user = userEvent.setup()
  render(<ClientScoreView pageUrl={pageUrl} />)
  mockBoundingClientRect(screen.getByTitle('Performance score'), {
    left: 0,
    top: 0,
    width: 900,
    height: 600,
  })
  fireEvent.resize(window)
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Your saved page data is kept'
  )
  await user.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() =>
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  )
  expect(useClientParticipationStore.getState().snapshot.pageUrl).toBe(pageUrl)
  expect(commands.leaveClientPerformance).not.toHaveBeenCalled()
})

it('does not apply a late old-page failure or hide to a new confirmed join', async () => {
  const old = 'http://pnds-test.localhost:5000/?pndsClientPass=1'
  const next = 'http://pnds-test.localhost:5000/?pndsClientPass=2'
  useClientParticipationStore.setState(state => ({
    snapshot: { ...state.snapshot, pageUrl: old },
  }))
  let finish!: (
    value: Awaited<ReturnType<typeof commands.syncClientScoreView>>
  ) => void
  vi.mocked(commands.syncClientScoreView).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const mounted = render(<ClientScoreView pageUrl={old} />)
  const surface = screen.getByTitle('Performance score')
  mockBoundingClientRect(surface, { left: 0, top: 0, width: 900, height: 600 })
  fireEvent.resize(window)
  await waitFor(() => expect(commands.syncClientScoreView).toHaveBeenCalled())
  act(() =>
    useClientParticipationStore.setState(state => ({
      snapshot: { ...state.snapshot, pageUrl: next },
    }))
  )
  mounted.rerender(<ClientScoreView pageUrl={next} />)
  fireEvent.resize(window)
  await act(async () =>
    finish({
      status: 'error',
      error: { code: 'participation.errors.scoreView', detail: null },
    })
  )
  await waitFor(() =>
    expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
      next,
      expect.any(Number),
      expect.objectContaining({ width: 900 })
    )
  )
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  const afterNew = vi
    .mocked(commands.syncClientScoreView)
    .mock.calls.findIndex(([url]) => url === next)
  expect(
    vi
      .mocked(commands.syncClientScoreView)
      .mock.calls.slice(afterNew)
      .every(([url]) => url === next)
  ).toBe(true)
})

it('presents only the current native page inside its measured bounds', async () => {
  render(
    <ClientScoreView pageUrl="http://pnds-test.localhost:5000/?pndsClientPass=1" />
  )
  const surface = screen.getByTitle('Performance score')
  mockBoundingClientRect(surface, { left: 0, top: 0, width: 900, height: 600 })
  fireEvent.resize(window)
  await waitFor(() =>
    expect(commands.syncClientScoreView).toHaveBeenLastCalledWith(
      'http://pnds-test.localhost:5000/?pndsClientPass=1',
      expect.any(Number),
      {
        x: 0,
        y: 0,
        width: 900,
        height: 600,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        sidebar: null,
        toast: null,
        blockInput: false,
      }
    )
  )
  expect(surface.tagName).toBe('DIV')
})
