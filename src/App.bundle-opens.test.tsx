import { usePerformanceRoleStore } from '@/store/performance-role-store'
import { StrictMode } from 'react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import {
  folderTab,
  fireEvent,
  act,
  cleanup,
  render,
  screen,
  waitFor,
  selectFolderInPicker,
  openFolderContextMenu,
  within,
} from '@/test/test-utils'
import {
  commands,
  type AppPreferences,
  type Manifest,
} from '@/lib/tauri-bindings'
import { useProjectStore } from '@/store/project-store'
import { useCreationStore } from '@/store/creation-store'
import { useSessionStore } from '@/store/session-store'
import App from './App'

vi.mock('@tauri-apps/plugin-os', () => ({
  hostname: vi.fn().mockResolvedValue('Test Mac'),
  locale: vi.fn().mockResolvedValue('en-US'),
}))
vi.mock('@/lib/menu', () => ({
  buildAppMenu: vi.fn().mockResolvedValue(undefined),
  setupMenuLanguageListener: vi.fn(() => () => undefined),
  setupMenuStateListener: vi.fn(() => () => undefined),
}))

const BUNDLE = '/downloads/score.pnds'
const INSTALLED = '/bundles/score-1.0.0'
const manifest: Manifest = {
  schemaVersion: 1,
  id: 'score',
  name: 'Cold-start score',
  version: '1.0.0',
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
    synthdefs: [],
    scsynth: { sampleRate: 48000, blockSize: 64, audioBusChannels: 128 },
    standaloneTarget: null,
  },
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}

let preferences: AppPreferences
let pending: string[]

beforeEach(() => {
  vi.clearAllMocks()
  usePerformanceRoleStore.setState(usePerformanceRoleStore.getInitialState())
  useProjectStore.setState(useProjectStore.getInitialState())
  useCreationStore.setState(useCreationStore.getInitialState())
  useSessionStore.setState(useSessionStore.getInitialState())
  preferences = {
    theme: 'system',
    language: 'en',
    // These Library-restoration cases use an already named Host. First-use
    // naming has its own flow before the project list becomes visible.
    nodeName: 'Library Host',
    recentProjects: ['/existing'],
    projectManifestNames: { '/existing': 'Existing score' },
  }
  pending = [BUNDLE]
  vi.mocked(listen).mockResolvedValue(() => undefined)
  vi.mocked(commands.loadPreferences).mockImplementation(async () => ({
    status: 'ok',
    data: preferences,
  }))
  vi.mocked(commands.savePreferences).mockImplementation(async next => {
    preferences = next
    return { status: 'ok', data: null }
  })
  vi.mocked(commands.builtinUtilities).mockResolvedValue({
    status: 'ok',
    data: [],
  })
  vi.mocked(commands.takePendingBundleOpens).mockImplementation(async () => {
    const paths = pending
    pending = []
    return { status: 'ok', data: paths }
  })
  vi.mocked(commands.listInstalledBundleIdentities).mockResolvedValue({
    status: 'ok',
    data: [],
  })
  vi.mocked(commands.installBundle).mockResolvedValue({
    status: 'ok',
    data: INSTALLED,
  })
  vi.mocked(commands.preflightProject).mockResolvedValue({
    status: 'ok',
    data: manifest,
  })
  vi.mocked(commands.readProjectReadme).mockResolvedValue({
    status: 'ok',
    data: null,
  })
})

afterEach(async () => {
  cleanup()
  await new Promise(resolve => setTimeout(resolve, 0))
})

