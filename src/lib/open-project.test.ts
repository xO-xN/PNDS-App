import { usePerformanceRoleStore } from '@/store/performance-role-store'
import { useSettingsStore } from '@/store/settings-store'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { commands } from '@/lib/tauri-bindings'
import { createFolderOrFail } from '@/test/test-utils'
import { notifications } from '@/lib/notifications'
import { useProjectStore, UTILITIES_FOLDER_ID } from '@/store/project-store'
import { useSessionStore } from '@/store/session-store'
import { openProject, promptOpenProject, stopAndReset } from './open-project'
import { importSetlistDirectory } from '@/lib/setlist-import'
import { start } from '@/lib/session-flow'

beforeEach(() => {
  usePerformanceRoleStore.getState().selectRole('host')
  useSettingsStore.setState({ nodeNameSetting: 'Test Host' })
})

vi.mock('@/lib/setlist-import', () => ({
  importSetlistDirectory: vi.fn().mockResolvedValue(false),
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
      message: vi.fn(),
      warn: vi.fn(),
      dismiss: vi.fn(),
    },
  },
}))
import type { Manifest } from '@/lib/tauri-bindings'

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

const NEW_PATH = '/Users/test/Score 4'

/**
 * v1.2.0 (spec issue #15): the trust gate is gone — opening a path adds it
 * to the history and runs preflight directly. Both import entries (folder
 * picker / ⌘O) funnel through `openProject`, so the v1.1.2 T3 landing rule
 * (spec issue #7 新导入落点) is asserted once here: folder view lands the
 * project at that folder's end, top level leaves it ungrouped.
 */
