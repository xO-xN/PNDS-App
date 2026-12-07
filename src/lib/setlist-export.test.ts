import { describe, it, expect, vi, beforeEach } from 'vitest'
import { open } from '@tauri-apps/plugin-dialog'
import { revealItemInDir } from '@tauri-apps/plugin-opener'
import { listen } from '@tauri-apps/api/event'
import { commands, type SetlistProjectInfo } from '@/lib/tauri-bindings'
import { notifications } from '@/lib/notifications'
import { useProjectStore } from '@/store/project-store'
import { exportSetlistFolder } from './setlist-export'

vi.mock('@tauri-apps/plugin-opener', () => ({
  revealItemInDir: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/lib/notifications', () => ({
  notifications: {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    flow: {
      step: vi.fn(),
      succeed: vi.fn(),
      fail: vi.fn(),
    },
  },
}))

const PATH_A = '/bundles/proj-a-1.0.0'
const PATH_B = '/Users/test/Project B'

const INFO_A: SetlistProjectInfo = {
  path: PATH_A,
  id: 'proj-a',
  version: '1.0.0',
  defaultAudioMode: 'internal',
  fileName: 'Project A-1.0.0.pnds',
}
const INFO_B: SetlistProjectInfo = {
  path: PATH_B,
  id: 'proj-b',
  version: '2.0.0',
  defaultAudioMode: 'external',
  fileName: 'Project B-2.0.0.pnds',
}

/**
 * v1.4.0 (issue #59): the export flow — picker → describe (the
 * packability gate) → set.json assembly → Rust pack & write → success
 * toast + Finder reveal. Asserted from the outside: the command calls
 * and the serialized set.json the Rust side receives.
 */