describe('installed bundle cards', () => {
  it('uses the newest installed version and keeps a same-name score and its editing folder separate', async () => {
    const older = '/bundles/score-1.9.0'
    const prerelease = '/bundles/score-1.10.0-beta.1'
    const newest = '/bundles/score-1.10.0'
    const different = '/bundles/other-1.10.0'
    const editable = '/projects/score-1.10.0'
    const entries = [
      { path: older, id: 'score', version: '1.9.0', name: manifest.name },
      {
        path: prerelease,
        id: 'score',
        version: '1.10.0-beta.1',
        name: manifest.name,
      },
      { path: newest, id: 'score', version: '1.10.0', name: manifest.name },
      { path: different, id: 'other', version: '1.10.0', name: manifest.name },
    ]
    vi.mocked(commands.listInstalledBundleIdentities).mockImplementation(
      async paths => ({
        status: 'ok',
        data: entries.filter(entry => paths.includes(entry.path)),
      })
    )
    preferences.recentProjects = [older, prerelease, different, editable]
    preferences.projectManifestNames = { [editable]: 'Editable copy' }
    vi.mocked(commands.installBundle).mockResolvedValue({
      status: 'ok',
      data: newest,
    })
    vi.mocked(commands.preflightProject).mockResolvedValue({
      status: 'ok',
      data: { ...manifest, version: '1.10.0' },
    })

    render(<App />)

    await waitFor(() =>
      expect(commands.preflightProject).toHaveBeenCalledWith(newest)
    )
    expect(screen.getAllByText(manifest.name)).toHaveLength(2)
    expect(screen.getByText('Editable copy')).toBeVisible()
    expect(screen.getByTestId('current-project-card')).toHaveAttribute(
      'data-project-path',
      newest
    )
    expect(commands.startProject).not.toHaveBeenCalled()
  })
})

describe('adding to a full Library', () => {
  it('accepts a newer bundle when its card already belongs to the list', async () => {
    const older = '/bundles/score-1.9.0'
    const newest = '/bundles/score-1.10.0'
    preferences.recentProjects = [
      ...Array.from({ length: 29 }, (_, index) => `/projects/${index}`),
      older,
    ]
    vi.mocked(commands.installBundle).mockResolvedValue({
      status: 'ok',
      data: newest,
    })
    vi.mocked(commands.listInstalledBundleIdentities).mockImplementation(
      async paths => ({
        status: 'ok',
        data: [
          { path: older, id: 'score', version: '1.9.0', name: manifest.name },
          { path: newest, id: 'score', version: '1.10.0', name: manifest.name },
        ].filter(entry => paths.includes(entry.path)),
      })
    )
    render(<App />)

    expect(
      await screen.findByRole('button', {
        name: 'Versions for Cold-start score (1.10.0)',
      })
    ).toBeVisible()
    expect(await screen.findAllByTestId('project-entry')).toHaveLength(29)
    expect(screen.getByTestId('current-project-card')).toHaveAttribute(
      'data-project-path',
      newest
    )
    expect(preferences.recentProjects).toContain(newest)
  })
})

describe('removing bundles', () => {
  it('keeps a version listed after a failed removal and returns to latest after retry', async () => {
    const older = '/bundles/live-score-old'
    const newest = '/bundles/live-score-2.0.0'
    const newestBeta = '/bundles/live-score-2.0.0-beta.1'
    preferences.recentProjects = [older, newest, newestBeta]
    pending = []
    vi.mocked(commands.listInstalledBundleIdentities).mockResolvedValue({
      status: 'ok',
      data: [
        { path: older, id: 'score', version: 'old', name: manifest.name },
        { path: newest, id: 'score', version: '2.0.0', name: manifest.name },
        {
          path: newestBeta,
          id: 'score',
          version: '2.0.0-beta.1',
          name: manifest.name,
        },
      ],
    })
    vi.mocked(commands.reclaimProjectBundle)
      .mockResolvedValueOnce({ status: 'error', error: 'Busy' })
      .mockResolvedValueOnce({ status: 'ok', data: true })

    render(<App />)
    const user = userEvent.setup()
    await user.click(
      await screen.findByRole('button', {
        name: 'Versions for Cold-start score (2.0.0)',
      })
    )
    await user.click(screen.getByRole('menuitemradio', { name: 'old' }))
    const old = screen.getByRole('button', {
      name: 'Versions for Cold-start score (old)',
    })

    async function openRemovalMenu() {
      fireEvent.contextMenu(old)
      const trigger = screen.getByRole('menuitem', { name: 'Remove version' })
      trigger.focus()
      await user.keyboard('{ArrowRight}')
    }
    await openRemovalMenu()
    expect(
      screen.getByRole('menuitem', { name: 'Remove version old' })
    ).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() =>
      expect(commands.reclaimProjectBundle).toHaveBeenCalledWith(older)
    )
    expect(preferences.recentProjects).toContain(older)

    await openRemovalMenu()
    await user.click(
      screen.getByRole('menuitem', { name: 'Remove version old' })
    )
    await waitFor(() => expect(preferences.recentProjects).not.toContain(older))
    expect(preferences.recentProjects).toEqual([newest, newestBeta])
    expect(
      await screen.findByRole('button', {
        name: 'Versions for Cold-start score (2.0.0)',
      })
    ).toBeVisible()
    await waitFor(() =>
      expect(commands.preflightProject).toHaveBeenLastCalledWith(newest)
    )
    act(() =>
      useSessionStore.setState({
        sessionProjectPath: newest,
        sessionStatus: 'ready',
      })
    )
    fireEvent.contextMenu(screen.getByTitle(newest))
    const removal = screen.getByRole('menuitem', { name: 'Remove version' })
    removal.focus()
    await user.keyboard('{ArrowRight}')
    expect(
      screen.getByRole('menuitem', { name: 'Remove version 2.0.0' })
    ).toHaveAttribute('aria-disabled', 'true')
    await user.click(
      screen.getByRole('menuitem', { name: 'Remove version 2.0.0-beta.1' })
    )
    await waitFor(() => expect(preferences.recentProjects).toEqual([newest]))
    expect(screen.queryByRole('button', { name: /Versions for/ })).toBeNull()
    expect(
      screen
        .getByTitle(newest)
        .closest('[data-project-path]')
        ?.querySelector('.desktop-project-version')
    ).toBeNull()
    expect(commands.stopProject).not.toHaveBeenCalled()
  })
})