describe('openProject (no trust gate)', () => {
  it('opening from Utilities returns to the preceding user folder and appends there', async () => {
    useProjectStore.setState({
      recentProjectPaths: ['/existing', '/tool'],
      projectFolders: [
        { id: 'set', name: 'Set', projectPaths: ['/existing'] },
        { id: UTILITIES_FOLDER_ID, name: 'Utilities', projectPaths: ['/tool'] },
      ],
      activeFolderId: UTILITIES_FOLDER_ID,
      lastUserFolderId: 'set',
      utilityPaths: ['/tool'],
    })
    await openProject(NEW_PATH)
    expect(useProjectStore.getState().activeFolderId).toBe('set')
    expect(useProjectStore.getState().projectFolders[0]?.projectPaths).toEqual([
      '/existing',
      NEW_PATH,
    ])
    expect(useProjectStore.getState().projectFolders[1]?.projectPaths).toEqual([
      '/tool',
    ])
    expect(commands.startProject).not.toHaveBeenCalled()
    expect(commands.stopProject).not.toHaveBeenCalled()
  })
  it('selecting a registered tool stays in Utilities', async () => {
    useProjectStore.setState({
      recentProjectPaths: ['/tool'],
      projectFolders: [
        { id: UTILITIES_FOLDER_ID, name: 'Utilities', projectPaths: ['/tool'] },
      ],
      activeFolderId: UTILITIES_FOLDER_ID,
      lastUserFolderId: null,
      utilityPaths: ['/tool'],
    })
    await openProject('/tool')
    expect(useProjectStore.getState().activeFolderId).toBe(UTILITIES_FOLDER_ID)
    expect(useProjectStore.getState().currentProject?.path).toBe('/tool')
  })

  let folderId: string

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.mocked(commands.preflightProject).mockResolvedValue({
      status: 'ok',
      data: manifest,
    })
    useProjectStore.setState({
      currentProject: null,
      recentProjectPaths: ['/a', '/b'],
      projectFolders: [],
      pendingPreflightPath: null,
      activeFolderId: null,
      manifestProjectNames: {},
      preflightStatus: 'idle',
      preflightError: null,
    })
    useSessionStore.getState().resetSession()
    useSessionStore.setState({
      lanIp: null,
      lanAddresses: [],
      lanAddressesLoaded: false,
    })
    folderId = createFolderOrFail('Set list')
    useProjectStore.getState().moveProjectToFolder(folderId, '/b')
    // The setup actions persist through the store's save queue — let those
    // saves land and clear them, so the not-called assertions below observe
    // only the flow under test.
    await new Promise(resolve => setTimeout(resolve, 0))
    vi.mocked(commands.savePreferences).mockClear()
  })

  it('preflights a new path immediately, without any confirmation step', async () => {
    await openProject(NEW_PATH)

    expect(commands.preflightProject).toHaveBeenCalledWith(NEW_PATH)
    expect(commands.startProject).not.toHaveBeenCalled()
  })

  it('lands the new project at the end of the drilled-in folder', async () => {
    useProjectStore.getState().setActiveFolderId(folderId)

    await openProject(NEW_PATH)

    const state = useProjectStore.getState()
    expect(state.recentProjectPaths).toContain(NEW_PATH)
    expect(state.projectFolders[0]?.projectPaths).toEqual(['/b', NEW_PATH])
  })

  it('keeps a top-level import ungrouped', async () => {
    await openProject(NEW_PATH)

    const state = useProjectStore.getState()
    expect(state.projectFolders[0]?.projectPaths).toEqual(['/b'])
    const grouped = new Set(
      state.projectFolders.flatMap(folder => folder.projectPaths)
    )
    expect(grouped.has(NEW_PATH)).toBe(false)
  })

  it('persists the landing index — history and folder membership together', async () => {
    useProjectStore.getState().setActiveFolderId(folderId)

    await openProject(NEW_PATH)

    const state = useProjectStore.getState()
    await vi.waitFor(() => {
      expect(commands.savePreferences).toHaveBeenCalledWith(
        expect.objectContaining({
          recentProjects: state.recentProjectPaths,
          projectFolders: state.projectFolders,
        })
      )
    })
  })

  it('does not re-add or re-save a path already in the history', async () => {
    await openProject('/a')

    const state = useProjectStore.getState()
    expect(state.recentProjectPaths).toEqual(['/a', '/b'])
    // No project-index re-save (the manifest-name learn below is a separate
    // preference field, asserted in its own test).
    expect(commands.savePreferences).not.toHaveBeenCalledWith(
      expect.objectContaining({ recentProjects: expect.anything() })
    )
    expect(commands.preflightProject).toHaveBeenCalledWith('/a')
  })

  it('persists the manifest-declared name on a successful preflight', async () => {
    await openProject(NEW_PATH)

    await vi.waitFor(() => {
      expect(commands.savePreferences).toHaveBeenCalledWith(
        expect.objectContaining({
          projectManifestNames: { [NEW_PATH]: 'Inarticulate III' },
        })
      )
    })
    expect(useProjectStore.getState().manifestProjectNames[NEW_PATH]).toBe(
      'Inarticulate III'
    )
  })

  it('saves nothing when the manifest name is already known', async () => {
    // '/a' is already in the history, so no index save either — a known
    // name must make the whole open a no-op on the preferences file.
    useProjectStore
      .getState()
      .setManifestProjectNames({ '/a': 'Inarticulate III' })

    await openProject('/a')

    expect(commands.savePreferences).not.toHaveBeenCalled()
  })

  it('starts on the selected LAN address after opening a project with a VPN active', async () => {
    const lanIp = '192.168.11.31'
    useSessionStore.getState().setLanIp(lanIp)
    vi.mocked(commands.listLanAddresses).mockResolvedValueOnce({
      status: 'ok',
      data: ['172.19.0.1', lanIp],
    })

    await openProject('/a')
    await start()

    expect(commands.startProject).toHaveBeenCalledWith(
      '/a',
      'internal',
      lanIp,
      null
    )
  })

  it('starts on the first interface as the default when multiple networks are available (#147)', async () => {
    // The pre-fix design refused to pick among several interfaces (a
    // dead-gray Load with no hint on every multi-network Mac); #147's
    // user report overruled it: the list's first entry is the default,
    // the operator's hand choice persists and always wins.
    vi.mocked(commands.listLanAddresses).mockResolvedValueOnce({
      status: 'ok',
      data: ['192.168.11.31', '192.168.31.193'],
    })
    await openProject('/a')
    await start()
    expect(useSessionStore.getState().lanIp).toBe('192.168.11.31')
    expect(commands.startProject).toHaveBeenCalledWith(
      '/a',
      'internal',
      '192.168.11.31',
      null
    )
  })
})

/**
 * v1.2.3 (#39): preflight never resets a LIVE session — opening another
 * project while A runs (card click, ⌘O, drag-drop, double-click .pnds —
 * all funnel through here) must not drop the monitor view or forge a
 * frontend stop. With no live session (idle, or a dead `error` the user
 * is fleeing) the reset still runs.
 */