describe('exportSetlistFolder (issue #59)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(open).mockResolvedValue('/Users/test/Desktop/Gig Export')
    useProjectStore.setState({
      currentProject: null,
      projectFolders: [
        // Folder order is the set order: B leads. #126: the folder's
        // 自述 travels as README.md.
        {
          id: 'folder-1',
          name: 'Gig Friday',
          projectPaths: [PATH_B, PATH_A],
          intro: 'Spring tour set\nTwo acts.',
        },
        // The protected folder exists but exports nothing (app content).
        { id: 'utilities', name: 'Utilities', projectPaths: [] },
      ],
      projectDisplayNames: { [PATH_B]: 'Night Set' },
      manifestProjectNames: { [PATH_A]: 'Project A' },
      pendingPreflightPath: null,
      preflightStatus: 'idle',
      preflightError: null,
    })
  })

  it('exports the folder in order: set.json entries, README.md, reveal', async () => {
    vi.mocked(commands.getSetlistExportInfo).mockResolvedValue({
      status: 'ok',
      data: [INFO_B, INFO_A],
    })
    vi.mocked(commands.loadPreferences).mockResolvedValue({
      status: 'ok',
      data: {
        theme: 'system',
        oscTargets: { 'proj-b': '10.0.0.5:3333' },
      } as never,
    })

    await exportSetlistFolder('folder-1')

    // The picker offered directories only.
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ directory: true, multiple: false })
    )
    // Describe ran the packability gate over the folder order.
    expect(commands.getSetlistExportInfo).toHaveBeenCalledWith([PATH_B, PATH_A])

    const exportCall = vi.mocked(commands.exportSetlist).mock.calls[0]
    if (!exportCall) throw new Error('Expected the export command to run')
    const [destDir, setlistJson, readme, projectPaths] = exportCall
    expect(destDir).toBe('/Users/test/Desktop/Gig Export')
    expect(projectPaths).toEqual([PATH_B, PATH_A])

    // #126: the README the Rust side writes as README.md — the folder's
    // name as a heading, the 自述 verbatim below (the intro never enters
    // set.json, whose schema stays pinned at formatVersion 1).
    expect(readme).toBe('# Gig Friday\n\nSpring tour set\nTwo acts.\n')

    // The serialized set.json: folder name, folder order, the app's one
    // naming rule for display names, manifest audio modes, and the saved
    // OSC target for exactly the project that has one.
    const setlist = JSON.parse(setlistJson)
    expect(setlist).toEqual({
      formatVersion: 1,
      name: 'Gig Friday',
      exportedWith: __APP_VERSION__,
      exportedAt: expect.any(String),
      projects: [
        {
          file: 'Project B-2.0.0.pnds',
          id: 'proj-b',
          version: '2.0.0',
          displayName: 'Night Set',
          audioMode: 'external',
          oscTarget: '10.0.0.5:3333',
        },
        {
          file: 'Project A-1.0.0.pnds',
          id: 'proj-a',
          version: '1.0.0',
          displayName: 'Project A',
          audioMode: 'internal',
        },
      ],
    })

    // The README.md is the folder's 自述: heading with the folder's name,
    // intro verbatim below — no import-instructions prose travels anymore
    // (#126, README.txt retired).
    expect(readme).toContain('# Gig Friday')
    expect(readme).toContain('Spring tour set')
    expect(readme).not.toContain('import')

    expect(notifications.flow.succeed).toHaveBeenCalledWith(
      'setlist-export:folder-1',
      'Setlist exported',
      '/tmp/setlist-export'
    )
    expect(revealItemInDir).toHaveBeenCalledWith('/tmp/setlist-export')
  })

  it('a cancelled picker writes nothing', async () => {
    vi.mocked(open).mockResolvedValue(null)

    await exportSetlistFolder('folder-1')

    expect(commands.getSetlistExportInfo).not.toHaveBeenCalled()
    expect(commands.exportSetlist).not.toHaveBeenCalled()
    expect(notifications.flow.step).not.toHaveBeenCalled()
  })

  it('handles a rejected picker without leaving the export entrance locked', async () => {
    vi.mocked(open).mockRejectedValueOnce(new Error('Picker unavailable'))

    await expect(exportSetlistFolder('folder-1')).resolves.toBeUndefined()

    expect(notifications.flow.fail).toHaveBeenCalledWith(
      'setlist-export:folder-1',
      'Setlist export failed',
      'Picker unavailable'
    )
    expect(commands.getSetlistExportInfo).not.toHaveBeenCalled()
    vi.mocked(commands.getSetlistExportInfo).mockResolvedValueOnce({
      status: 'ok',
      data: [INFO_B, INFO_A],
    })
    await exportSetlistFolder('folder-1')
    expect(commands.exportSetlist).toHaveBeenCalledTimes(1)
  })

  it('a failing pre-flight names the error and writes nothing', async () => {
    vi.mocked(commands.getSetlistExportInfo).mockResolvedValue({
      status: 'error',
      error: '/Users/test/Project B: Project dependencies are missing',
    })

    await exportSetlistFolder('folder-1')

    expect(notifications.flow.fail).toHaveBeenCalledWith(
      'setlist-export:folder-1',
      'The setlist cannot be exported',
      '/Users/test/Project B: Project dependencies are missing'
    )
    expect(commands.exportSetlist).not.toHaveBeenCalled()
  })

  it('the same project identity twice is refused before writing', async () => {
    vi.mocked(commands.getSetlistExportInfo).mockResolvedValue({
      status: 'ok',
      data: [INFO_B, { ...INFO_B, path: PATH_A, fileName: 'Copy-2.0.0.pnds' }],
    })

    await exportSetlistFolder('folder-1')

    expect(notifications.flow.fail).toHaveBeenCalledWith(
      'setlist-export:folder-1',
      'The folder holds the same project twice (proj-b 2.0.0) — remove one copy before exporting.'
    )
    expect(commands.exportSetlist).not.toHaveBeenCalled()
  })

  it('uses the distinct names planned by native export for same-name projects', async () => {
    const suffix = 'Project B-2.0.0-2.pnds'
    vi.mocked(commands.getSetlistExportInfo).mockResolvedValue({
      status: 'ok',
      data: [
        INFO_B,
        {
          ...INFO_A,
          id: 'proj-a-copy',
          version: INFO_B.version,
          fileName: suffix,
        },
      ],
    })

    await exportSetlistFolder('folder-1')

    const setlistJson = vi.mocked(commands.exportSetlist).mock.calls[0]?.[1]
    if (!setlistJson) throw new Error('Expected the export to run')
    expect(JSON.parse(setlistJson).projects).toMatchObject([
      { id: INFO_B.id, version: INFO_B.version, file: INFO_B.fileName },
      { id: 'proj-a-copy', version: INFO_B.version, file: suffix },
    ])
  })

  it('a mid-export failure surfaces the error and never reveals', async () => {
    vi.mocked(commands.getSetlistExportInfo).mockResolvedValue({
      status: 'ok',
      data: [INFO_B, INFO_A],
    })
    vi.mocked(commands.exportSetlist).mockResolvedValue({
      status: 'error',
      error: 'disk full',
    })

    await exportSetlistFolder('folder-1')

    expect(notifications.flow.fail).toHaveBeenCalledWith(
      'setlist-export:folder-1',
      'Setlist export failed',
      'disk full'
    )
    expect(notifications.flow.succeed).not.toHaveBeenCalled()
    expect(revealItemInDir).not.toHaveBeenCalled()
  })

  it('unknown and protected folders never start the flow', async () => {
    await exportSetlistFolder('missing-folder')
    await exportSetlistFolder('utilities')

    expect(open).not.toHaveBeenCalled()
    expect(commands.exportSetlist).not.toHaveBeenCalled()
  })
})