describe('the bundle version picker', () => {
  it('loads the chosen older README and remembers the choice when returning to its card', async () => {
    const older = '/bundles/score-1.9.0'
    const newest = '/bundles/score-1.10.0'
    const other = '/projects/another-score'
    preferences.recentProjects = [older, newest, other]
    preferences.projectManifestNames = { [other]: 'Another score' }
    pending = []
    vi.mocked(commands.listInstalledBundleIdentities).mockResolvedValue({
      status: 'ok',
      data: [
        { path: older, id: 'score', version: '1.9.0', name: manifest.name },
        { path: newest, id: 'score', version: '1.10.0', name: manifest.name },
      ],
    })
    vi.mocked(commands.preflightProject).mockImplementation(async path => ({
      status: 'ok',
      data:
        path === other
          ? { ...manifest, id: 'other', name: 'Another score' }
          : manifest,
    }))
    vi.mocked(commands.readProjectReadme).mockImplementation(async path => ({
      status: 'ok',
      data: path === older ? '# Earlier score' : '# New programme',
    }))
    render(<App />)
    const user = userEvent.setup()
    const trigger = await screen.findByRole('button', {
      name: 'Versions for Cold-start score (1.10.0)',
    })
    trigger.focus()
    await user.keyboard('{Enter}')
    await user.click(screen.getByRole('menuitemradio', { name: '1.9.0' }))

    expect(
      await screen.findByRole('heading', { name: 'Earlier score' })
    ).toBeVisible()
    expect(screen.getByText('Version 1.9.0')).toBeVisible()
    expect(commands.startProject).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Another score' }))
    await user.click(screen.getByRole('button', { name: manifest.name }))
    await waitFor(() =>
      expect(commands.preflightProject).toHaveBeenLastCalledWith(older)
    )

    const olderTrigger = screen.getByRole('button', {
      name: 'Versions for Cold-start score (1.9.0)',
    })
    await user.click(olderTrigger)
    await user.click(screen.getByRole('menuitemradio', { name: /^Use latest/ }))
    await waitFor(() =>
      expect(commands.preflightProject).toHaveBeenLastCalledWith(newest)
    )
    expect(
      await screen.findByRole('heading', { name: 'New programme' })
    ).toBeVisible()
  })
})