describe('openProject vs a live session (#39)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(commands.preflightProject).mockResolvedValue({
      status: 'ok',
      data: manifest,
    })
    useProjectStore.setState({
      currentProject: { path: '/a', manifest },
      recentProjectPaths: ['/a', '/b'],
      projectFolders: [],
      pendingPreflightPath: null,
      activeFolderId: null,
      manifestProjectNames: {},
      preflightStatus: 'ready',
      preflightError: null,
    })
  })

  it('keeps a ready session untouched while preflighting another project', async () => {
    useSessionStore.setState({
      sessionStatus: 'ready',
      projectName: 'Project A',
      sessionProjectPath: '/a',
    })

    await openProject('/b')

    expect(commands.preflightProject).toHaveBeenCalledWith('/b')
    expect(commands.stopProject).not.toHaveBeenCalled()
    const session = useSessionStore.getState()
    expect(session.sessionStatus).toBe('ready')
    expect(session.projectName).toBe('Project A')
    expect(session.sessionProjectPath).toBe('/a')
  })

  it('keeps a starting session untouched too', async () => {
    useSessionStore.setState({ sessionStatus: 'starting' })

    await openProject('/b')

    expect(useSessionStore.getState().sessionStatus).toBe('starting')
  })

  it('still resets when no session is live (idle and error)', async () => {
    useSessionStore.setState({ sessionStatus: 'error', projectName: 'Dead' })
    await openProject('/b')
    expect(useSessionStore.getState().sessionStatus).toBe('idle')

    useSessionStore.setState({ sessionStatus: 'stopping' })
    await openProject('/a')
    // stopping is still live: no reset
    expect(useSessionStore.getState().sessionStatus).toBe('stopping')

    useSessionStore.setState({ sessionStatus: 'idle' })
    await openProject('/a')
    expect(useSessionStore.getState().sessionStatus).toBe('idle')
  })
})

describe('promptOpenProject picker (v1.2.0 issue #16)', () => {
  const PICKED_DIR = '/Users/test/Score 5'
  const PICKED_BUNDLE = '/Users/test/Score 5-1.0.0.pnds'
  const PICKED_SETLIST_DIR = '/Volumes/Handover/Gig Export'

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(commands.preflightProject).mockResolvedValue({
      status: 'ok',
      data: manifest,
    })
    vi.mocked(commands.installBundle).mockResolvedValue({
      status: 'ok',
      data: '/bundles/score-5-1.0.0',
    })
  })

  it('opens a picked directory as a normal project', async () => {
    vi.mocked(commands.pickProjectOrBundle).mockResolvedValue({
      status: 'ok',
      data: PICKED_DIR,
    })

    await promptOpenProject()

    expect(commands.pickProjectOrBundle).toHaveBeenCalled()
    expect(commands.installBundle).not.toHaveBeenCalled()
    expect(commands.preflightProject).toHaveBeenCalledWith(PICKED_DIR)
  })

  it('installs a picked .pnds bundle and opens the extracted directory', async () => {
    vi.mocked(commands.pickProjectOrBundle).mockResolvedValue({
      status: 'ok',
      data: PICKED_BUNDLE,
    })

    await promptOpenProject()

    expect(commands.installBundle).toHaveBeenCalledWith(PICKED_BUNDLE, null)
    // The extracted dir is what enters the normal open flow — never the
    // .pnds file itself.
    expect(commands.preflightProject).toHaveBeenCalledWith(
      '/bundles/score-5-1.0.0'
    )
  })

  it('does nothing when the picker is cancelled', async () => {
    vi.mocked(commands.pickProjectOrBundle).mockResolvedValue({
      status: 'ok',
      data: null,
    })

    await promptOpenProject()

    expect(commands.preflightProject).not.toHaveBeenCalled()
    expect(commands.installBundle).not.toHaveBeenCalled()
  })

  it('reports a picker failure without opening anything', async () => {
    vi.mocked(commands.pickProjectOrBundle).mockResolvedValue({
      status: 'error',
      error: 'panel unavailable',
    })

    await promptOpenProject()

    expect(notifications.error).toHaveBeenCalledWith(
      'Could not open the file dialog'
    )
    expect(commands.preflightProject).not.toHaveBeenCalled()
  })

  it('imports a picked setlist export directory (#63)', async () => {
    vi.mocked(commands.pickProjectOrBundle).mockResolvedValue({
      status: 'ok',
      data: PICKED_SETLIST_DIR,
    })
    vi.mocked(importSetlistDirectory).mockResolvedValue(true)

    await promptOpenProject()

    expect(importSetlistDirectory).toHaveBeenCalledWith(PICKED_SETLIST_DIR)
    // The whole set was the picked unit — no single project opens.
    expect(commands.preflightProject).not.toHaveBeenCalled()
    expect(commands.installBundle).not.toHaveBeenCalled()
  })
})