/**
 * User report after #59: a full setlist packs for a while — ONE toast
 * walks the operator through it (per-project progress from the Rust
 * events, then the outcome morphs the same toast in place).
 */
describe('setlist export progress toast', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(open).mockResolvedValue('/Users/test/Desktop/Gig Export')
    useProjectStore.setState({
      currentProject: null,
      projectFolders: [
        { id: 'folder-1', name: 'Gig Friday', projectPaths: [PATH_B, PATH_A] },
      ],
      projectDisplayNames: {},
      manifestProjectNames: {},
      pendingPreflightPath: null,
      preflightStatus: 'idle',
      preflightError: null,
    })
    vi.mocked(commands.getSetlistExportInfo).mockResolvedValue({
      status: 'ok',
      data: [INFO_B, INFO_A],
    })
    vi.mocked(commands.loadPreferences).mockResolvedValue({
      status: 'ok',
      data: { theme: 'system' } as never,
    })
    // clearAllMocks clears calls, not per-test mockResolvedValue
    // implementations — the disk-full test above would otherwise leak
    // its error into this describe.
    vi.mocked(commands.exportSetlist).mockResolvedValue({
      status: 'ok',
      data: { outputDir: '/tmp/setlist-export' },
    })
  })

  it('starts the loading toast, follows the Rust events, resolves in place', async () => {
    interface ProgressEvent {
      payload: { done: number; total: number; fileName: string }
    }
    // An object container — TS does not narrow object properties across
    // the callback assignment the way it does a bare `let`.
    const captured: { handler?: (event: ProgressEvent) => void } = {}
    const unlisten = vi.fn()
    vi.mocked(listen).mockImplementation(async (_event, registered) => {
      captured.handler = registered as (event: ProgressEvent) => void
      return unlisten
    })

    let finish!: (
      result: Awaited<ReturnType<typeof commands.exportSetlist>>
    ) => void
    vi.mocked(commands.exportSetlist).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve
        })
    )
    const operation = exportSetlistFolder('folder-1')
    await vi.waitFor(() =>
      expect(commands.exportSetlist).toHaveBeenCalledTimes(1)
    )

    // The loading toast is up before the pack, listening for the Rust
    // per-project events.
    expect(listen).toHaveBeenCalledWith(
      'setlist-export-progress-event',
      expect.any(Function)
    )
    expect(notifications.flow.step).toHaveBeenCalledWith(
      'setlist-export:folder-1',
      'Exporting setlist folder…',
      'Preparing…'
    )

    // Simulate the backend announcing each pack…
    const emit = captured.handler
    if (!emit) throw new Error('Expected the progress listener registered')
    emit({
      payload: { done: 0, total: 2, fileName: 'Project B-2.0.0.pnds' },
    })
    emit({
      payload: { done: 1, total: 2, fileName: 'Project A-1.0.0.pnds' },
    })
    expect(notifications.flow.step).toHaveBeenCalledWith(
      'setlist-export:folder-1',
      'Exporting setlist folder…',
      '1/2 — Project B-2.0.0.pnds'
    )
    expect(notifications.flow.step).toHaveBeenCalledWith(
      'setlist-export:folder-1',
      'Exporting setlist folder…',
      '2/2 — Project A-1.0.0.pnds'
    )

    expect(notifications.flow.succeed).not.toHaveBeenCalled()
    finish({ status: 'ok', data: { outputDir: '/tmp/setlist-export' } })
    await operation
    // The outcome morphed the SAME toast id, and the listener is gone.
    expect(notifications.flow.succeed).toHaveBeenCalledWith(
      'setlist-export:folder-1',
      'Setlist exported',
      '/tmp/setlist-export'
    )
    expect(unlisten).toHaveBeenCalled()
    const updates = vi.mocked(notifications.flow.step).mock.calls.length
    emit({ payload: { done: 0, total: 2, fileName: 'late.pnds' } })
    expect(notifications.flow.step).toHaveBeenCalledTimes(updates)
  })

  it('shows waiting before preflight completes and replaces it on a transport failure', async () => {
    let reject!: (error: Error) => void
    vi.mocked(commands.getSetlistExportInfo).mockImplementationOnce(
      () =>
        new Promise((_resolve, rejectPromise) => {
          reject = rejectPromise
        })
    )
    const operation = exportSetlistFolder('folder-1')
    await vi.waitFor(() =>
      expect(commands.getSetlistExportInfo).toHaveBeenCalledTimes(1)
    )
    expect(notifications.flow.step).toHaveBeenCalledWith(
      'setlist-export:folder-1',
      'Exporting setlist folder…',
      'Checking projects…'
    )
    expect(commands.exportSetlist).not.toHaveBeenCalled()
    reject(new Error('IPC unavailable'))
    await expect(operation).resolves.toBeUndefined()
    expect(notifications.flow.fail).toHaveBeenCalledWith(
      'setlist-export:folder-1',
      'Setlist export failed',
      'IPC unavailable'
    )
    expect(notifications.flow.succeed).not.toHaveBeenCalled()
  })

  it('admits only one export while its picker or native packing is pending', async () => {
    useProjectStore.setState(state => ({
      projectFolders: [
        ...state.projectFolders,
        { id: 'folder-2', name: 'Another set', projectPaths: [PATH_A] },
      ],
    }))
    let choose!: (directory: string | null) => void
    vi.mocked(open).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          choose = resolve
        })
    )
    let finish!: (
      result: Awaited<ReturnType<typeof commands.exportSetlist>>
    ) => void
    vi.mocked(commands.exportSetlist).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve
        })
    )
    const first = exportSetlistFolder('folder-1')
    const duringPicker = exportSetlistFolder('folder-2')
    expect(open).toHaveBeenCalledTimes(1)
    choose('/destination')
    await vi.waitFor(() =>
      expect(commands.exportSetlist).toHaveBeenCalledTimes(1)
    )
    const duringPacking = exportSetlistFolder('folder-2')
    expect(open).toHaveBeenCalledTimes(1)
    expect(commands.getSetlistExportInfo).toHaveBeenCalledTimes(1)
    finish({ status: 'ok', data: { outputDir: '/destination' } })
    await Promise.all([first, duringPicker, duringPacking])
    expect(notifications.flow.succeed).toHaveBeenCalledTimes(1)
    expect(notifications.flow.step).not.toHaveBeenCalledWith(
      'setlist-export:folder-2',
      expect.anything(),
      expect.anything()
    )
    await exportSetlistFolder('folder-2')
    expect(open).toHaveBeenCalledTimes(2)
    expect(commands.exportSetlist).toHaveBeenCalledTimes(2)
  })
})