describe('exporting a setlist with multiple installed versions', () => {
  it('exports the chosen exact version plus the next card in order', async () => {
    const older = '/bundles/score-1.9.0'
    const newest = '/bundles/score-1.10.0'
    const other = '/projects/another-score'
    preferences.recentProjects = [older, newest, other]
    preferences.projectFolders = [
      { id: 'gig', name: 'Gig', projectPaths: [newest, other, older] },
    ]
    pending = []
    vi.mocked(commands.listInstalledBundleIdentities).mockResolvedValue({
      status: 'ok',
      data: [
        { path: older, id: 'score', version: '1.9.0', name: manifest.name },
        { path: newest, id: 'score', version: '1.10.0', name: manifest.name },
      ],
    })
    vi.mocked(open).mockResolvedValue('/exported')
    vi.mocked(commands.getSetlistExportInfo).mockImplementation(
      async paths => ({
        status: 'ok',
        data: paths.map(path => ({
          path,
          id: path === other ? 'other' : 'score',
          version: path === older ? '1.9.0' : '1.10.0',
          defaultAudioMode: 'none',
          fileName: path === other ? 'Other.pnds' : 'Score.pnds',
        })),
      })
    )

    render(<App />)
    await waitFor(() =>
      expect(commands.listInstalledBundleIdentities).toHaveBeenCalled()
    )
    await selectFolderInPicker('Gig')
    const user = userEvent.setup()
    await user.click(
      await screen.findByRole('button', {
        name: 'Versions for Cold-start score (1.10.0)',
      })
    )
    await user.click(screen.getByRole('menuitemradio', { name: '1.9.0' }))
    const menu = await openFolderContextMenu(folderTab('Gig'))
    await user.click(within(menu).getByTestId('menu-export-setlist'))

    await waitFor(() =>
      expect(commands.getSetlistExportInfo).toHaveBeenCalledWith([older, other])
    )
    const call = vi.mocked(commands.exportSetlist).mock.calls[0]
    if (!call) throw new Error('Expected the chosen setlist to be exported')
    const [directory, serialized, , paths] = call
    expect(directory).toBe('/exported')
    expect(paths).toEqual([older, other])
    expect(JSON.parse(serialized).projects).toMatchObject([
      { id: 'score', version: '1.9.0' },
      { id: 'other', version: '1.10.0' },
    ])
  })
})