/**
 * v1.2.1 (issue #26): every import entry (picker / ⌘O / Finder drop /
 * bundle install) funnels through openProject, so the per-directory cap
 * refusal is asserted once here — the open aborts with a warning before
 * anything is added or preflighted.
 */
describe('openProject capacity caps (v1.2.1 issue #26)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(commands.preflightProject).mockResolvedValue({
      status: 'ok',
      data: manifest,
    })
    useProjectStore.setState({
      currentProject: null,
      recentProjectPaths: [],
      projectFolders: [],
      pendingPreflightPath: null,
      activeFolderId: null,
      manifestProjectNames: {},
      preflightStatus: 'idle',
      preflightError: null,
    })
    useSessionStore.getState().resetSession()
  })

  it('refuses the 31st top-level project — warning, no add, no preflight, no save', async () => {
    useProjectStore.setState({
      recentProjectPaths: Array.from({ length: 30 }, (_, i) => `/top-${i}`),
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    vi.mocked(commands.savePreferences).mockClear()

    await openProject(NEW_PATH)

    expect(notifications.warning).toHaveBeenCalledWith(
      'This list already holds the maximum of 30 projects — remove one before adding another.'
    )
    expect(useProjectStore.getState().recentProjectPaths).toHaveLength(30)
    expect(commands.preflightProject).not.toHaveBeenCalled()
    expect(commands.savePreferences).not.toHaveBeenCalled()
  })

  it('refuses an import into a full drilled-in folder (the folder caps the landing)', async () => {
    const members = Array.from({ length: 30 }, (_, i) => `/in-${i}`)
    useProjectStore.setState({
      recentProjectPaths: members,
      projectFolders: [
        { id: 'f-full', name: 'Set list', projectPaths: members },
      ],
      activeFolderId: 'f-full',
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    vi.mocked(commands.savePreferences).mockClear()

    await openProject(NEW_PATH)

    expect(notifications.warning).toHaveBeenCalled()
    expect(useProjectStore.getState().recentProjectPaths).toHaveLength(30)
    expect(useProjectStore.getState().projectFolders[0]?.projectPaths).toEqual(
      members
    )
    expect(commands.preflightProject).not.toHaveBeenCalled()
    expect(commands.savePreferences).not.toHaveBeenCalled()
  })

  it('still opens a known path even when its directory sits over the cap', async () => {
    useProjectStore.setState({
      // Legacy over-limit data (31 ungrouped): loads fine, and reopening
      // a known entry is never a new addition.
      recentProjectPaths: Array.from({ length: 31 }, (_, i) => `/top-${i}`),
    })

    await openProject('/top-0')

    expect(notifications.warning).not.toHaveBeenCalled()
    expect(commands.preflightProject).toHaveBeenCalledWith('/top-0')
  })
})

/** v1.2.3 (#39/T4): closing the running project keeps a DIFFERENT selected
 * card selected — the footer turns into that card's ready-to-Load card. */
describe('stopAndReset vs a free selection (#39)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(commands.stopProject).mockResolvedValue({
      status: 'ok',
      data: null,
    })
    useProjectStore.setState({
      currentProject: { path: '/b', manifest },
      recentProjectPaths: ['/a', '/b'],
      preflightStatus: 'ready',
      preflightError: null,
    })
  })

  it("keeps the selection when it is not the stopped session's project — and re-seeds a usable Load", async () => {
    useSessionStore.setState({
      sessionStatus: 'ready',
      sessionProjectPath: '/a',
      projectName: 'Project A',
      lanIp: '192.168.1.10',
      lanAddresses: ['192.168.1.10'],
      audioMode: 'internal',
    })

    await stopAndReset()

    expect(useProjectStore.getState().currentProject?.path).toBe('/b')
    expect(useProjectStore.getState().preflightStatus).toBe('ready')
    expect(useSessionStore.getState().sessionStatus).toBe('idle')
    // The kept card is usable, not just highlighted: the re-preflight
    // re-seeded its start config (review fix for the ⌘W dead-end).
    expect(commands.preflightProject).toHaveBeenCalledWith('/b')
    expect(useSessionStore.getState().lanIp).toBe('192.168.1.10')
  })

  it('clears the selection when the running card itself was selected', async () => {
    useSessionStore.setState({
      sessionStatus: 'ready',
      sessionProjectPath: '/b',
      projectName: 'Project B',
    })

    await stopAndReset()

    expect(useProjectStore.getState().currentProject).toBeNull()
  })
})