describe('cold-start document opens', () => {
  it('restores the Library before importing and selecting without loading, including effect replay', async () => {
    const ready = deferred<undefined>()
    vi.mocked(commands.loadPreferences).mockImplementation(async () => {
      await ready.promise
      return { status: 'ok', data: preferences }
    })
    render(
      <StrictMode>
        <App />
      </StrictMode>
    )

    await act(async () => {
      await Promise.resolve()
    })
    expect(commands.takePendingBundleOpens).not.toHaveBeenCalled()
    expect(commands.installBundle).not.toHaveBeenCalled()

    await act(async () => ready.resolve(undefined))
    await waitFor(() => {
      expect(useProjectStore.getState().currentProject?.path).toBe(INSTALLED)
      expect(preferences.recentProjects).toEqual(['/existing', INSTALLED])
    })
    expect(useProjectStore.getState().recentProjectPaths).toEqual([
      '/existing',
      INSTALLED,
    ])
    expect(useProjectStore.getState().activeFolderId).toBeNull()
    expect(useProjectStore.getState().manifestProjectNames).toMatchObject({
      '/existing': 'Existing score',
      [INSTALLED]: manifest.name,
    })
    expect(useCreationStore.getState().active).toBe(false)
    expect(useSessionStore.getState().sessionStatus).toBe('idle')
    expect(commands.installBundle).toHaveBeenCalledTimes(1)
    expect(commands.preflightProject).toHaveBeenCalledWith(INSTALLED)
    expect(commands.startProject).not.toHaveBeenCalled()
    expect(commands.startCreationProject).not.toHaveBeenCalled()
    expect(await screen.findByTestId('current-project-card')).toHaveAttribute(
      'data-selected-card'
    )
    expect(commands.startProject).not.toHaveBeenCalled()
    expect(commands.startCreationProject).not.toHaveBeenCalled()
  })

  it('routes a Finder document to the active creation workbench', async () => {
    useCreationStore.setState({ active: true })
    vi.mocked(commands.prepareCreationProject).mockResolvedValueOnce({
      status: 'ok',
      data: {
        project: {
          identity: 'bundle-view',
          root: '/bundle-preview',
          name: 'Cold-start score',
          source: 'bundle',
        },
        files: [
          { path: 'README.md', size: 14, kind: 'text', category: 'system' },
        ],
      },
    })
    render(<App />)

    expect(await screen.findByText('Read-only · .pnds bundle')).toBeVisible()
    expect(commands.prepareCreationProject).toHaveBeenCalledExactlyOnceWith(
      BUNDLE
    )
    expect(commands.installBundle).not.toHaveBeenCalled()
    expect(useProjectStore.getState().recentProjectPaths).toEqual(['/existing'])
    expect(commands.startCreationProject).not.toHaveBeenCalled()
  })

  it('waits for the actual document listener registration before its initial drain', async () => {
    const registered = deferred<() => void>()
    vi.mocked(listen).mockImplementation(event =>
      event === 'open-bundle-event'
        ? registered.promise
        : Promise.resolve(() => undefined)
    )
    render(<App />)

    await waitFor(() =>
      expect(listen).toHaveBeenCalledWith(
        'open-bundle-event',
        expect.any(Function)
      )
    )
    expect(commands.takePendingBundleOpens).not.toHaveBeenCalled()
    await act(async () => registered.resolve(() => undefined))
    await waitFor(() =>
      expect(useProjectStore.getState().currentProject?.path).toBe(INSTALLED)
    )
    expect(commands.startProject).not.toHaveBeenCalled()
  })

  it('does not import after unmount while the Library is still restoring', async () => {
    const ready = deferred<undefined>()
    vi.mocked(commands.loadPreferences).mockImplementation(async () => {
      await ready.promise
      return { status: 'ok', data: preferences }
    })
    const view = render(<App />)
    view.unmount()
    await act(async () => ready.resolve(undefined))

    expect(commands.installBundle).not.toHaveBeenCalled()
    expect(useProjectStore.getState().recentProjectPaths).toEqual([])
  })

  it('keeps requests queued until the built-in Library entries are restored', async () => {
    const utilities =
      deferred<Awaited<ReturnType<typeof commands.builtinUtilities>>>()
    vi.mocked(commands.builtinUtilities).mockReturnValue(utilities.promise)
    render(<App />)

    await waitFor(() => expect(commands.builtinUtilities).toHaveBeenCalled())
    expect(commands.takePendingBundleOpens).not.toHaveBeenCalled()
    await act(async () => utilities.resolve({ status: 'ok', data: [] }))
    await waitFor(() =>
      expect(useProjectStore.getState().currentProject?.path).toBe(INSTALLED)
    )
  })

  it('still imports and selects when built-in Library setup rejects', async () => {
    vi.mocked(commands.builtinUtilities).mockRejectedValueOnce(
      new Error('IPC unavailable')
    )
    render(<App />)

    await waitFor(() =>
      expect(useProjectStore.getState().currentProject?.path).toBe(INSTALLED)
    )
    expect(useProjectStore.getState().recentProjectPaths).toEqual([
      '/existing',
      INSTALLED,
    ])
    expect(commands.startProject).not.toHaveBeenCalled()
  })

  it('cleans up a listener that registers after unmount without draining', async () => {
    const registered = deferred<() => void>()
    const off = vi.fn()
    vi.mocked(listen).mockImplementation(event =>
      event === 'open-bundle-event'
        ? registered.promise
        : Promise.resolve(() => undefined)
    )
    const view = render(<App />)
    await waitFor(() =>
      expect(listen).toHaveBeenCalledWith(
        'open-bundle-event',
        expect.any(Function)
      )
    )
    view.unmount()
    await act(async () => registered.resolve(off))

    expect(off).toHaveBeenCalledTimes(1)
    expect(commands.takePendingBundleOpens).not.toHaveBeenCalled()
    expect(commands.installBundle).not.toHaveBeenCalled()
  })

  it('reveals an already installed bundle in its existing folder without duplicating it', async () => {
    preferences.recentProjects = ['/existing', INSTALLED]
    preferences.projectFolders = [
      { id: 'set', name: 'My set', projectPaths: [INSTALLED] },
    ]
    render(<App />)

    await waitFor(() =>
      expect(useProjectStore.getState().currentProject?.path).toBe(INSTALLED)
    )
    expect(useProjectStore.getState().activeFolderId).toBe('set')
    expect(await screen.findByTestId('current-project-card')).toHaveAttribute(
      'data-selected-card'
    )
    expect(useProjectStore.getState().recentProjectPaths).toEqual([
      '/existing',
      INSTALLED,
    ])
    expect(useProjectStore.getState().projectFolders).toEqual(
      preferences.projectFolders
    )
    expect(commands.startProject).not.toHaveBeenCalled()
  })
})
